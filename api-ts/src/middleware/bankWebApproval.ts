import type { Context } from 'hono'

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

/**
 * Returns a Response to short-circuit with, or null to let the request through.
 * WP-B replaces the body of this function (create a pending approval, answer 202 / consume an approved one).
 */
export function requireWebApproval(c: Context): Response | null {
	if (isWebSafe(c.req.method, c.req.path)) return null
	return c.json({ error: 'WEB_APPROVAL_REQUIRED', error_code: 'WEB_APPROVAL_REQUIRED', message: 'Approve this in Telegram' }, 403)
}
