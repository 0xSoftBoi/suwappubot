import type { Context } from 'hono'
import { eq } from 'drizzle-orm'
import { bankAccounts, bankInvoices } from '../db/schema'
import { formatZodErrors } from '../routes/validators'
import { CLAIM_RE, INVOICE_PUBLISH_RE, SYNC_DEPOSIT_RE } from './bankWebPolicy'
import { resolveRequestIp } from './ipRateLimit'
import { deepLinkFor, notifyApproval } from '../services/bank/approvalNotify'
import { buildSummaryFor } from '../services/bank/webApprovalSummary'
import { ownerRateLimit } from '../services/bank/ownerRateLimit'
import { MINIAPP_ONLY_REFUSAL, WEB_APPROVABLE, bindingPayMinor, isRefusal } from '../services/bank/webApprovable'
import { ApprovalLimitError, REPLAY_GATES, canonicalJson, consume, createOrReuseApproval, getDb, getOwned, sha256 } from '../services/bank/webApprovals'

/**
 * MONEY-PATH hook for the web bank (WP-A). Browser sessions (`authSource === 'web'`) may READ everything but may
 * only call the non-GET routes listed here. Every other non-GET route needs an approval in Telegram (WP-B).
 *
 * Rules (see docs/plans/neobank-web-auth-status.md for the line-by-line classification):
 *  - exact method + exact mount-relative path, no params, no wildcards: a route that is not listed is DENIED;
 *  - a route is safe only if it moves nothing and creates no obligation on the user's funds.
 */
export { WEB_SAFE } from './bankWebPolicy'
import { WEB_SAFE } from './bankWebPolicy'

/**
 * Unauthenticated (public) bank routes, mounted OUTSIDE bankAuth at /bank/web-login (routes/bankWebLogin.ts). Each is gated by something other than a session:
 *  - POST /start: creates a pending login row; IP rate limited (30/min) + 10 pending per IP; moves nothing, grants nothing until approved in Telegram.
 *  - GET /:loginId: status only, and only to the browser holding the binding cookie (others get 404).
 *  - POST /complete: needs the binding cookie AND an approved, unexpired, unconsumed row (one atomic UPDATE); mints a 12h session.
 */
export const PUBLIC_UNAUTHENTICATED: readonly string[] = ['POST /bank/web-login/start', 'GET /bank/web-login/:loginId', 'POST /bank/web-login/complete', 'POST /bank/web-login/wallet/challenge', 'POST /bank/web-login/wallet/verify']

const MOUNTS = ['/webapp/bank', '/bank/app'] as const

/** Request path relative to the bank mount, or null when it is under neither mount. */
export function bankRelativePath(path: string): string | null {
	for (const m of MOUNTS) {
		if (path === m) return '/'
		if (path.startsWith(`${m}/`)) return path.slice(m.length)
	}
	return null
}

export function isWebSafe(method: string, path: string): boolean {
	const rel = bankRelativePath(path)
	return rel !== null && WEB_SAFE.has(`${method.toUpperCase()} ${rel}`)
}

/** Column widths of bank_web_approvals (path 400, route 200, idempotency_key 160). */
const MAX_PATH = 400
const MAX_ROUTE = 200
const MAX_KEY = 160

const DECIDE_RE = /^\/approvals\/(?:login\/)?[^/]+\/(?:approve|decline)$/
const WALLET_DECIDE_RE = /^\/approvals\/[^/]+\/(?:approve-wallet|decline)$/
const CANCEL_RE = /^\/approvals\/[^/]+\/cancel$/

/** Segments that look like ids (contain a digit or are long) become `:id`. */
export const normaliseRoute = (rel: string): string =>
	rel.split('/').map((seg, i) => (i > 0 && seg && (/\d/.test(seg) || seg.length > 20) ? ':id' : seg)).join('/')

const fail = (c: Context, status: 400 | 403 | 409 | 429, code: string, message: string, extra: Record<string, unknown> = {}) =>
	c.json({ success: false, error: code, error_code: code, message, ...extra }, status)

const REFUSALS: Record<string, string> = {
	APPROVAL_NOT_FOUND: 'Approval not found',
	APPROVAL_NOT_APPROVED: 'This approval has not been approved in Telegram (yet)',
	APPROVAL_EXPIRED: 'This approval expired; request a new one',
	APPROVAL_MISMATCH: 'The request differs from what was approved',
	APPROVAL_USED: 'This approval was already used',
}

/**
 * Returns a Response to short-circuit with, or null to let the request through to the normal handler.
 * Only called for authSource==='web', non-GET, after the CSRF checks and the MINIAPP_ONLY policy (bankWebPolicy.ts), which already denied
 * every mutating route that is neither WEB_SAFE nor WEB_APPROVABLE. Round 2: the body is parsed STRICTLY, hashed in canonical PARSED form, and
 * summarised from the parsed object + server lookups only. It is never stored; the client re-submits it with X-Bank-Approval.
 */
async function getOwned2(accountId: string) {
	const db = await getDb()
	const [a] = await db.select({ ownerType: bankAccounts.ownerType, ownerId: bankAccounts.ownerId }).from(bankAccounts).where(eq(bankAccounts.id, accountId)).limit(1)
	return a ?? null
}

export async function requireWebApproval(c: Context): Promise<Response | null> {
	const method = c.req.method.toUpperCase()
	const rel = bankRelativePath(c.req.path)
	if (rel === null) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
	const relC = rel.length > 1 ? rel.replace(/\/+$/, '') : rel
	if (method === 'POST' && relC === '/payments/invoices') {
		// Round 2: stays allowed (it only creates a request to be paid INTO the user's own account) but the receiving account must be the owner's, and it is rate limited.
		const uid = c.get('bankAuth')?.userId
		if (!uid) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
		const ownerI = { ownerType: 'user', ownerId: String(uid) }
		try { ownerRateLimit('web-invoice-create', ownerI as never, 10) } catch { return fail(c, 429, 'RATE_LIMITED', 'Too many invoices; retry in a minute') }
		let b: { payeeAccountId?: unknown } | null = null
		try { b = JSON.parse(await c.req.text()) } catch { return fail(c, 400, 'INVALID_JSON', 'Body must be JSON') }
		const pid = typeof b?.payeeAccountId === 'string' ? b.payeeAccountId : ''
		const acct = pid ? await getOwned2(pid) : null
		if (!acct || acct.ownerType !== ownerI.ownerType || acct.ownerId !== ownerI.ownerId) return fail(c, 403, 'FORBIDDEN', 'The receiving account must be one of your own accounts')
		return null
	}
	if (WEB_SAFE.has(`${method} ${relC}`)) return null
	if (method === 'POST' && SYNC_DEPOSIT_RE.test(relC)) return null // owner-checked + rate-limited in the handler; moves nothing out
	if (method === 'POST' && CLAIM_RE.test(relC)) {
		// Credits the caller's OWN account. Only a wallet session can redeem (and only a link bound to its wallet: BankRemittanceService.claimEligibility); Telegram web stays Mini App only.
		const miniOnly = () => c.json({ success: false, error: 'MINIAPP_ONLY', error_code: 'MINIAPP_ONLY', message: 'Open this in Telegram' }, 403)
		if (c.get('bankAuth')?.authMethod !== 'wallet') return miniOnly()
		// Allowlist: a web session may only redeem with choice 'keep' (absent = the route's default, keep). Anything else (cashout, unknown, non-JSON) is denied.
		let cb: { choice?: unknown } | null = null
		try { const t = await c.req.text(); cb = t.trim() ? JSON.parse(t) : {} } catch { return miniOnly() }
		if (cb === null || typeof cb !== 'object' || Array.isArray(cb)) return miniOnly()
		if (cb.choice !== undefined && cb.choice !== 'keep') return miniOnly()
		return null
	}
	const pub = method === 'POST' ? INVOICE_PUBLISH_RE.exec(relC) : null
	if (pub) {
		// Publish own DRAFT invoice only (moves no money; pays into the owner's own account). Ownership is also enforced by the service (ownedAsPayee).
		const uid = c.get('bankAuth')?.userId
		if (!uid) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
		const db0 = await getDb()
		const [inv] = await db0.select({ t: bankInvoices.payeeOwnerType, o: bankInvoices.payeeOwnerId, s: bankInvoices.status }).from(bankInvoices).where(eq(bankInvoices.id, pub[1]!)).limit(1)
		if (!inv || inv.t !== 'user' || inv.o !== String(uid)) return fail(c, 403, 'FORBIDDEN', 'You can only publish your own invoice')
		if (inv.s !== 'draft' && inv.s !== 'open') return fail(c, 409, 'INVOICE_STATE', `Invoice is ${inv.s}`)
		return null
	}
	// Decisions: Mini App, or (WP-W2) a WALLET session via approve-wallet (EIP-712 signature) / decline. The handlers re-check owner, wallet and state.
	if (method === 'POST' && WALLET_DECIDE_RE.test(rel)) {
		if (c.get('bankAuth')?.authMethod === 'wallet') return null
		return fail(c, 403, 'APPROVAL_WALLET_ONLY', 'Only a wallet sign-in can approve with a wallet signature')
	}
	if (method === 'POST' && DECIDE_RE.test(rel)) return fail(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
	if (method === 'POST' && CANCEL_RE.test(rel)) return null // handler: owner-scoped cancel of the session's own pending approval
	const entry = WEB_APPROVABLE[`${method} ${relC}`]
	if (!entry) return c.json({ success: false, error: MINIAPP_ONLY_REFUSAL.refuse.code, error_code: 'MINIAPP_ONLY', message: MINIAPP_ONLY_REFUSAL.refuse.message }, 403)
	const userId = c.get('bankAuth')?.userId
	if (!userId) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
	const owner = { ownerType: 'user', ownerId: String(userId) }

	const search = new URL(c.req.url).search
	if (search) return fail(c, 400, 'UNKNOWN_FIELD', 'Query parameters are not accepted on this route', { fields: { query: 'not allowed' } })
	let raw = ''
	try { raw = await c.req.text() } catch { return fail(c, 400, 'INVALID_BODY', 'Unreadable body') }
	let json: unknown = null
	try { json = JSON.parse(raw) } catch { return fail(c, 400, 'INVALID_JSON', 'Body must be JSON') }
	// STRICT parse: unknown keys at ANY depth are refused before anything is hashed, stored or shown.
	const parsedR = entry.schema.safeParse(json)
	if (!parsedR.success) {
		const unknown = parsedR.error.issues.filter((i) => i.code === 'unrecognized_keys')
		if (unknown.length) {
			const fields: Record<string, string> = {}
			for (const i of unknown) for (const k of (i as { keys: string[] }).keys) fields[[...i.path, k].join('.')] = 'unknown field'
			return fail(c, 400, 'UNKNOWN_FIELD', 'Unknown field in request', { fields })
		}
		return c.json({ error: 'Validation Error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsedR.error) }, 400)
	}
	const parsed = parsedR.data as Record<string, unknown>
	const route = normaliseRoute(relC)
	const path = relC
	const bodyHash = sha256(canonicalJson(parsed))
	const headerKey = c.req.header('Idempotency-Key')?.trim() || null
	const idempotencyKey = (typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey ? parsed.idempotencyKey : null) ?? headerKey
	const approvalId = c.req.header('X-Bank-Approval')?.trim()
	if (idempotencyKey && idempotencyKey.length > MAX_KEY) return fail(c, 400, 'REQUEST_TOO_LONG', 'Idempotency key is too long (max 160 characters)')
	if (!idempotencyKey) return fail(c, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey required (body field or Idempotency-Key header)', { fields: { idempotencyKey: 'required' } })
	if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotencyKey)) return fail(c, 400, 'VALIDATION_ERROR', 'Invalid idempotency key', { fields: { idempotencyKey: '8-128 chars of A-Za-z0-9_.:-' } })
	const db = await getDb()

	if (approvalId) {
		// Re-check what the handler will resolve again at execution (recipient user, invoice terms) against what the user approved.
		const prior = await getOwned(db, approvalId, owner)
		const bound = (prior?.summary as { binding?: string } | undefined)?.binding
		if (prior && bound && entry.bind) {
			// An already-consumed approval is a retry: skip the live re-check so the idempotent replay gate can answer (the bound amount is still injected below).
			const now = prior.status === 'consumed' ? bound : await entry.bind(db, owner, parsed)
			if (now !== bound) return fail(c, 409, 'APPROVAL_CHANGED', 'The recipient or invoice changed since you approved this; request a new approval')
		}
		const fp = { method, path, bodyHash, idempotencyKey }
		// MONEY-PATH: an invoice-pay approval authorises ONE exact amount; the route debits exactly that (never "whatever is due now").
		const isPay = method === 'POST' && relC === '/payments/invoices/pay'
		const payMinor = isPay ? bindingPayMinor(bound) : null
		if (isPay && prior && !payMinor) return fail(c, 409, 'APPROVAL_CHANGED', 'The invoice is not payable as approved; request a new approval')
		const r = await consume(db, approvalId, owner, fp)
		if (payMinor && (r.ok || r.code === 'APPROVAL_USED')) c.set('approvalBoundPayMinor' as never, payMinor as never)
		if (r.ok) {
			// MONEY-PATH: hash check above ran on the ORIGINAL body. Hand the bound recipient user id to the handler so the service pays exactly that user instead of re-resolving the username.
			const m = /^user:(\d+)$/.exec(bound ?? '')
			if (m && prior) c.set('approvalBoundUserId' as never, Number(m[1]) as never)
			return null
		}
		if (r.code === 'APPROVAL_USED' && idempotencyKey) {
			const gate = REPLAY_GATES[`${method} ${rel}`]
			if (gate && (await gate(db, owner, idempotencyKey))) return null
		}
		return fail(c, 403, r.code, REFUSALS[r.code] ?? 'Approval refused')
	}

	const ip = resolveRequestIp(c)
	const ua = c.req.header('User-Agent') ?? null
	const ba0 = c.get('bankAuth')
	const built = await buildSummaryFor(db, entry, owner, parsed, { ip, ua }, { authMethod: ba0?.authMethod === 'wallet' ? 'wallet' : 'telegram', wallet: ba0?.walletAddress ?? null, chainId: ba0?.walletChainId ?? null, proof: ba0?.walletProof ?? null })
	if (isRefusal(built)) return c.json({ success: false, error: built.refuse.code, error_code: built.refuse.code, message: built.refuse.message }, built.refuse.status)
	let created
	try {
		const ba = c.get('bankAuth')
		const requester = ba?.authMethod === 'wallet' && ba.walletAddress ? { authMethod: 'wallet' as const, wallet: ba.walletAddress, chainId: ba.walletChainId ?? null } : { authMethod: 'telegram' as const, wallet: null }
		created = await createOrReuseApproval(db, { owner, method, route, path, bodyHash, idempotencyKey, summary: built, ip, ua, requester })
	} catch (e) {
		if (e instanceof ApprovalLimitError) return fail(c, 429, e.code, e.message)
		throw e
	}
	const { row, reused } = created
	// notifyApproval is a no-op (false) for a user without a Telegram id: wallet-only users decide in the web UI with their wallet.
	const notified = reused ? false : await notifyApproval(userId, row.id, built)
	return c.json(
		{ approvalRequired: true, approvalId: row.id, expiresAt: row.expiresAt.toISOString(), summary: row.summary, telegramDeepLink: await deepLinkFor('approve', row.id), notified, reused },
		202,
	)
}
