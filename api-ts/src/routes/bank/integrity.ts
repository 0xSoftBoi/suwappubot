import { timingSafeEqual } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { bankDb } from '../../services/bank/db'
import { integrityForOwner, opsIntegrity } from '../../services/bank/integrity'
import type { BankRouteApp, BankRouteDeps } from './index'

const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export function register(app: BankRouteApp, deps: BankRouteDeps): void {
	const { resolveOwner, run } = deps
	// Owner-scoped: sync status + age per own account (wallet-level), own ledger figure only.
	app.get('/integrity', async (c) => {
		const owner = await resolveOwner(c)
		return run(c, bankDb(() => integrityForOwner(owner)))
	})
	// Ops-scoped: global totals. /ops/alerts is owner-scoped (own stuck items), so global data needs the admin key.
	app.get('/ops/integrity', async (c) => {
		const key = process.env.ADMIN_API_KEY
		const given = c.req.header('X-Admin-Key')
		if (!key) throw new HTTPException(500, { message: 'Admin API key not configured' })
		if (!given || !safeEq(given, key)) throw new HTTPException(401, { message: 'Invalid admin key' })
		return run(c, bankDb(() => opsIntegrity()))
	})
}
