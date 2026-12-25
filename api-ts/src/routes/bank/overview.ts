import { Effect } from 'effect'
import { BankOverviewService } from '../../services/bank/BankOverviewService'
import type { BankRouteApp, BankRouteDeps } from './index'

/** Read-only home-screen data. Owner comes from auth only (never from query/body). */
export function register(app: BankRouteApp, deps: BankRouteDeps): void {
	const { resolveOwner, run } = deps

	app.get('/summary', async (c) => {
		const owner = await resolveOwner(c)
		return run(c, Effect.flatMap(BankOverviewService, (s) => s.summary(owner)))
	})

	app.get('/inbox', async (c) => {
		const owner = await resolveOwner(c)
		return run(c, Effect.flatMap(BankOverviewService, (s) => s.inbox(owner, deps.audience === 'webapp' ? (c.get('telegramUser' as never) as { username?: string } | undefined)?.username ?? null : undefined, (() => { const ba = c.get('bankAuth' as never) as { authMethod?: string; walletAddress?: string } | undefined; return ba?.authMethod === 'wallet' ? ba.walletAddress ?? null : null })(), (() => { const ba = c.get('bankAuth' as never) as { authMethod?: string; walletChainId?: number; walletProof?: 'eoa' | 'contract' } | undefined; return ba?.authMethod === 'wallet' && ba.walletChainId ? { chainId: ba.walletChainId, proof: ba.walletProof ?? 'contract' } : null })())))
	})
}
