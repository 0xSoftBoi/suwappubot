/**
 * Bank web approvals store (WP-B). MONEY-PATH + SECURITY: every state transition is ONE conditional UPDATE
 * (status/owner/expiry/request-fingerprint in the WHERE clause); a row count of exactly 1 is the only success signal.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { type DbClient, requireDb } from '../../db'
import { type BankWebApproval, bankTransfers, bankWebApprovals, type WebApprovalStatus } from '../../db/schema'
import { logger } from '../../lib/logger'
import { runEffectEither } from '../../runtime'
import { Either } from 'effect'
import { type ApprovalSummary } from './approvalSummary'
import { registerBankJob } from './jobs'

export const APPROVAL_TTL_MS = 5 * 60_000
export const MAX_PENDING_PER_OWNER = 5
export const KEEP_DAYS = 7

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
	/** Login only. */
	code?: string
}

/** A pending row past its expiry is reported as expired even before the sweep job runs. */
export const toView = (r: BankWebApproval, now = new Date()): ApprovalView => ({
	id: r.id,
	kind: r.kind,
	status: r.status === 'pending' && r.expiresAt <= now ? 'expired' : r.status,
	expiresAt: r.expiresAt.toISOString(),
	...(r.decidedAt ? { decidedAt: r.decidedAt.toISOString() } : {}),
	summary: r.summary as unknown as ApprovalSummary,
	...(r.kind === 'login' && r.code ? { code: r.code } : {}),
})

export async function createActionApproval(db: DbClient, a: {
	owner: Owner
	method: string
	route: string
	path: string
	body: unknown
	bodyHash: string
	idempotencyKey: string | null
	summary: ApprovalSummary
	ip: string | null
	ua: string | null
}): Promise<BankWebApproval> {
	const now = new Date()
	// Keep at most MAX_PENDING_PER_OWNER-1 older pending rows: expire the oldest surplus first.
	const pend = await db
		.select({ id: bankWebApprovals.id })
		.from(bankWebApprovals)
		.where(and(eq(bankWebApprovals.ownerType, a.owner.ownerType), eq(bankWebApprovals.ownerId, a.owner.ownerId), eq(bankWebApprovals.kind, 'action'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
		.orderBy(bankWebApprovals.createdAt)
	const surplus = pend.length - (MAX_PENDING_PER_OWNER - 1)
	if (surplus > 0) {
		await db
			.update(bankWebApprovals)
			.set({ status: 'expired', decidedAt: now })
			.where(and(inArray(bankWebApprovals.id, pend.slice(0, surplus).map((p) => p.id)), eq(bankWebApprovals.status, 'pending')))
	}
	const [row] = await db
		.insert(bankWebApprovals)
		.values({
			id: newApprovalId('apr'),
			ownerType: a.owner.ownerType,
			ownerId: a.owner.ownerId,
			kind: 'action',
			method: a.method,
			route: a.route.slice(0, 200),
			path: a.path.slice(0, 400),
			bodyHash: a.bodyHash,
			body: a.body ?? null,
			idempotencyKey: a.idempotencyKey,
			summary: a.summary as unknown as Record<string, unknown>,
			status: 'pending',
			expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
			requesterIp: a.ip?.slice(0, 64) ?? null,
			requesterUa: a.ua?.slice(0, 400) ?? null,
		})
		.returning()
	return row!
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
export async function decide(db: DbClient, id: string, owner: Owner, to: 'approved' | 'declined' | 'cancelled'): Promise<boolean> {
	const now = new Date()
	const rows = await db
		.update(bankWebApprovals)
		.set({ status: to, decidedAt: now })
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
		.set({ status: 'consumed', consumedAt: now })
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
}

// ---------------------------------------------------------------- login (Part 2)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const newLoginCode = (): string => {
	const b = randomBytes(6)
	return Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('')
}
export const safeEqualHex = (a: string, b: string): boolean => {
	const x = Buffer.from(a, 'hex')
	const y = Buffer.from(b, 'hex')
	return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

// ---------------------------------------------------------------- expiry job
export async function expireSweep(): Promise<{ expired: number; pruned: number }> {
	const db = await getDb()
	const now = new Date()
	const e = await db
		.update(bankWebApprovals)
		.set({ status: 'expired' })
		.where(and(inArray(bankWebApprovals.status, ['pending', 'approved']), lt(bankWebApprovals.expiresAt, now)))
		.returning({ id: bankWebApprovals.id })
	const cutoff = new Date(now.getTime() - KEEP_DAYS * 86_400_000)
	const p = await db
		.delete(bankWebApprovals)
		.where(and(lt(bankWebApprovals.expiresAt, cutoff), or(ne(bankWebApprovals.status, 'pending'), sql`true`)))
		.returning({ id: bankWebApprovals.id })
	if (e.length || p.length) logger.info({ expired: e.length, pruned: p.length }, '[bank] web approvals sweep')
	return { expired: e.length, pruned: p.length }
}
registerBankJob('bank-web-approvals', 60, expireSweep)
