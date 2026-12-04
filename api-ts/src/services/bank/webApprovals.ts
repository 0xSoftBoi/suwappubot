/**
 * Bank web approvals store (WP-B). MONEY-PATH + SECURITY: every state transition is ONE conditional UPDATE
 * (status/owner/expiry/request-fingerprint in the WHERE clause); a row count of exactly 1 is the only success signal.
 */
import { createHash, createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { type DbClient, requireDb } from '../../db'
import { type BankWebApproval, bankRemittances, bankTransfers, bankWebApprovals, type WebApprovalStatus } from '../../db/schema'
import { logger } from '../../lib/logger'
import { runEffectEither } from '../../runtime'
import { EnvService } from '../../config/EnvService'
import { Either } from 'effect'
import { type ApprovalSummary } from './approvalSummary'
import { registerBankJob } from './jobs'

export const APPROVAL_TTL_MS = 5 * 60_000
/** Terminal/expired rows are deleted this long after expiry (bodies are never stored). */
export const KEEP_HOURS = 24
export const MAX_CODE_ATTEMPTS = 5

export interface Owner {
	ownerType: string
	ownerId: string
}

export async function getDb(): Promise<DbClient> {
	const r = await runEffectEither(requireDb)
	if (Either.isLeft(r)) throw new Error('database unavailable')
	return r.right as DbClient
}

export const newApprovalId = (prefix: 'apr' | 'wlg'): string => `${prefix}_${randomBytes(24).toString('base64url')}`
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

/** Stable JSON: object keys sorted recursively. */
export const canonicalJson = (v: unknown): string => {
	const norm = (x: unknown): unknown => {
		if (Array.isArray(x)) return x.map(norm)
		if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])]))
		return x
	}
	return JSON.stringify(norm(v === undefined ? null : v))
}

export interface ApprovalView {
	id: string
	kind: 'action' | 'login'
	status: WebApprovalStatus
	expiresAt: string
	decidedAt?: string
	summary: ApprovalSummary
	/** Login only: wrong-code attempts left (the code itself is NEVER returned to the Mini App). */
	attemptsLeft?: number
}

/** A pending row past its expiry is reported as expired even before the sweep job runs. */
export const toView = (r: BankWebApproval, now = new Date()): ApprovalView => ({
	id: r.id,
	kind: r.kind,
	status: r.status === 'pending' && r.expiresAt <= now ? 'expired' : r.status,
	expiresAt: r.expiresAt.toISOString(),
	...(r.decidedAt ? { decidedAt: r.decidedAt.toISOString() } : {}),
	summary: r.summary as unknown as ApprovalSummary,
	...(r.kind === 'login' ? { attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - r.codeAttempts) } : {}),
})

export const MAX_PENDING = 3
export const MAX_PER_10_MIN = 6
export const MAX_PER_DAY = 30

export class ApprovalLimitError extends Error {
	constructor(public code: 'TOO_MANY_PENDING' | 'APPROVAL_RATE_LIMITED', message: string) { super(message) }
}

/**
 * Creates a pending action approval, or returns the identical pending one (same method/path/body hash/idempotency key).
 * Limits per owner are DB-backed and serialised by a per-owner advisory lock: <= 3 pending, <= 6 created / 10 min, <= 30 / day.
 * A refused request NEVER expires older pending approvals.
 */
export async function createOrReuseApproval(db: DbClient, a: {
	owner: Owner
	method: string
	route: string
	path: string
	bodyHash: string
	idempotencyKey: string | null
	summary: ApprovalSummary
	ip: string | null
	ua: string | null
	/** The web session kind that creates this approval (a wallet-created one is bound to that wallet, lower-case). */
	requester?: { authMethod: 'telegram' | 'wallet'; wallet: string | null; chainId?: number | null }
}): Promise<{ row: BankWebApproval; reused: boolean }> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`bank-web-approval:${a.owner.ownerType}:${a.owner.ownerId}`}))`)
		const now = new Date()
		const own = and(eq(bankWebApprovals.ownerType, a.owner.ownerType), eq(bankWebApprovals.ownerId, a.owner.ownerId), eq(bankWebApprovals.kind, 'action'))
		const pend = await tx.select().from(bankWebApprovals).where(and(own, eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
		const same = pend.find((p) => p.method === a.method && p.path === a.path && p.bodyHash === a.bodyHash && (p.idempotencyKey ?? null) === a.idempotencyKey && (p.requesterWallet ?? null) === (a.requester?.wallet?.toLowerCase() ?? null) && (p.requesterWalletChainId ?? null) === (a.requester?.wallet ? (a.requester.chainId ?? null) : null))
		if (same) return { row: same, reused: true }
		if (pend.length >= MAX_PENDING) throw new ApprovalLimitError('TOO_MANY_PENDING', `You already have ${MAX_PENDING} approvals waiting in Telegram. Decide or cancel one first.`)
		const since = (ms: number) => sql<number>`count(*) filter (where ${bankWebApprovals.createdAt} > ${new Date(now.getTime() - ms).toISOString()}::timestamptz)`
		const [cnt] = await tx.select({ d: since(86_400_000), m: since(600_000) }).from(bankWebApprovals).where(own)
		if (Number(cnt?.m ?? 0) >= MAX_PER_10_MIN || Number(cnt?.d ?? 0) >= MAX_PER_DAY) throw new ApprovalLimitError('APPROVAL_RATE_LIMITED', 'Too many approval requests; try again later')
		const [row] = await tx
			.insert(bankWebApprovals)
			.values({
				id: newApprovalId('apr'),
				ownerType: a.owner.ownerType,
				ownerId: a.owner.ownerId,
				kind: 'action',
				method: a.method,
				route: a.route,
				path: a.path,
				bodyHash: a.bodyHash,
				idempotencyKey: a.idempotencyKey,
				summary: a.summary as unknown as Record<string, unknown>,
				status: 'pending',
				expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
				requesterIp: a.ip?.slice(0, 64) ?? null,
				requesterUa: a.ua?.slice(0, 400) ?? null,
				requesterAuthMethod: a.requester?.authMethod ?? null,
				requesterWallet: a.requester?.wallet?.toLowerCase() ?? null,
				requesterWalletChainId: a.requester?.wallet ? (a.requester.chainId ?? null) : null,
			})
			.returning()
		return { row: row!, reused: false }
	})
}

export async function getOwned(db: DbClient, id: string, owner: Owner): Promise<BankWebApproval | null> {
	const [r] = await db
		.select()
		.from(bankWebApprovals)
		.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.ownerType, owner.ownerType), eq(bankWebApprovals.ownerId, owner.ownerId)))
		.limit(1)
	return r ?? null
}

export async function listPending(db: DbClient, owner: Owner): Promise<BankWebApproval[]> {
	return db
		.select()
		.from(bankWebApprovals)
		.where(and(eq(bankWebApprovals.ownerType, owner.ownerType), eq(bankWebApprovals.ownerId, owner.ownerId), eq(bankWebApprovals.kind, 'action'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, new Date())))
		.orderBy(bankWebApprovals.createdAt)
}

/** pending -> approved|declined|cancelled. Conditional on owner + still pending + not expired. Returns true iff exactly one row changed. */
export async function decide(db: DbClient, id: string, owner: Owner, to: 'approved' | 'declined' | 'cancelled', initDataHash?: string): Promise<boolean> {
	const now = new Date()
	const rows = await db
		.update(bankWebApprovals)
		.set({ status: to, decidedAt: now, body: null, ...(initDataHash ? { initDataHash } : {}) })
		.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'action'), eq(bankWebApprovals.ownerType, owner.ownerType), eq(bankWebApprovals.ownerId, owner.ownerId), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
		.returning({ id: bankWebApprovals.id })
	return rows.length === 1
}

export type ConsumeResult =
	| { ok: true }
	| { ok: false; code: 'APPROVAL_NOT_FOUND' | 'APPROVAL_NOT_APPROVED' | 'APPROVAL_EXPIRED' | 'APPROVAL_MISMATCH' | 'APPROVAL_USED'; row?: BankWebApproval }

export interface Fingerprint {
	method: string
	path: string
	bodyHash: string
	idempotencyKey: string | null
}

/**
 * The ONE atomic consume: approved + unexpired + same owner + same method/path/body_hash/idempotency_key -> consumed.
 * On 0 rows, a follow-up read only classifies the refusal (it never grants anything).
 */
export async function consume(db: DbClient, id: string, owner: Owner, fp: Fingerprint): Promise<ConsumeResult> {
	const now = new Date()
	const rows = await db
		.update(bankWebApprovals)
		.set({ status: 'consumed', consumedAt: now, body: null })
		.where(
			and(
				eq(bankWebApprovals.id, id),
				eq(bankWebApprovals.kind, 'action'),
				eq(bankWebApprovals.ownerType, owner.ownerType),
				eq(bankWebApprovals.ownerId, owner.ownerId),
				eq(bankWebApprovals.status, 'approved'),
				gt(bankWebApprovals.expiresAt, now),
				eq(bankWebApprovals.method, fp.method),
				eq(bankWebApprovals.path, fp.path),
				eq(bankWebApprovals.bodyHash, fp.bodyHash),
				fp.idempotencyKey === null ? isNull(bankWebApprovals.idempotencyKey) : eq(bankWebApprovals.idempotencyKey, fp.idempotencyKey),
			),
		)
		.returning({ id: bankWebApprovals.id })
	if (rows.length === 1) return { ok: true }
	const row = await getOwned(db, id, owner)
	if (!row || row.kind !== 'action') return { ok: false, code: 'APPROVAL_NOT_FOUND' }
	const same = row.method === fp.method && row.path === fp.path && row.bodyHash === fp.bodyHash && (row.idempotencyKey ?? null) === fp.idempotencyKey
	if (!same) return { ok: false, code: 'APPROVAL_MISMATCH', row }
	if (row.status === 'consumed') return { ok: false, code: 'APPROVAL_USED', row }
	if (row.status === 'expired' || (row.status === 'approved' && row.expiresAt <= now) || (row.status === 'pending' && row.expiresAt <= now)) return { ok: false, code: 'APPROVAL_EXPIRED', row }
	return { ok: false, code: 'APPROVAL_NOT_APPROVED', row }
}

/**
 * Replay gates: routes where the existing idempotency layer answers a repeat of the same (owner, idempotency key, request) from the
 * stored result and can never execute anew. A consumed approval may pass ONLY there, and ONLY once that stored result exists.
 */
export const REPLAY_GATES: Record<string, (db: DbClient, owner: Owner, key: string) => Promise<boolean>> = {
	// BankTransferService.transfer: looks up (owner, idempotency_key) first; same request hash -> original row; different -> CONFLICT.
	'POST /transfers': async (db, owner, key) => {
		const [r] = await db
			.select({ id: bankTransfers.id })
			.from(bankTransfers)
			.where(and(eq(bankTransfers.ownerType, owner.ownerType as 'user'), eq(bankTransfers.ownerId, owner.ownerId), eq(bankTransfers.idempotencyKey, key)))
			.limit(1)
		return !!r
	},
	// BankRemittanceService.send: looks up (sender, idempotency_key) first and returns the original remittance (CONFLICT on different terms).
	'POST /remittance/send': async (db, owner, key) => {
		const [r] = await db
			.select({ id: bankRemittances.id })
			.from(bankRemittances)
			.where(and(eq(bankRemittances.senderType, owner.ownerType), eq(bankRemittances.senderId, owner.ownerId), eq(bankRemittances.idempotencyKey, key)))
			.limit(1)
		return !!r
	},
}

// ---------------------------------------------------------------- login (Part 2)
/** 31 symbols: no 0/O/1/I/L. 8 characters (~39 bits), shown as XXXX-XXXX. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const newLoginCode = (): string => {
	let out = ''
	while (out.length < 8) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
	return out
}
export const formatLoginCode = (c: string): string => `${c.slice(0, 4)}-${c.slice(4)}`
/** Typed input -> comparable form: strip spaces/dashes, upper-case. */
export const normaliseLoginCode = (s: string): string => s.replace(/[\s-]+/g, '').toUpperCase()
/** Constant-time, length-safe comparison of two strings. */
export const safeEqualText = (a: string, b: string): boolean => {
	const x = createHash('sha256').update(a).digest()
	const y = createHash('sha256').update(b).digest()
	return timingSafeEqual(x, y) && a.length === b.length
}
export const safeEqualHex = (a: string, b: string): boolean => {
	const x = Buffer.from(a, 'hex')
	const y = Buffer.from(b, 'hex')
	return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

/** HMAC-SHA256(HKDF(JWT_SECRET, 'suwappu-bank-login-code-v1'), normalised code) as hex. Only this hash is stored; compare with safeEqualHex. */
export async function loginCodeHash(code: string): Promise<string> {
	const env = await runEffectEither(EnvService)
	if (Either.isLeft(env) || !env.right.JWT_SECRET) throw new Error('JWT_SECRET not configured')
	const key = Buffer.from(hkdfSync('sha256', env.right.JWT_SECRET, 'suwappu-bank-web', 'suwappu-bank-login-code-v1', 32))
	return createHmac('sha256', key).update(normaliseLoginCode(code)).digest('hex')
}

// ---------------------------------------------------------------- expiry job
export async function expireSweep(): Promise<{ expired: number; pruned: number }> {
	const db = await getDb()
	const now = new Date()
	const e = await db
		.update(bankWebApprovals)
		.set({ status: 'expired', body: null, code: null, codeHash: null })
		.where(and(inArray(bankWebApprovals.status, ['pending', 'approved']), lt(bankWebApprovals.expiresAt, now)))
		.returning({ id: bankWebApprovals.id })
	// Scrub any leftover body / login code on rows that reached a terminal state, then delete rows KEEP_HOURS after expiry.
	await db
		.update(bankWebApprovals)
		.set({ body: null, code: null })
		.where(and(inArray(bankWebApprovals.status, ['declined', 'consumed', 'expired', 'cancelled']), or(sql`${bankWebApprovals.body} is not null`, sql`${bankWebApprovals.code} is not null`)))
	const cutoff = new Date(now.getTime() - KEEP_HOURS * 3_600_000)
	const p = await db.delete(bankWebApprovals).where(lt(bankWebApprovals.expiresAt, cutoff)).returning({ id: bankWebApprovals.id })
	if (e.length || p.length) logger.info({ expired: e.length, pruned: p.length }, '[bank] web approvals sweep')
	return { expired: e.length, pruned: p.length }
}
registerBankJob('bank-web-approvals', 60, expireSweep)
