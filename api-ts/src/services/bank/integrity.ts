/**
 * Bank truth checks. READ-ONLY with respect to funds: nothing here moves money or writes ledger tables. It observes
 * and records into bank_reconcile_state / bank_reconcile_runs / bank_invariant_results / bank_integrity_alerts.
 *
 *  - reconcile-chain  : per (wallet address, chain, asset): on-chain value at ONE pinned block per chain vs the SUM of
 *                       ledger balances of every account backed by that wallet (+/- in-flight transfers).
 *  - ledger-invariants: SQL self-consistency checks of the ledger.
 *  - integrity-watchdog: raises an alert when either job has not succeeded in 3x its interval.
 * Design + tolerances: docs/plans/neobank-truth-checks-status.md.
 */
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { RPC_ENDPOINTS } from '../../config/chains'
import { logger } from '../../lib/logger'
import { findAsset } from './assets'
import { bankDb } from './db'
import { registerBankJob } from './jobs'

type Row = Record<string, string | null>
export type SyncStatus = 'in_sync' | 'settling' | 'settling_overdue' | 'drift' | 'unknown'
/** Owner-facing status: `settling_overdue` is exposed as `settling` + `overdue: true`. */
export type PublicSyncStatus = 'in_sync' | 'settling' | 'drift' | 'unknown'

const DRIFT_CONFIRM_RUNS = 2
const RECONCILE_INTERVAL_S = 120
const INVARIANT_INTERVAL_S = 300
const WATCHDOG_INTERVAL_S = 300
const MAX_RUN_HISTORY = 500
const RPC_BATCH = 50
const RPC_TIMEOUT_MS = 12_000
const RPC_RETRIES = 2
const POOL = 4
const JOB_INTERVALS: Record<string, number> = { 'reconcile-chain': RECONCILE_INTERVAL_S, 'ledger-invariants': INVARIANT_INTERVAL_S }

async function withDb<A>(f: Parameters<typeof bankDb<A>>[0]): Promise<A> {
	const { runEffect } = await import('../../runtime')
	return runEffect(bankDb(f))
}
const rowsOf = (r: unknown): Row[] => r as Row[]
const jlog = (job: string, event: string, extra: Record<string, unknown> = {}) => logger.info({ job, event, ...extra }, `bank: ${job} ${event}`)

// ------------------------------------------------------------------ alerts (dedup + auto-resolve)

async function raiseAlert(key: string, severity: 'warning' | 'high' | 'critical', title: string, detail: Record<string, unknown>): Promise<void> {
	await withDb((db) =>
		db.execute(sql`
			insert into bank_integrity_alerts (alert_key, severity, title, detail, first_raised_at, last_seen_at, resolved_at)
			values (${key}, ${severity}, ${title}, ${JSON.stringify(detail)}::jsonb, now(), now(), null)
			on conflict (alert_key) do update set severity = excluded.severity, title = excluded.title, detail = excluded.detail, last_seen_at = now(),
				first_raised_at = case when bank_integrity_alerts.resolved_at is null then bank_integrity_alerts.first_raised_at else now() end,
				resolved_at = null`),
	)
	logger.error({ alertKey: key, severity, title, ...detail }, 'bank: integrity alert raised')
}

async function resolveAlert(key: string): Promise<void> {
	const r = rowsOf(
		await withDb((db) => db.execute(sql`update bank_integrity_alerts set resolved_at = now() where alert_key = ${key} and resolved_at is null returning alert_key`)),
	)
	if (r.length) logger.info({ alertKey: key }, 'bank: integrity alert resolved')
}

// ------------------------------------------------------------------ run tracking

async function tracked<T extends Record<string, unknown>>(job: string, fn: () => Promise<T>): Promise<void> {
	const id = `run_${randomUUID().replace(/-/g, '')}`
	const t0 = Date.now()
	await withDb((db) => db.execute(sql`insert into bank_reconcile_runs (id, job, started_at, outcome) values (${id}, ${job}, now(), 'running')`)).catch(() => undefined)
	try {
		const summary = await fn()
		await withDb((db) => db.execute(sql`update bank_reconcile_runs set finished_at = now(), outcome = 'ok', summary = ${JSON.stringify(summary)}::jsonb where id = ${id}`))
		jlog(job, 'done', { durationMs: Date.now() - t0, outcome: 'ok', ...summary })
	} catch (e) {
		await withDb((db) => db.execute(sql`update bank_reconcile_runs set finished_at = now(), outcome = 'error', error = ${String(e).slice(0, 500)} where id = ${id}`)).catch(() => undefined)
		throw e
	} finally {
		await withDb((db) =>
			db.execute(sql`delete from bank_reconcile_runs where job = ${job} and id not in (select id from bank_reconcile_runs where job = ${job} order by started_at desc limit ${MAX_RUN_HISTORY})`),
		).catch(() => undefined)
	}
}

// ------------------------------------------------------------------ RPC (batched, pinned block, timeout + retry)

interface RpcCall { to: string; data: string }

async function rpcPost(url: string, body: unknown): Promise<unknown> {
	let last: unknown
	for (let i = 0; i <= RPC_RETRIES; i++) {
		try {
			const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			return await res.json()
		} catch (e) {
			last = e
			await new Promise((r) => setTimeout(r, 250 * 2 ** i))
		}
	}
	throw new Error(`rpc failed: ${String(last)}`)
}

async function pinnedBlock(chain: string): Promise<bigint> {
	const url = RPC_ENDPOINTS[chain]
	if (!url) throw new Error(`no RPC endpoint for chain ${chain}`)
	const j = (await rpcPost(url, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })) as { result?: string; error?: { message: string } }
	if (!j.result) throw new Error(`eth_blockNumber: ${j.error?.message ?? 'no result'}`)
	return BigInt(j.result)
}

interface Receipt { block: bigint; ok: boolean }

/** Batched eth_getTransactionReceipt. Entry: Receipt (mined), null (not mined / unknown to node) or Error (RPC failure for that hash). */
async function batchReceipts(chain: string, hashes: string[]): Promise<Map<string, Receipt | null | Error>> {
	const url = RPC_ENDPOINTS[chain]
	const out = new Map<string, Receipt | null | Error>()
	for (let i = 0; i < hashes.length; i += RPC_BATCH) {
		const slice = hashes.slice(i, i + RPC_BATCH)
		try {
			const body = slice.map((h, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_getTransactionReceipt', params: [h] }))
			const res = (await rpcPost(url, body)) as Array<{ id: number; result?: { blockNumber?: string | null; status?: string } | null; error?: { message: string } }>
			if (!Array.isArray(res)) throw new Error('batch not supported by RPC')
			const byId = new Map(res.map((r) => [r.id, r]))
			slice.forEach((h, k) => {
				const r = byId.get(k)
				if (!r || r.error || r.result === undefined) out.set(h, new Error(r?.error?.message ?? 'missing batch result'))
				else if (r.result === null || !r.result.blockNumber) out.set(h, null)
				else out.set(h, { block: BigInt(r.result.blockNumber), ok: r.result.status === '0x1' })
			})
		} catch (e) {
			for (const h of slice) out.set(h, e instanceof Error ? e : new Error(String(e)))
		}
	}
	return out
}

/** One JSON-RPC batch of eth_calls at `block`. Result entry is a bigint or an Error (per-call isolation). */
async function batchBalanceOf(chain: string, block: bigint, calls: RpcCall[]): Promise<Array<bigint | Error>> {
	const url = RPC_ENDPOINTS[chain]
	const tag = `0x${block.toString(16)}`
	const out: Array<bigint | Error> = []
	for (let i = 0; i < calls.length; i += RPC_BATCH) {
		const slice = calls.slice(i, i + RPC_BATCH)
		try {
			const body = slice.map((c, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_call', params: [{ to: c.to, data: c.data }, tag] }))
			const res = (await rpcPost(url, body)) as Array<{ id: number; result?: string; error?: { message: string } }>
			if (!Array.isArray(res)) throw new Error('batch not supported by RPC')
			const byId = new Map(res.map((r) => [r.id, r]))
			for (let k = 0; k < slice.length; k++) {
				const r = byId.get(k)
				if (!r || r.error || r.result === undefined) out.push(new Error(r?.error?.message ?? 'missing batch result'))
				else out.push(r.result && r.result !== '0x' ? BigInt(r.result) : 0n)
			}
		} catch (e) {
			for (let k = 0; k < slice.length; k++) out.push(e instanceof Error ? e : new Error(String(e)))
		}
	}
	return out
}

// ------------------------------------------------------------------ reconcile-chain

interface Group {
	key: string
	address: string
	asset: string
	accountIds: string[]
	ledger: bigint
	savings: Map<string, bigint> // savings account id -> ledger principal
	inOut: bigint
	inIn: bigint
	flights: Flight[]
}

/** One in-flight (pending/submitted) transfer touching a wallet group. */
interface Flight { id: string; dir: 'in' | 'out'; amt: bigint; hash: string | null; ledgerDebited: boolean; overdue: boolean }

export interface ReconcileSummary extends Record<string, unknown> {
	wallets: number
	in_sync: number
	settling: number
	settling_overdue: number
	drift: number
	unknown: number
	chains: Record<string, string>
}

const pad32 = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0')

async function readLedgerGroups(chain: string): Promise<Map<string, Group>> {
	// One repeatable-read snapshot: balances and in-flight transfers are mutually consistent.
	return withDb((db) =>
		db.transaction(
			async (tx) => {
				const accts = rowsOf(await tx.execute(sql`select id, lower(address) as address, asset, kind, balance_minor::text as bal from bank_accounts where chain = ${chain} and address is not null and status <> 'closed'`))
				const groups = new Map<string, Group>()
				const byAcct = new Map<string, Group>()
				for (const a of accts) {
					const key = `${a.address}|${chain}|${a.asset}`
					let g = groups.get(key)
					if (!g) groups.set(key, (g = { key, address: a.address!, asset: a.asset!, accountIds: [], ledger: 0n, savings: new Map(), inOut: 0n, inIn: 0n, flights: [] }))
					g.accountIds.push(a.id!)
					g.ledger += BigInt(a.bal!)
					if (a.kind === 'savings') g.savings.set(a.id!, BigInt(a.bal!))
					byAcct.set(a.id!, g)
				}
				const xfers = rowsOf(await tx.execute(sql`select t.id, t.from_account, t.to_account, t.amount_minor::text as amt, t.tx_hash,
						exists (select 1 from bank_ledger_entries e where e.transfer_id = t.id and e.phase = 'submit') as debited,
						(t.updated_at < now() - (${SLA_CASE}) * interval '1 minute') as overdue
						from bank_transfers t where t.status in ('pending','submitted') and t.chain = ${chain}`))
				for (const t of xfers) {
					const from = t.from_account ? byAcct.get(t.from_account) : undefined
					const to = t.to_account ? byAcct.get(t.to_account) : undefined
					if (from && from === to) continue // internal to the wallet: nets out
					const amt = BigInt(t.amt!)
					const hash = t.tx_hash ? t.tx_hash.toLowerCase() : null
					const flag = (x: unknown) => x === true || x === 't' || x === 'true'
					if (from) { from.inOut += amt; from.flights.push({ id: t.id!, dir: 'out', amt, hash, ledgerDebited: flag(t.debited), overdue: flag(t.overdue) }) }
					if (to) { to.inIn += amt; to.flights.push({ id: t.id!, dir: 'in', amt, hash, ledgerDebited: flag(t.debited), overdue: flag(t.overdue) }) }
				}
				return groups
			},
			{ isolationLevel: 'repeatable read' },
		),
	)
}

async function vaultAndCollateral(chain: string, g: Group, block: bigint, tokenAddress: string): Promise<{ vaultValue: bigint; principal: bigint; collateral: bigint }> {
	const { readContract, vaultAbi, blueAbi, MORPHO_BLUE } = await import('./earnCreditChain')
	const tag = `0x${block.toString(16)}`
	const ids = g.accountIds
	const pos = rowsOf(
		await withDb((db) =>
			db.execute(sql`select savings_account_id, vault, (shares_minor + pledged_shares_minor)::text as shares from bank_earn_positions where chain = ${chain} and savings_account_id = any(${sql.raw(`array[${ids.map((i) => `'${i.replace(/'/g, '')}'`).join(',')}]::text[]`)})`),
		),
	)
	let vaultValue = 0n
	let principal = 0n
	for (const p of pos) {
		const shares = BigInt(p.shares!)
		principal += g.savings.get(p.savings_account_id!) ?? 0n
		if (shares > 0n) vaultValue += await readContract<bigint>(chain, p.vault!, vaultAbi, 'convertToAssets', [shares], tag)
	}
	let collateral = 0n
	// The Morpho position lives at the LOAN account's wallet (address+chain), which may belong to a different asset group than the
	// collateral token's: select active lines by backing wallet address + chain (not by this group's account ids), and read each
	// distinct (market_id, wallet) position exactly once (several lines can share a market on one wallet).
	const lines = rowsOf(
		await withDb((db) =>
			db.execute(sql`select distinct l.market_id, l.collateral_token from bank_credit_lines l join bank_accounts a on a.id = l.account_id
				where l.kind = 'collateralized' and l.status = 'active' and l.collateral_savings_account_id is null and l.market_id is not null and l.collateral_token is not null
				and l.chain = ${chain} and a.chain = ${chain} and lower(a.address) = ${g.address.toLowerCase()}`),
		),
	)
	const seen = new Set<string>()
	for (const l of lines) {
		if (l.collateral_token!.toLowerCase() !== tokenAddress.toLowerCase()) continue
		const mk = `${l.market_id!.toLowerCase()}|${g.address.toLowerCase()}`
		if (seen.has(mk)) continue
		seen.add(mk)
		const p = await readContract<readonly [bigint, bigint, bigint]>(chain, MORPHO_BLUE, blueAbi, 'position', [l.market_id, g.address], tag)
		collateral += p[2]
	}
	return { vaultValue, principal, collateral }
}

interface Explanation { explained: bigint; ids: string[]; overdue: boolean; anomalies: string[]; error: string | null }

/**
 * Exact per-transfer explanation of `delta = onchain - ledger` at the pinned block (no amount band):
 *  - inbound, mined+success at/below the block: chain already +amt, ledger credit deferred to confirm  => +amt
 *  - outbound, ledger already debited (submit phase) and tx not (yet) mined at/below the block         => +amt (ledger ahead of chain);
 *    once mined the chain has caught up                                                                 => 0
 *  - not mined / no tx hash (no on-chain effect yet) => 0; mined but reverted => 0 and recorded as an anomaly.
 * Any receipt RPC failure for a needed hash => error (caller marks the wallet `unknown`).
 */
function explainFlights(g: Group, block: bigint, receipts: Map<string, Receipt | null | Error>): Explanation {
	const ex: Explanation = { explained: 0n, ids: [], overdue: false, anomalies: [], error: null }
	for (const f of g.flights) {
		let mined = false
		if (f.hash) {
			const r = receipts.get(f.hash)
			if (r instanceof Error) { ex.error = `receipt fetch failed for ${f.hash}: ${r.message}`.slice(0, 400); return ex }
			if (r && r.block <= block) {
				if (!r.ok) { ex.anomalies.push(`${f.id}: tx ${f.hash} mined but reverted`); continue }
				mined = true
			}
		}
		const contrib = f.dir === 'in' ? (mined ? f.amt : 0n) : f.ledgerDebited && !mined ? f.amt : 0n
		if (contrib === 0n) continue
		ex.explained += contrib
		ex.ids.push(f.id)
		if (f.overdue) ex.overdue = true
	}
	return ex
}

function classify(delta: bigint, ex: Explanation): SyncStatus {
	if (ex.error) return 'unknown'
	if (delta !== ex.explained) return 'drift'
	if (ex.explained === 0n) return 'in_sync'
	return ex.overdue ? 'settling_overdue' : 'settling'
}

async function persistState(
	g: { address: string; chain: string; asset: string },
	v: { ledger: bigint; onchain: bigint | null; out: bigint; inn: bigint; delta: bigint | null; explained: bigint | null; unexplained: bigint | null; transferIds: string[] | null; yieldMinor: bigint; status: SyncStatus; block: bigint | null; error: string | null },
	prev: { count: number } | undefined,
): Promise<number> {
	const prevCount = prev?.count ?? 0
	const count = v.status === 'drift' ? prevCount + 1 : v.status === 'unknown' ? prevCount : 0
	const s = (x: bigint | null) => (x === null ? null : x.toString())
	await withDb((db) =>
		db.execute(sql`
			insert into bank_reconcile_state (address, chain, asset, ledger_sum_minor, onchain_minor, in_flight_out_minor, in_flight_in_minor, delta_minor, unrealized_yield_minor, explained_minor, unexplained_minor, explained_transfer_ids, status, block_number, checked_at, first_drift_at, consecutive_drift_count, last_error)
			values (${g.address}, ${g.chain}, ${g.asset}, ${v.ledger.toString()}::numeric, ${s(v.onchain)}::numeric, ${v.out.toString()}::numeric, ${v.inn.toString()}::numeric, ${s(v.delta)}::numeric, ${v.yieldMinor.toString()}::numeric, ${s(v.explained)}::numeric, ${s(v.unexplained)}::numeric, ${v.transferIds === null ? null : JSON.stringify(v.transferIds)}::jsonb, ${v.status}, ${s(v.block)}::numeric, now(),
				${v.status === 'drift' ? sql`now()` : sql`null`}, ${count}, ${v.error})
			on conflict (address, chain, asset) do update set ledger_sum_minor = excluded.ledger_sum_minor,
				onchain_minor = case when excluded.status = 'unknown' then bank_reconcile_state.onchain_minor else excluded.onchain_minor end,
				in_flight_out_minor = excluded.in_flight_out_minor, in_flight_in_minor = excluded.in_flight_in_minor,
				delta_minor = case when excluded.status = 'unknown' then bank_reconcile_state.delta_minor else excluded.delta_minor end,
				unrealized_yield_minor = excluded.unrealized_yield_minor, explained_minor = excluded.explained_minor, unexplained_minor = excluded.unexplained_minor, explained_transfer_ids = excluded.explained_transfer_ids, status = excluded.status,
				block_number = coalesce(excluded.block_number, bank_reconcile_state.block_number),
				checked_at = now(),
				first_drift_at = case when excluded.status = 'drift' then coalesce(bank_reconcile_state.first_drift_at, now()) when excluded.status = 'unknown' then bank_reconcile_state.first_drift_at else null end,
				consecutive_drift_count = excluded.consecutive_drift_count, last_error = excluded.last_error`),
	)
	return count
}

async function reconcileChain(chain: string, summary: ReconcileSummary): Promise<void> {
	const count = (s: SyncStatus) => {
		summary.wallets++
		summary[s]++
	}
	const prevRows = rowsOf(await withDb((db) => db.execute(sql`select address, asset, consecutive_drift_count as c from bank_reconcile_state where chain = ${chain}`)))
	const prev = new Map(prevRows.map((r) => [`${r.address}|${chain}|${r.asset}`, { count: Number(r.c) }]))
	const url = RPC_ENDPOINTS[chain]
	const evm = !!url && chain !== 'solana'
	let block: bigint | null = null
	let blockErr: string | null = null
	// Ledger snapshot FIRST, then pin the block: anything the ledger already shows settled was mined at/below the later pinned block, and a
	// transfer that settles after the snapshot is still a flight here (explained from its receipt). The reverse order let a transfer confirm
	// between the pin and the snapshot, comparing a posted ledger credit against a pre-transfer chain balance (false drift).
	const groups = await readLedgerGroups(chain)
	if (evm) {
		try {
			block = await pinnedBlock(chain)
		} catch (e) {
			blockErr = String(e)
		}
	}
	const mark = async (g: Group, error: string) => {
		const n = await persistState({ address: g.address, chain, asset: g.asset }, { ledger: g.ledger, onchain: null, out: g.inOut, inn: g.inIn, delta: null, explained: null, unexplained: null, transferIds: null, yieldMinor: 0n, status: 'unknown', block, error }, prev.get(g.key))
		void n
		count('unknown')
	}
	const list = [...groups.values()]
	if (!evm || block === null) {
		const reason = !evm ? (chain === 'solana' ? 'solana batched reconcile not supported yet' : `chain ${chain} has no EVM RPC configured (unsupported)`) : `could not pin block: ${blockErr}`
		summary.chains[chain] = reason
		for (const g of list) await mark(g, reason)
		return
	}
	summary.chains[chain] = `block ${block}`
	const resolved = list.map((g) => ({ g, asset: findAsset(g.asset, chain) }))
	const known = resolved.filter((x) => x.asset?.family === 'evm')
	for (const x of resolved) if (!x.asset || x.asset.family !== 'evm') await mark(x.g, `unsupported asset ${x.g.asset} on ${chain}`)
	const hashes = [...new Set(known.flatMap((x) => x.g.flights.map((f) => f.hash).filter((h): h is string => !!h)))]
	const receipts = await batchReceipts(chain, hashes)
	const balances = await batchBalanceOf(chain, block, known.map((x) => ({ to: x.asset!.address, data: `0x70a08231${pad32(x.g.address)}` })))
	let idx = 0
	const work = known.map((x, i) => ({ ...x, bal: balances[i] }))
	const runOne = async ({ g, asset, bal }: (typeof work)[number]) => {
		try {
			if (bal instanceof Error) throw bal
			const { vaultValue, principal, collateral } = await vaultAndCollateral(chain, g, block, asset!.address)
			const unrealized = vaultValue > principal ? vaultValue - principal : 0n
			const onchain = bal + vaultValue + collateral
			const delta = onchain - unrealized - g.ledger
			const ex = explainFlights(g, block, receipts)
			const status = classify(delta, ex)
			const unexplained = delta - ex.explained
			const note = ex.error ?? (ex.anomalies.length ? `anomaly: ${ex.anomalies.join('; ')}`.slice(0, 400) : null)
			const n = await persistState({ address: g.address, chain, asset: g.asset }, { ledger: g.ledger, onchain, out: g.inOut, inn: g.inIn, delta, explained: ex.explained, unexplained, transferIds: ex.ids, yieldMinor: unrealized, status, block, error: note }, prev.get(g.key))
			count(status)
			const okey = `overdue:${g.key}`
			if (status === 'settling_overdue') await raiseAlert(okey, 'warning', `In-flight transfer overdue on ${chain}/${g.asset}`, { wallet: g.address, chain, asset: g.asset, deltaMinor: delta.toString(), explainedMinor: ex.explained.toString(), transferIds: ex.ids, block: block!.toString() })
			else await resolveAlert(okey)
			const key = `drift:${g.key}`
			if (status === 'drift' && n >= DRIFT_CONFIRM_RUNS) await raiseAlert(key, 'critical', `On-chain balance drifts from ledger on ${chain}/${g.asset}`, { wallet: g.address, chain, asset: g.asset, deltaMinor: delta.toString(), explainedMinor: ex.explained.toString(), unexplainedMinor: unexplained.toString(), transferIds: ex.ids, ledgerMinor: g.ledger.toString(), onchainMinor: onchain.toString(), block: block!.toString(), consecutiveDriftRuns: n })
			else if (status !== 'drift' && status !== 'unknown') await resolveAlert(key)
		} catch (e) {
			await mark(g, String(e).slice(0, 400))
		}
	}
	await Promise.all(Array.from({ length: Math.min(POOL, work.length) }, async () => { while (idx < work.length) await runOne(work[idx++]!) }))
}

export async function runReconcileChainOnce(): Promise<void> {
	await tracked('reconcile-chain', async () => {
		const summary: ReconcileSummary = { wallets: 0, in_sync: 0, settling: 0, settling_overdue: 0, drift: 0, unknown: 0, chains: {} }
		const chains = rowsOf(await withDb((db) => db.execute(sql`select distinct chain from bank_accounts where address is not null and status <> 'closed'`))).map((r) => r.chain!)
		const failedChains: string[] = []
		await Promise.all(chains.map((c) => reconcileChain(c, summary).catch((e) => { failedChains.push(c); summary.chains[c] = `failed: ${String(e).slice(0, 200)}`; jlog('reconcile-chain', 'chain_failed', { chain: c, err: String(e).slice(0, 300) }) })))
		// A failed chain must not look like a successful run to the watchdog: surface it so `tracked` records outcome='error'.
		if (failedChains.length) throw new Error(`reconcile failed on chain(s): ${failedChains.sort().join(', ')}`)
		return summary
	})
}

// ------------------------------------------------------------------ ledger-invariants

interface CheckDef { name: string; severity: 'high' | 'critical'; query: ReturnType<typeof sql> }

const SLA_CASE = sql`case t.type when 'internal' then 10 when 'onchain' then 60 when 'payout' then 120 when 'agent' then 60 when 'card' then 1440 else 240 end`
const CHECKS: CheckDef[] = [
	{ name: 'entries_sum_zero', severity: 'critical', query: sql`select transfer_id as id from bank_ledger_entries group by transfer_id, asset having sum(case when direction = 'credit' then amount_minor else -amount_minor end) <> 0` },
	{ name: 'balance_equals_entries', severity: 'critical', query: sql`select a.id from bank_accounts a left join (select account_id, sum(case when direction = 'credit' then amount_minor else -amount_minor end) s from bank_ledger_entries group by account_id) e on e.account_id = a.id where a.balance_minor <> coalesce(e.s, 0)` },
	{ name: 'no_negative_balance', severity: 'critical', query: sql`select id from bank_accounts where kind in ('checking','savings','escrow','pool') and balance_minor < 0` },
	{ name: 'stuck_transfers', severity: 'high', query: sql`select t.id from bank_transfers t where t.status in ('pending','submitted') and t.updated_at < now() - (${SLA_CASE}) * interval '1 minute'` },
	{ name: 'idempotency_hash_conflict', severity: 'high', query: sql`select owner_id || ':' || idempotency_key as id from bank_transfers group by owner_type, owner_id, idempotency_key, owner_id having count(distinct request_hash) > 1 union all select owner_id || ':' || idempotency_key from bank_earn_ops group by owner_type, owner_id, idempotency_key having count(distinct request_hash) > 1` },
	{ name: 'orphan_entries', severity: 'high', query: sql`select e.id from bank_ledger_entries e where not exists (select 1 from bank_transfers t where t.id = e.transfer_id) or not exists (select 1 from bank_accounts a where a.id = e.account_id)` },
]

async function recordInvariant(name: string, violations: number, samples: string[], error: string | null): Promise<void> {
	await withDb((db) =>
		db.execute(sql`insert into bank_invariant_results (check_name, violations, sample_ids, checked_at, error) values (${name}, ${violations}, ${JSON.stringify(samples)}::jsonb, now(), ${error})
			on conflict (check_name) do update set violations = excluded.violations, sample_ids = excluded.sample_ids, checked_at = now(), error = excluded.error`),
	)
}

const HOLD_SCAN_CAP = 2000

async function checkHoldsExceedBalance(): Promise<{ count: number; samples: string[]; scanned: number }> {
	const { totalHolds } = await import('./holds')
	return withDb((db) =>
		db.transaction(
			async (tx) => {
				const accts = rowsOf(await tx.execute(sql`select id, balance_minor::text as bal from bank_accounts where kind in ('checking','escrow','pool') and balance_minor > 0 and status <> 'closed' order by updated_at desc limit ${HOLD_SCAN_CAP}`))
				const bad: string[] = []
				for (const a of accts) if ((await totalHolds(a.id!, tx)) > BigInt(a.bal!)) bad.push(a.id!)
				return { count: bad.length, samples: bad.slice(0, 10), scanned: accts.length }
			},
			{ isolationLevel: 'repeatable read', accessMode: 'read only' },
		),
	)
}

export async function runLedgerInvariantsOnce(): Promise<void> {
	await tracked('ledger-invariants', async () => {
		const out: Record<string, number> = {}
		let errors = 0
		const settle = async (name: string, severity: 'high' | 'critical', count: number, samples: string[]) => {
			out[name] = count
			await recordInvariant(name, count, samples, null)
			if (count > 0) await raiseAlert(`invariant:${name}`, severity, `Ledger invariant violated: ${name}`, { check: name, violations: count, sampleIds: samples })
			else await resolveAlert(`invariant:${name}`)
		}
		for (const c of CHECKS) {
			try {
				const rows = rowsOf(await withDb((db) => db.transaction((tx) => tx.execute(sql`select * from (${c.query}) q`), { isolationLevel: 'repeatable read', accessMode: 'read only' })))
				await settle(c.name, c.severity, rows.length, rows.slice(0, 10).map((r) => String(r.id)))
			} catch (e) {
				errors++
				out[c.name] = -1
				await recordInvariant(c.name, 0, [], String(e).slice(0, 400)).catch(() => undefined)
			}
		}
		try {
			const h = await checkHoldsExceedBalance()
			await settle('holds_within_balance', 'critical', h.count, h.samples)
		} catch (e) {
			errors++
			out.holds_within_balance = -1
			await recordInvariant('holds_within_balance', 0, [], String(e).slice(0, 400)).catch(() => undefined)
		}
		// Failed checks are kept per-check (bank_invariant_results.error) but the run itself must not be recorded as ok.
		if (errors > 0) throw new Error(`${errors} invariant check(s) failed to run`)
		return { checks: out, errors }
	})
}

// ------------------------------------------------------------------ watchdog

async function lastRuns(): Promise<Record<string, { lastRunAt: string | null; lastOutcome: string | null; lastSuccessAt: string | null; intervalSeconds: number; stale: boolean }>> {
	const rows = rowsOf(
		await withDb((db) =>
			db.execute(sql`select job,
				(select max(started_at) from bank_reconcile_runs r where r.job = j.job) as last_run,
				(select outcome from bank_reconcile_runs r where r.job = j.job order by started_at desc limit 1) as last_outcome,
				(select max(finished_at) from bank_reconcile_runs r where r.job = j.job and outcome = 'ok') as last_ok
				from (values ('reconcile-chain'), ('ledger-invariants')) as j(job)`),
		),
	)
	const res: Awaited<ReturnType<typeof lastRuns>> = {}
	for (const r of rows) {
		const iv = JOB_INTERVALS[r.job!]!
		const ok = r.last_ok ? new Date(r.last_ok).getTime() : null
		res[r.job!] = {
			lastRunAt: r.last_run ? new Date(r.last_run).toISOString() : null,
			lastOutcome: r.last_outcome,
			lastSuccessAt: ok ? new Date(ok).toISOString() : null,
			intervalSeconds: iv,
			// never ran = not stale (job may be disabled by interval override); ran before but no success in 3x interval = stale
			stale: !!r.last_run && (ok === null || Date.now() - ok > 3 * iv * 1000),
		}
	}
	return res
}

export async function runIntegrityWatchdogOnce(): Promise<void> {
	const runs = await lastRuns()
	for (const [job, r] of Object.entries(runs)) {
		const key = `job_stale:${job}`
		if (r.stale) await raiseAlert(key, 'high', `Truth-check job ${job} has no successful run in 3x its interval`, { job, ...r })
		else await resolveAlert(key)
	}
}

registerBankJob('reconcile-chain', RECONCILE_INTERVAL_S, runReconcileChainOnce)
registerBankJob('ledger-invariants', INVARIANT_INTERVAL_S, runLedgerInvariantsOnce)
registerBankJob('integrity-watchdog', WATCHDOG_INTERVAL_S, runIntegrityWatchdogOnce)

// ------------------------------------------------------------------ read side

export interface AccountSyncStatus {
	accountId: string
	chain: string
	asset: string
	status: PublicSyncStatus
	/** True when status is `settling` but an in-flight transfer is past its SLA (internally `settling_overdue`). */
	overdue: boolean
	/** Why status is unknown, when it is. */
	reason: string | null
	checkedAt: string | null
	ageSeconds: number | null
	blockNumber: string | null
}

/** Owner-facing reason for an `unknown` sync state: fixed classified text only; the stored raw last_error (RPC/provider text) stays server-side. */
const safeSyncReason = (raw: string | null | undefined): string =>
	!raw ? 'unknown'
		: /unsupported|no EVM RPC|not supported/i.test(raw) ? 'unsupported chain or asset'
		: /pin block|rpc|http|timeout|fetch|receipt/i.test(raw) ? 'on-chain check temporarily unavailable'
		: 'on-chain check could not complete'

/**
 * Real on-chain sync status per account, via the account's wallet (address+chain+asset) reconcile state. Returns only
 * status/age/block: never other owners' figures, even when the wallet is shared. Accounts without a wallet are `unknown`.
 */
export async function syncStatusForAccounts(accountIds: string[]): Promise<Record<string, AccountSyncStatus>> {
	const ids = [...new Set(accountIds)].slice(0, 500)
	const out: Record<string, AccountSyncStatus> = {}
	if (!ids.length) return out
	const rows = rowsOf(
		await withDb((db) =>
			db.execute(sql`select a.id, a.chain, a.asset, a.address, s.status, s.checked_at, s.block_number::text as block, s.last_error
				from bank_accounts a left join bank_reconcile_state s on s.address = lower(a.address) and s.chain = a.chain and s.asset = a.asset
				where a.id = any(${sql.raw(`array[${ids.map((i) => `'${i.replace(/'/g, '')}'`).join(',')}]::text[]`)})`),
		),
	)
	for (const r of rows) {
		const at = r.checked_at ? new Date(r.checked_at) : null
		const raw = r.address && r.status ? (r.status as SyncStatus) : 'unknown'
		out[r.id!] = {
			accountId: r.id!,
			chain: r.chain!,
			asset: r.asset!,
			status: raw === 'settling_overdue' ? 'settling' : raw,
			overdue: raw === 'settling_overdue',
			reason: !r.address ? 'no custody wallet' : !r.status ? 'not checked yet' : r.status === 'unknown' ? safeSyncReason(r.last_error) : null,
			checkedAt: at ? at.toISOString() : null,
			ageSeconds: at ? Math.max(0, Math.floor((Date.now() - at.getTime()) / 1000)) : null,
			blockNumber: r.block ?? null,
		}
	}
	return out
}

/** Owner-scoped: the caller's own accounts with their own ledger figure and wallet-level sync status/age. */
export async function integrityForOwner(owner: { ownerType: string; ownerId: string }) {
	const accts = rowsOf(await withDb((db) => db.execute(sql`select id, kind, balance_minor::text as bal from bank_accounts where owner_type = ${owner.ownerType} and owner_id = ${owner.ownerId} and status <> 'closed' order by created_at limit 500`)))
	const st = await syncStatusForAccounts(accts.map((a) => a.id!))
	return { accounts: accts.map((a) => ({ ...st[a.id!]!, kind: a.kind!, ledgerMinor: a.bal! })) }
}

export async function opsIntegrity() {
	const totals = rowsOf(
		await withDb((db) =>
			db.execute(sql`select count(*)::text as wallets,
				count(*) filter (where status = 'in_sync')::text as in_sync, count(*) filter (where status = 'settling')::text as settling, count(*) filter (where status = 'settling_overdue')::text as settling_overdue,
				count(*) filter (where status = 'drift')::text as drift, count(*) filter (where status = 'unknown')::text as unknown,
				extract(epoch from now() - min(checked_at))::bigint::text as oldest_age from bank_reconcile_state`),
		),
	)[0]!
	const drifting = rowsOf(
		await withDb((db) => db.execute(sql`select address, chain, asset, delta_minor::text as delta, explained_minor::text as explained, unexplained_minor::text as unexplained, consecutive_drift_count as n, first_drift_at, block_number::text as block from bank_reconcile_state where status = 'drift' order by first_drift_at limit 50`)),
	)
	const inv = rowsOf(await withDb((db) => db.execute(sql`select check_name, violations, sample_ids, checked_at, error from bank_invariant_results order by check_name`)))
	const alerts = rowsOf(await withDb((db) => db.execute(sql`select alert_key, severity, title, detail, first_raised_at, last_seen_at from bank_integrity_alerts where resolved_at is null order by first_raised_at`)))
	const jobs = await lastRuns()
	return {
		wallets: { checked: Number(totals.wallets), in_sync: Number(totals.in_sync), settling: Number(totals.settling), settling_overdue: Number(totals.settling_overdue), drift: Number(totals.drift), unknown: Number(totals.unknown), oldestCheckAgeSeconds: totals.oldest_age === null ? null : Number(totals.oldest_age) },
		drifting: drifting.map((d) => ({ address: d.address, chain: d.chain, asset: d.asset, deltaMinor: d.delta, explainedMinor: d.explained, unexplainedMinor: d.unexplained, consecutiveDriftRuns: Number(d.n), firstDriftAt: d.first_drift_at ? new Date(d.first_drift_at).toISOString() : null, blockNumber: d.block })),
		invariants: inv.map((i) => ({ check: i.check_name, violations: Number(i.violations), sampleIds: i.sample_ids as unknown as string[], checkedAt: i.checked_at ? new Date(i.checked_at).toISOString() : null, error: i.error })),
		jobs,
		openAlerts: alerts.map((a) => ({ key: a.alert_key, severity: a.severity, title: a.title, detail: a.detail, firstRaisedAt: new Date(a.first_raised_at!).toISOString(), lastSeenAt: new Date(a.last_seen_at!).toISOString() })),
	}
}
