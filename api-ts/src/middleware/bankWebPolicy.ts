/**
 * Route classification for browser (web) bank sessions (security round). FAIL CLOSED:
 *  1. MINIAPP_ONLY (any method): secret/key/PII-export routes and Mini App management routes. A web session gets 403 MINIAPP_ONLY.
 *  2. Any other GET/HEAD must match WEB_OK_GET (the reviewed list, one entry per route). A GET added later and not listed here is DENIED.
 *  3. Non-GET: unchanged (WEB_SAFE list, else Telegram approval) in bankWebApproval.ts.
 * Full table with rationale: docs/plans/neobank-web-auth-status.md.
 */

export const WEB_SAFE: ReadonlySet<string> = new Set([
	'POST /session/logout',
	'POST /session/revoke-others', // R2: sign-in visibility; owner-scoped session revoke, moves no money
	'POST /session/revoke',
	'POST /fx/quote',
	'POST /ramps/quote',
	'POST /remittance/quote',
	'POST /chains/fee-model',
	'POST /ramps/qr/parse',
	'POST /ramps/qr/generate',
	'POST /network/resolve',
	'POST /payments/invoices',
	// WP-W3 non-custodial wallet routes: build UNSIGNED txs / record a user-supplied hash; the handlers 403 anything but a wallet session. Nothing moves server-side.
	'POST /wallet/tx/transfer',
	'POST /wallet/tx/invoice-pay',
	'POST /wallet/tx/deposit',
	'POST /wallet/tx/record',
])

/**
 * Round 2: the ONLY mutating routes a web session may request approval for. Each has a strict schema + reviewed summary builder in
 * services/bank/webApprovable.ts. Any other non-GET not in WEB_SAFE (and not the approvals cancel/decide handlers) -> MINIAPP_ONLY.
 */
export const WEB_APPROVABLE_ROUTES = ['POST /transfers', 'POST /remittance/send', 'POST /fx/execute', 'POST /payments/invoices/pay', 'POST /accounts'] as const
/** Publish an invoice (draft -> open) is web-allowed for the invoice's own payee only (checked in requireWebApproval + the service's ownedAsPayee): it moves no money and creates a request that pays into the owner's own account. */
/** Own-account deposit detection: credits only on-chain deposits already received; owner-scoped + rate-limited in the handler; idempotent (no double credit). Safe for Telegram web AND wallet sessions. */
export const SYNC_DEPOSIT_RE = /^\/accounts\/([^/]+)\/sync-deposit$/
/** Claim redemption by a WALLET session (bankWebApproval refuses every other web session; the service re-checks the bound wallet). */
export const CLAIM_RE = /^\/remittance\/claim\/[^/]+$/
export const INVOICE_PUBLISH_RE = /^\/payments\/invoices\/([^/]+)\/publish$/
const APPROVALS_RE = /^\/approvals\/(?:login\/)?[^/]+\/(?:approve|approve-wallet|decline|cancel)$/

/** Patterns are mount-relative; `:x` matches exactly one segment, a trailing `/*` matches the prefix and anything below. */
export const MINIAPP_ONLY: readonly string[] = [
	'/privacy/compliance-export', // returns the stealth viewSecret
	'/privacy/*', // key material / stealth inputs: every other privacy route is also Mini App only (announcements is listed in WEB_OK_GET and checked first)
	'/cards/reveal-config', // card reveal client config
	'/cards/:id/reveal-key', // card reveal ephemeral key
	'/platform/*', // developer / partner API: config, customers, events, connector exports, reserve reports (key / webhook-secret surface)
	'/agents/pay/:slug', // x402 paywall proxy (all methods)
	'/ramps/kyc/:provider', // KYC document / PII refresh
	'/ramps/kyc', // KYC document submission
	'/web-sessions', // manage signed-in browsers
	'/web-sessions/*',
	// Round 2 (item 7): full bank account numbers / IBANs / CSV exports are never served to a browser session.
	'/ramps/external-accounts', '/ramps/virtual-accounts', '/payroll/payees', '/orgs/:orgId/books/export.csv',
]

/** Reviewed GET routes a browser may read. Keep sorted by area. */
export const WEB_OK_GET: readonly string[] = [
	'/session',
	'/session/sessions',
	'/wallet/balances', '/remittance/claim/:token', '/wallet/activity', '/wallet/me', // WP-W3: read-only, scoped to the session wallet (handler 403s non-wallet sessions)
	'/summary', '/inbox', '/feed', '/integrity',
	'/assets', '/ops/alerts', '/accounts', '/accounts/:id', '/accounts/:id/statement', '/accounts/:id/reconcile', '/accounts/:id/features',
	'/transfers', '/transfers/:id',
	'/recipients/resolve', '/recipients/recent',
	'/approvals/:id', '/approvals/:id/typed-data',
	'/agents/mandates', '/agents/resources', '/agents/directory',
	'/cards', '/cards/:id', '/cards/:id/transactions', '/cards/:id/authorizations',
	'/privacy/announcements',
	'/credit/markets', '/credit/lines', '/credit/lines/:id', '/credit/events', '/credit/refunds/pending', '/credit/score',
	'/earn/vaults', '/earn/positions', '/earn/history', '/earn/settings',
	'/payments/invoices', '/payments/invoices/:id', '/payments/request/parse', '/escrows', '/escrows/:id', '/streams', '/streams/:id',
	'/payroll/runs', '/payroll/runs/:id', '/payroll/runs/:id/receipts', '/payroll/my-payouts', '/payroll/schedules',
	'/payroll/ewa/schedules/:id/:payeeId', '/payroll/pools', '/payroll/pools/receivables', '/payroll/pools/:id',
	'/network/address/:handle', '/network/.well-known/suwappu-pay/:handle',
	'/ramps/rails', '/ramps/providers', '/ramps/transfers', '/ramps/transfers/:id',
	'/remittance', '/remittance/identity', '/remittance/corridors', '/remittance/:id',
	'/segments', '/segments/:segment',
	// business (org) reads: books, members, treasury views; no key material
	'/orgs', '/orgs/:orgId', '/orgs/:orgId/accounts', '/orgs/:orgId/approval-policies', '/orgs/:orgId/approval-requests', '/orgs/:orgId/audit', '/orgs/:orgId/bills', '/orgs/:orgId/books/categories', '/orgs/:orgId/books/entries', '/orgs/:orgId/books/journal', '/orgs/:orgId/card-budgets', '/orgs/:orgId/collections/ageing', '/orgs/:orgId/collections/dunning', '/orgs/:orgId/members', '/orgs/:orgId/treasury', '/orgs/:orgId/treasury/fx-exposure', '/orgs/:orgId/treasury/policies', '/orgs/:orgId/treasury/runway', '/orgs/:orgId/treasury/sweep-plan', '/orgs/:orgId/vendors',
]

const toRegex = (p: string): RegExp => {
	const star = p.endsWith('*')
	const base = p.replace(/\/?\*$/, '')
	const re = base.split('/').map((x) => (x.startsWith(':') ? '[^/]+' : x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')
	return new RegExp(star ? `^${re}(?:/.*)?$` : `^${re}$`)
}
const MINIAPP_RE = MINIAPP_ONLY.map(toRegex)
const WEB_OK_RE = WEB_OK_GET.map(toRegex)

/** Mount-relative path with trailing slashes removed (so `/x/` cannot dodge an exact deny). Hono matching is case-sensitive, so case variants 404. */
const canon = (rel: string): string => (rel.length > 1 ? rel.replace(/\/+$/, '') || '/' : rel)

export type WebClass = 'web_ok' | 'miniapp_only' | 'approval' // approval = non-GET, handled by bankWebApproval

/** `/privacy/*` is a broad deny; the single exact GET `/privacy/announcements` is carved out of it. */
const isMiniappOnly = (method: string, p: string): boolean => {
	if (method === 'GET' && p === '/privacy/announcements') return false
	return MINIAPP_RE.some((r) => r.test(p))
}

export function classifyForWeb(method: string, rel: string): WebClass {
	const p = canon(rel)
	const m = method.toUpperCase()
	if (isMiniappOnly(m, p)) return 'miniapp_only'
	if (m === 'GET' || m === 'HEAD') return WEB_OK_RE.some((r) => r.test(p)) ? 'web_ok' : 'miniapp_only' // unclassified GET: deny
	const key = `${m} ${p}`
	if (WEB_SAFE.has(key) || (WEB_APPROVABLE_ROUTES as readonly string[]).includes(key) || (m === 'POST' && (APPROVALS_RE.test(p) || INVOICE_PUBLISH_RE.test(p) || SYNC_DEPOSIT_RE.test(p) || CLAIM_RE.test(p)))) return 'approval'
	return 'miniapp_only' // default-deny: any other mutation is Telegram-only
}

export const webDenied = (method: string, rel: string): boolean => classifyForWeb(method, rel) === 'miniapp_only'
