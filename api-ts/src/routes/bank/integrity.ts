import { bankDb } from '../../services/bank/db'
import { integrityForOwner } from '../../services/bank/integrity'
import type { BankRouteApp, BankRouteDeps } from './index'

export function register(app: BankRouteApp, deps: BankRouteDeps): void {
	const { resolveOwner, run } = deps
	// Owner-scoped: sync status + age per own account (wallet-level), own ledger figure only.
	app.get('/integrity', async (c) => {
		const owner = await resolveOwner(c)
		return run(c, bankDb(() => integrityForOwner(owner)))
	})
	// Global ops totals moved to GET /admin/bank/integrity (adminAuth: lockout + audit); no admin-key check lives on owner-authenticated routers.
}
