import type { Context } from 'hono'
import type { ZodTypeAny } from 'zod'
import { FxExecuteSchema, OpenAccountSchema, TransferSchema } from '../routes/bank/schemas'
import { formatZodErrors } from '../routes/validators'
import { resolveRequestIp } from './ipRateLimit'
import { buildApprovalSummary } from '../services/bank/approvalSummary'
import { deepLinkFor, notifyApproval } from '../services/bank/approvalNotify'
import { ownerRateLimit } from '../services/bank/ownerRateLimit'
import { REPLAY_GATES, canonicalJson, consume, createActionApproval, getDb, sha256 } from '../services/bank/webApprovals'

/**
 * MONEY-PATH hook for the web bank (WP-A). Browser sessions (`authSource === 'web'`) may READ everything but may
 * only call the non-GET routes listed here. Every other non-GET route needs an approval in Telegram (WP-B).
 *
 * Rules (see docs/plans/neobank-web-auth-status.md for the line-by-line classification):
 *  - exact method + exact mount-relative path, no params, no wildcards: a route that is not listed is DENIED;
 *  - a route is safe only if it moves nothing and creates no obligation on the user's funds.
 */
export const WEB_SAFE: ReadonlySet<string> = new Set([
	'POST /session/logout',
	'POST /fx/quote',
	'POST /ramps/quote',
	'POST /remittance/quote',
	'POST /chains/fee-model',
	'POST /ramps/qr/parse',
	'POST /ramps/qr/generate',
	'POST /network/resolve',
	'POST /payments/invoices',
])

/**
 * Unauthenticated (public) bank routes, mounted OUTSIDE bankAuth at /bank/web-login (routes/bankWebLogin.ts). Each is gated by something other than a session:
 *  - POST /start: creates a pending login row; IP rate limited (30/min) + 10 pending per IP; moves nothing, grants nothing until approved in Telegram.
 *  - GET /:loginId: status only, and only to the browser holding the binding cookie (others get 404).
 *  - POST /complete: needs the binding cookie AND an approved, unexpired, unconsumed row (one atomic UPDATE); mints a 12h session.
 */
export const PUBLIC_UNAUTHENTICATED: readonly string[] = ['POST /bank/web-login/start', 'GET /bank/web-login/:loginId', 'POST /bank/web-login/complete']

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

/** Route-level body schemas reachable without importing handlers: garbage is rejected before it is ever sent for approval. */
const ROUTE_SCHEMAS: Record<string, ZodTypeAny> = {
	'POST /transfers': TransferSchema,
	'POST /fx/execute': FxExecuteSchema,
	'POST /accounts': OpenAccountSchema,
}

/** Normalised routes whose handler needs an idempotency key (body `idempotencyKey` or `Idempotency-Key` header). */
const KEYED_ROUTES: ReadonlySet<string> = new Set([
	'/transfers', '/orgs/:id/transfers', '/fx/execute', '/credit/draw', '/credit/repay', '/credit/withdraw-collateral', '/credit/unsecured',
	'/credit/receivables/finance', '/earn/deposit', '/earn/withdraw', '/escrows', '/payments/invoices/pay', '/streams', '/streams/:id/usage',
	'/ramps/offramp', '/remittance/send', '/payroll/ewa/schedules/:id/:id/advance', '/payroll/ewa/streams/:id/advance',
])

/** Column widths of bank_web_approvals (path 400, route 200, idempotency_key 160). */
const MAX_PATH = 400
const MAX_ROUTE = 200
const MAX_KEY = 160

const DECIDE_RE = /^\/approvals\/(?:login\/)?[^/]+\/(?:approve|decline)$/
const CANCEL_RE = /^\/approvals\/[^/]+\/cancel$/

/** Segments that look like ids (contain a digit or are long) become `:id`. */
export const normaliseRoute = (rel: string): string =>
	rel.split('/').map((seg, i) => (i > 0 && seg && (/\d/.test(seg) || seg.length > 20) ? ':id' : seg)).join('/')

const fail = (c: Context, status: 400 | 403 | 429, code: string, message: string, extra: Record<string, unknown> = {}) =>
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
 * Only called for authSource==='web', non-GET, after the CSRF checks and the MINIAPP_ONLY policy (bankWebPolicy.ts).
 * The request body is hashed and summarised but NEVER stored (the client re-submits it with X-Bank-Approval; only the hash must match).
 */
export async function requireWebApproval(c: Context): Promise<Response | null> {
	if (isWebSafe(c.req.method, c.req.path)) return null
	const method = c.req.method.toUpperCase()
	const rel = bankRelativePath(c.req.path)
	if (rel === null) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
	// Decisions are Mini App only: a browser session can never approve anything (and cannot create an approval for it).
	if (method === 'POST' && DECIDE_RE.test(rel)) return fail(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
	if (method === 'POST' && CANCEL_RE.test(rel)) return null // handler: owner-scoped cancel of the session's own pending approval
	const userId = c.get('bankAuth')?.userId
	if (!userId) return fail(c, 403, 'WEB_APPROVAL_REQUIRED', 'Approve this in Telegram')
	const owner = { ownerType: 'user', ownerId: String(userId) }

	let raw = ''
	try { raw = await c.req.text() } catch { return fail(c, 400, 'INVALID_BODY', 'Unreadable body') }
	let body: unknown = null
	if (raw.trim()) {
		try { body = JSON.parse(raw) } catch { return fail(c, 400, 'INVALID_JSON', 'Body must be JSON') }
	}
	const route = normaliseRoute(rel)
	const search = new URL(c.req.url).search
	const path = `${rel}${search}`
	const bodyHash = sha256(canonicalJson(body))
	const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
	const headerKey = c.req.header('Idempotency-Key')?.trim() || null
	const idempotencyKey = (typeof obj.idempotencyKey === 'string' && obj.idempotencyKey ? obj.idempotencyKey : null) ?? headerKey
	const approvalId = c.req.header('X-Bank-Approval')?.trim()
	// Over-long inputs are refused up front (never silently truncated into an approval that could not be consumed or would 500 on insert).
	if (path.length > MAX_PATH || route.length > MAX_ROUTE) return fail(c, 400, 'REQUEST_TOO_LONG', 'Request path or query is too long')
	if (idempotencyKey && idempotencyKey.length > MAX_KEY) return fail(c, 400, 'REQUEST_TOO_LONG', 'Idempotency key is too long (max 160 characters)')
	const db = await getDb()

	if (approvalId) {
		const fp = { method, path, bodyHash, idempotencyKey }
		const r = await consume(db, approvalId, owner, fp)
		if (r.ok) return null
		if (r.code === 'APPROVAL_USED' && idempotencyKey) {
			const gate = REPLAY_GATES[`${method} ${rel}`]
			// Same approval, same request, and the stored result already exists: the idempotency layer answers it, nothing executes anew.
			if (gate && (await gate(db, owner, idempotencyKey))) return null
		}
		return fail(c, 403, r.code, REFUSALS[r.code] ?? 'Approval refused')
	}

	const schema = ROUTE_SCHEMAS[`${method} ${rel}`]
	if (schema) {
		const parsed = schema.safeParse(body)
		if (!parsed.success) return c.json({ error: 'Validation Error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsed.error) }, 400)
	}
	if (KEYED_ROUTES.has(route) && !idempotencyKey) return fail(c, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey required (body field or Idempotency-Key header)', { fields: { idempotencyKey: 'required' } })
	try { ownerRateLimit('approval-create', owner as never, 20) } catch { return fail(c, 429, 'RATE_LIMITED', 'Too many approval requests; retry in a minute') }

	const ip = resolveRequestIp(c)
	const ua = c.req.header('User-Agent') ?? null
	const summary = await buildApprovalSummary(db, { method, route, path, body, owner, ip, ua, at: new Date() })
	const row = await createActionApproval(db, { owner, method, route, path, bodyHash, idempotencyKey, summary, ip, ua })
	const notified = await notifyApproval(userId, row.id, summary)
	return c.json(
		{ approvalRequired: true, approvalId: row.id, expiresAt: row.expiresAt.toISOString(), summary, telegramDeepLink: await deepLinkFor('approve', row.id), notified },
		202,
	)
}
