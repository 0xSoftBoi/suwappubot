/**
 * Bank web sessions store. A browser request is authenticated only while its `bank_web_sessions` row is live
 * (not revoked, not expired). Liveness is cached in memory per instance for LIVE_CACHE_MS (15 s): that is the
 * worst-case revocation latency on ANOTHER instance; on the instance that performs the revoke the cache entry is dropped at once.
 * Only positive results are cached; a missing/revoked row is never cached as live.
 */
import { and, asc, desc, eq, gt, isNull, lt, ne, or } from 'drizzle-orm'
import { bankWebSessions, type BankWebSession } from '../../db/schema'
import { logger } from '../../lib/logger'
import { BANK_WEB_SESSION_SECONDS, newSessionId } from '../../lib/bankWebToken'
import { getDb } from './webApprovals'
import { registerBankJob } from './jobs'

export const MAX_ACTIVE_SESSIONS = 5
export const LIVE_CACHE_MS = 15_000
const TOUCH_EVERY_MS = 60_000

const live = new Map<string, { until: number; owner: string; touched: number }>()

export async function createSession(a: { ownerId: string; ua: string | null; ipMasked: string; loginApprovalId: string; now: Date; wallet?: { address: string; chainId: number; proof?: 'eoa' | 'contract' } }): Promise<{ id: string; expiresAt: Date }> {
	const db = await getDb()
	const id = newSessionId()
	const expiresAt = new Date(a.now.getTime() + BANK_WEB_SESSION_SECONDS * 1000)
	await db.insert(bankWebSessions).values({ id, ownerId: a.ownerId, expiresAt, ua: a.ua?.slice(0, 400) ?? null, ipMasked: a.ipMasked.slice(0, 64), loginApprovalId: a.loginApprovalId, ...(a.wallet ? { authMethod: 'wallet' as const, walletAddress: a.wallet.address.toLowerCase(), walletChainId: a.wallet.chainId } : {}) })
	// Cap: keep the newest MAX_ACTIVE_SESSIONS active sessions, revoke the older ones.
	const active = await db
		.select({ id: bankWebSessions.id })
		.from(bankWebSessions)
		.where(and(eq(bankWebSessions.ownerId, a.ownerId), isNull(bankWebSessions.revokedAt), gt(bankWebSessions.expiresAt, a.now)))
		.orderBy(desc(bankWebSessions.createdAt), desc(bankWebSessions.id))
	for (const old of active.slice(MAX_ACTIVE_SESSIONS)) await revokeOne(a.ownerId, old.id)
	return { id, expiresAt }
}

/** True iff the row exists for this owner, is unrevoked and unexpired. */
export async function isSessionLive(id: string, ownerId: string): Promise<boolean> {
	const now = Date.now()
	const hit = live.get(id)
	if (hit && hit.until > now && hit.owner === ownerId) return true
	const db = await getDb()
	const [r] = await db
		.select({ ownerId: bankWebSessions.ownerId, lastSeenAt: bankWebSessions.lastSeenAt })
		.from(bankWebSessions)
		.where(and(eq(bankWebSessions.id, id), eq(bankWebSessions.ownerId, ownerId), isNull(bankWebSessions.revokedAt), gt(bankWebSessions.expiresAt, new Date(now))))
		.limit(1)
	if (!r) {
		live.delete(id)
		return false
	}
	let touched = r.lastSeenAt.getTime()
	if (now - touched > TOUCH_EVERY_MS) {
		touched = now
		await db.update(bankWebSessions).set({ lastSeenAt: new Date(now) }).where(eq(bankWebSessions.id, id)).catch(() => undefined)
	}
	live.set(id, { until: now + LIVE_CACHE_MS, owner: ownerId, touched })
	if (live.size > 5000) for (const [k, v] of live) if (v.until <= now) live.delete(k)
	return true
}

export async function revokeOne(ownerId: string, id: string): Promise<boolean> {
	const db = await getDb()
	live.delete(id)
	const rows = await db
		.update(bankWebSessions)
		.set({ revokedAt: new Date() })
		.where(and(eq(bankWebSessions.id, id), eq(bankWebSessions.ownerId, ownerId), isNull(bankWebSessions.revokedAt)))
		.returning({ id: bankWebSessions.id })
	live.delete(id) // evict again after the write so a read that re-cached the row mid-revoke cannot keep it live
	return rows.length === 1
}

export async function revokeAll(ownerId: string): Promise<number> {
	const db = await getDb()
	const rows = await db
		.update(bankWebSessions)
		.set({ revokedAt: new Date() })
		.where(and(eq(bankWebSessions.ownerId, ownerId), isNull(bankWebSessions.revokedAt)))
		.returning({ id: bankWebSessions.id })
	for (const r of rows) live.delete(r.id)
	return rows.length
}

export interface WebSessionView {
	id: string
	createdAt: string
	lastSeenAt: string
	expiresAt: string
	ua: string | null
	ipMasked: string | null
	authMethod: 'telegram' | 'wallet'
}

export async function listActive(ownerId: string): Promise<BankWebSession[]> {
	const db = await getDb()
	return db
		.select()
		.from(bankWebSessions)
		.where(and(eq(bankWebSessions.ownerId, ownerId), isNull(bankWebSessions.revokedAt), gt(bankWebSessions.expiresAt, new Date())))
		.orderBy(desc(bankWebSessions.lastSeenAt), asc(bankWebSessions.id))
}

export const toSessionView = (r: BankWebSession): WebSessionView => ({
	id: r.id,
	createdAt: r.createdAt.toISOString(),
	lastSeenAt: r.lastSeenAt.toISOString(),
	expiresAt: r.expiresAt.toISOString(),
	ua: r.ua,
	ipMasked: r.ipMasked,
	authMethod: r.authMethod,
})

/** Drop session rows 7 days after they expired or were revoked. */
export async function pruneSessions(): Promise<number> {
	const db = await getDb()
	const cutoff = new Date(Date.now() - 7 * 86_400_000)
	const rows = await db
		.delete(bankWebSessions)
		.where(or(lt(bankWebSessions.expiresAt, cutoff), and(lt(bankWebSessions.revokedAt, cutoff))))
		.returning({ id: bankWebSessions.id })
	if (rows.length) logger.info({ pruned: rows.length }, '[bank] web sessions pruned')
	return rows.length
}
registerBankJob('bank-web-sessions-prune', 3600, pruneSessions)

/** Sign-in visibility for a web session: other live sessions of the same owner + the PREVIOUS sign-in (most recent other session by creation time, revoked or not). */
export async function signInContext(ownerId: string, currentId: string): Promise<{ otherActiveSessions: number; lastSignIn: { at: string; ip?: string; userAgent?: string; authMethod: 'telegram' | 'wallet' } | null }> {
	const db = await getDb()
	const active = await listActive(ownerId)
	const [prev] = await db.select().from(bankWebSessions).where(and(eq(bankWebSessions.ownerId, ownerId), ne(bankWebSessions.id, currentId))).orderBy(desc(bankWebSessions.createdAt)).limit(1)
	return {
		otherActiveSessions: active.filter((r) => r.id !== currentId).length,
		lastSignIn: prev ? { at: prev.createdAt.toISOString(), ...(prev.ipMasked ? { ip: prev.ipMasked } : {}), ...(prev.ua ? { userAgent: prev.ua } : {}), authMethod: prev.authMethod } : null,
	}
}

/** Revoke every live session of the owner except `keepId`. */
export async function revokeOthers(ownerId: string, keepId: string): Promise<number> {
	const db = await getDb()
	const rows = await db.update(bankWebSessions).set({ revokedAt: new Date() }).where(and(eq(bankWebSessions.ownerId, ownerId), ne(bankWebSessions.id, keepId), isNull(bankWebSessions.revokedAt))).returning({ id: bankWebSessions.id })
	for (const r of rows) live.delete(r.id)
	return rows.length
}
