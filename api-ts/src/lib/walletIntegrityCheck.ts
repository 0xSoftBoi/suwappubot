import postgres from 'postgres'
import { logger } from './logger'

/**
 * Boot-time, read-only integrity check for agent managed wallets.
 *
 * Before the prediction-signing fix, an agent could put `walletAddress` /
 * `subOrgId` in its own metadata and have prediction routes sign with them.
 * Those keys are rejected now, but rows written earlier would still be in the
 * database. This logs how many exist (and which agents), plus Polymarket
 * credential rows whose address is not the agent's server-provisioned wallet.
 *
 * It only reads, logs ids and counts (never addresses' owners, keys or
 * credentials), uses its own short-lived connection, and can never fail boot.
 */
export async function runWalletIntegrityCheck(databaseUrl: string | undefined): Promise<void> {
	if (!databaseUrl) return
	const sql = postgres(databaseUrl, {
		max: 1,
		idle_timeout: 5,
		connect_timeout: 10,
		ssl: 'require',
		connection: { statement_timeout: 20000 },
	})
	try {
		const spoofed = await sql`
			select uuid::text as id from agents
			where jsonb_exists(metadata::jsonb, 'walletAddress') or jsonb_exists(metadata::jsonb, 'subOrgId')
			order by id limit 50`
		const managed = await sql`
			select count(*)::int as n from agents where jsonb_exists(metadata::jsonb, 'wallet_address')`
		const mismatched = await sql`
			select pa.id, pa.agent_id, (a.id is null) as orphan
			from polymarket_accounts pa
			left join agents a on a.uuid::text = pa.agent_id or a.id::text = pa.agent_id
			where a.id is null
			   or lower(pa.wallet_address) <> lower(coalesce(a.metadata::jsonb->>'wallet_address', ''))
			order by pa.id limit 50`
		const total = await sql`select count(*)::int as n from polymarket_accounts`
		// Agents whose metadata points at a python wallet row that was not created for
		// them (same rule as _verify_agent_owns_wallet in api/routes/internal.py).
		const unboundWallets = await sql`
			select a.uuid::text as id
			from agents a
			left join wallets w on w.id::text = a.metadata::jsonb->>'internal_wallet_id'
			left join users u on u.id = w.user_id
			where a.metadata::jsonb->>'internal_wallet_id' is not null
			  and (u.username is distinct from 'agent_' || left(a.uuid::text, 8)
			       or u.telegram_id >= 0
			       or u.id::text is distinct from a.metadata::jsonb->>'internal_user_id'
			       or lower(w.address) is distinct from lower(a.metadata::jsonb->>'wallet_address'))
			order by id limit 50`
		// Swaps whose recorded route pays the old quote placeholder address instead
		// of the user's wallet (webapp /swap/execute signed placeholder-receiver quotes).
		const placeholderSwaps = await sql`
			select id, status, tx_hash, created_at from swap_transactions
			where route_data ilike '%"toAddress":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"%'
			   or route_data ilike '%"toAddress": "0xd8da6bf26964af9d7eed9e03e53415d37aa96045"%'
			order by id desc limit 50`
		const clean =
			spoofed.length === 0 && mismatched.length === 0 && unboundWallets.length === 0 && placeholderSwaps.length === 0
		const payload = {
			event: 'wallet_integrity_check',
			clean,
			agentsWithManagedWallet: managed[0]?.n ?? 0,
			agentsWithSpoofableMetadataKeys: spoofed.length,
			spoofedAgentIds: spoofed.map((r) => r.id),
			agentsWithUnboundInternalWallet: unboundWallets.length,
			unboundWalletAgentIds: unboundWallets.map((r) => r.id),
			polymarketAccounts: total[0]?.n ?? 0,
			polymarketAccountsNotOnManagedWallet: mismatched.length,
			swapsPaidToQuotePlaceholder: placeholderSwaps.length,
			placeholderSwapRows: placeholderSwaps.map((r) => ({
				id: r.id,
				status: r.status,
				txHash: r.tx_hash,
				createdAt: r.created_at,
			})),
			mismatchedPolymarketRows: mismatched.map((r) => ({
				id: r.id,
				agentId: r.agent_id,
				orphan: r.orphan,
			})),
		}
		if (clean) logger.info(payload, '[integrity] wallet integrity check clean')
		else logger.warn(payload, '[integrity] wallet integrity check found rows to review')
	} catch (err) {
		logger.warn(
			{ event: 'wallet_integrity_check_failed', error: String(err).slice(0, 300) },
			'[integrity] wallet integrity check could not run',
		)
	} finally {
		await sql.end({ timeout: 5 }).catch(() => {})
	}
}
