/**
 * BankOverviewService: READ-ONLY server-computed home-screen data (GET /summary, GET /inbox).
 * Never writes, never moves funds. Money is integer base-unit strings (BigInt); the only float in the file is the
 * Morpho APY percent that BankEarnService already returns, which is converted to integer basis points immediately.
 *
 * Owner scoping: every query is bound to (owner_type, owner_id). Org items are only included for orgs where the
 * resolved actor has a bank_org_members row with a finance role (owner/admin/approver/accountant).
 */
import { type SQL, sql } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import type { DbClient } from '../../db'
import { BankEarnService, fetchVault } from './BankEarnService'
import { BankLedgerService } from './BankLedgerService'
import { classifyFailure } from './failureText'
import { resolveRate } from './BankBooksService'
import { resolveActor } from './BankOrgService'
import { type BankDeps, BankTransferService } from './BankTransferService'
import { type OrgRole, parseRate, validateDecision } from './bankOrgPure'
import { BANK_ASSETS, findAsset, fromMinor } from './assets'
import { type BankOwner, bankDb } from './db'
import { type BankError, bankErr } from './errors'
import { type BankTx, holdBreakdown, holdProviderNames } from './holds'
import { syncStatusForAccounts } from './integrity'
import { ownerRateLimit } from './ownerRateLimit'
import { listOpsAlerts } from './opsAlerts'

type Deps = BankDeps | BankTransferService | BankLedgerService | BankEarnService
type Fx<A> = Effect.Effect<A, BankError, Deps>

// ------------------------------------------------------------------ public shapes

export interface RateInfo {
	rate: string
	rateSource: string
	rateAsOf: string
	assumedPeg: boolean
}
import { summaryGasFor, type SummaryGas } from './gasPreflight'
export interface SummaryAccount {
	/** Native-gas readiness of the wallet behind this account; null = unknown (RPC failure / non-EVM / no wallet). Cached 60s. */
	gas: SummaryGas | null
	id: string
	name: string
	kind: string
	status: string
	asset: string
	chain: string
	decimals: number | null
	balanceMinor: string
	availableMinor: string
	holdsMinor: string
	/** Per-provider breakdown of `holdsMinor` (non-zero only; kinds are the holds registry's provider names). Sum equals `holdsMinor`. */
	holds: Array<{ kind: string; amountMinor: string; releaseCondition: string }>
	/** Human label for system-named accounts (`earn:<id>` -> "Savings · <vault>", escrow/claim/pool). `name` is unchanged. */
	displayName: string
	/** 'spendable' accounts make up `total`; 'held' accounts (escrow / claim-link / pool) are reported only in `held`. */
	bucket: 'spendable' | 'held'
	/** What `reporting` was computed from: the ledger balance, or (savings with an earn position) the current vault asset value. */
	valueBasis: 'ledger_balance' | 'current_value'
	/** ISO time the valued amount is current as of (current_value: the live vault read; ledger_balance: this request). */
	valueAsOf: string
	reporting: ({ valueMinor: string } & RateInfo) | null
}
export interface HeldItem {
	accountId: string
	kind: 'escrow' | 'claim_link' | 'pool'
	asset: string
	chain: string
	balanceMinor: string
	reporting: ({ valueMinor: string } & RateInfo) | null
	releaseCondition: string
}
export interface EarnPositionSummary {
	savingsAccountId: string
	asset: string
	chain: string
	valueMinor: string
	realizedYieldMinor: string
	unrealizedYieldMinor: string
	earnedThisMonthMinor: string | null
	apyPct: string | null
}
export interface BankSummary {
	accounts: SummaryAccount[]
	accountsTruncated: boolean
	/** Spendable accounts only (checking, savings, treasury, credit). Exact sum of those accounts' `reporting.valueMinor`. */
	total: {
		currency: 'USD'
		decimals: 2
		totalMinor: string
		excluded: Array<{ asset: string; chain: string; accountId: string; balanceMinor: string; reason: string }>
		assumedPegAssets: string[]
	}
	/** Money the owner has put into escrow / unclaimed claim links / payout pools: NOT spendable, may never return; never part of `total`. */
	held: {
		currency: 'USD'
		decimals: 2
		totalMinor: string
		items: HeldItem[]
		excluded: Array<{ asset: string; chain: string; accountId: string; balanceMinor: string; reason: string }>
	}
	earn: {
		positions: number
		earnedAllTimeMinor: string | null
		earnedThisMonthMinor: string | null
		blendedApyPct: string | null
		reason: string | null
		monthReason: string | null
		byPosition: EarnPositionSummary[]
	}
	freshness: {
		asOf: string
		stale: boolean
		staleReason: string | null
		ratesAsOf: string | null
		/** status/deltaMinor/basis = ledger-internal check (balance vs ledger entries). `onchain` = real on-chain reconcile of the account's wallet (integrity.ts). */
		reconcile: Array<{ accountId: string; status: 'in_sync' | 'drift' | 'unknown'; lastCheckedAt: string | null; deltaMinor: string | null; basis: 'ledger_entries' | 'none'; onchain: { status: 'in_sync' | 'settling' | 'drift' | 'unknown'; overdue?: boolean; checkedAt: string | null; reason: string | null; inFlightInMinor: string; inFlightOutMinor: string } }>
	}
	partial: boolean
	failedSources: string[]
}

export type InboxType =
	| 'approval'
	| 'invoice_due'
	| 'invoice_overdue_receivable'
	| 'claim_incoming'
	| 'claim_expiring'
	| 'credit_health'
	| 'card_refund'
	| 'transfer_stuck'
	| 'payroll_funding'
	| 'ops_alert'
export const INBOX_TYPES: readonly InboxType[] = ['approval', 'invoice_due', 'invoice_overdue_receivable', 'claim_incoming', 'claim_expiring', 'credit_health', 'card_refund', 'transfer_stuck', 'payroll_funding', 'ops_alert']

export interface InboxItem {
	id: string
	type: InboxType
	title: string
	subtitle: string
	amountMinor?: string
	asset?: string
	decimals?: number
	dueAt?: string
	severity: 'info' | 'warn' | 'critical'
	href: string
	createdAt: string
}
export interface BankInbox {
	items: InboxItem[]
	counts: Record<InboxType, number>
	partial: boolean
	failedSources: InboxType[]
	truncated: boolean
}

export interface BankOverviewServiceInterface {
	readonly summary: (owner: BankOwner) => Fx<BankSummary>
	/** `liveUsername`: `user.username` from THIS request's verified Telegram init data (null = none; undefined = no init data, e.g. agent). Gates username-bound claim links. */
	readonly inbox: (owner: BankOwner, liveUsername?: string | null, liveWallet?: string | null, liveWalletCtx?: { chainId: number; proof: 'eoa' | 'contract' } | null) => Fx<BankInbox>
}
export class BankOverviewService extends Context.Tag('BankOverviewService')<BankOverviewService, BankOverviewServiceInterface>() {}

// ------------------------------------------------------------------ helpers

const MAX_ACCOUNTS = 200
const MAX_INBOX = 100
const PER_SOURCE = 25
const STALE_RATE_MS = 15 * 60_000
const REPORT_DECIMALS = 2
/**
 * Asset minor -> USD cents, exact BigInt, rounded DOWN (floor). rate is the price-feed string truncated to 12 decimals (parseRate).
 * Deterministic: no floats anywhere. Summary `total` is the exact sum of these per-account floors.
 */
const convertMinor = (amountMinor: bigint, assetDecimals: number, rate: string, _reportDecimals: number): bigint => {
	const num = amountMinor * parseRate(rate) * 10n ** BigInt(REPORT_DECIMALS)
	const den = 10n ** BigInt(assetDecimals) * 10n ** 12n
	const q = num / den
	return num < 0n && q * den !== num ? q - 1n : q
}
const SPENDABLE_KINDS = new Set(['checking', 'savings', 'treasury', 'credit'])
const KNOWN_HOLD_PROVIDERS = new Set(['pending-transfer', 'card', 'card_shortfall', 'escrow', 'agent-pay', 'stream', 'collateral', 'receivable_collection'])
const SEV_RANK = { critical: 2, warn: 1, info: 0 } as const

const rowsOf = async <T>(db: DbClient, q: SQL): Promise<T[]> => {
	const r = (await db.execute(q)) as unknown
	return (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as T[]
}
const iso = (d: Date | string | null | undefined): string => (d ? new Date(d).toISOString() : new Date(0).toISOString())
const inList = (xs: string[]): SQL => sql.join(xs.map((x) => sql`${x}`), sql`, `)
const scopeSql = (typeCol: string, idCol: string, scopes: BankOwner[]): SQL =>
	sql`(${sql.join(scopes.map((s) => sql`(${sql.raw(typeCol)} = ${s.ownerType} and ${sql.raw(idCol)} = ${s.ownerId})`), sql` or `)})`
const dec = (asset: string, chain: string): number | undefined => findAsset(asset, chain)?.decimals
const money = (minor: string, asset: string, chain: string): string => {
	const d = dec(asset, chain)
	return d === undefined ? `${minor} ${asset}` : `${fromMinor(BigInt(minor), d)} ${asset}`
}
const pctFromBps = (bps: bigint): string => {
	const abs = bps < 0n ? -bps : bps
	return `${bps < 0n ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`
}

/** Resolve USD rates for symbols (live price service; USD stablecoins fall back to a FLAGGED 1:1 peg; others stay null). */
const resolveSymbols = (symbols: string[], now: Date, into: Map<string, RateInfo | null>): Effect.Effect<void> =>
	Effect.forEach(
		symbols.filter((s) => !into.has(s)),
		(s) =>
			Effect.either(resolveRate(s, 'USD')).pipe(
				Effect.map((r) => {
					if (r._tag === 'Right') into.set(s, { rate: r.right.rate, rateSource: r.right.source, rateAsOf: r.right.at.toISOString(), assumedPeg: false })
					else if (BANK_ASSETS.find((a) => a.symbol === s)?.currency === 'USD') into.set(s, { rate: '1', rateSource: 'assumed_peg', rateAsOf: now.toISOString(), assumedPeg: true })
					else into.set(s, null)
				}),
			),
		{ concurrency: 4, discard: true },
	)

// ------------------------------------------------------------------ summary

const earnSection = (owner: BankOwner, now: Date, rates: Map<string, RateInfo | null>): Fx<BankSummary['earn']> =>
	Effect.gen(function* () {
		const earn = yield* BankEarnService
		const { positions } = yield* earn.positions(owner)
		const empty = { positions: 0, earnedAllTimeMinor: '0', earnedThisMonthMinor: '0', blendedApyPct: null, reason: null, monthReason: null, byPosition: [] }
		if (positions.length === 0) return { ...empty, reason: 'no earn positions' }
		yield* resolveSymbols([...new Set(positions.map((p) => p.asset.toUpperCase()))], now, rates)

		const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
		const ids = positions.map((p) => p.savingsAccountId)
		const facts = yield* bankDb(async (db) => {
			const created = await rowsOf<{ id: string; created_at: Date }>(db, sql`select savings_account_id as id, created_at from bank_earn_positions where owner_type = ${owner.ownerType} and owner_id = ${owner.ownerId} and savings_account_id in (${inList(ids)})`)
			const base = await rowsOf<{ id: string; v: string; p: string }>(db, sql`select distinct on (savings_account_id) savings_account_id as id, value_minor::text as v, principal_minor::text as p from bank_earn_snapshots where savings_account_id in (${inList(ids)}) and taken_at < ${monthStart.toISOString()}::timestamp order by savings_account_id, taken_at desc`)
			const realized = await rowsOf<{ id: string; s: string }>(db, sql`select savings_account_id as id, coalesce(sum((metadata->>'realizedYieldMinor')::numeric), 0)::text as s from bank_earn_ops where owner_type = ${owner.ownerType} and owner_id = ${owner.ownerId} and kind = 'withdraw' and status = 'confirmed' and updated_at >= ${monthStart.toISOString()}::timestamp and savings_account_id in (${inList(ids)}) group by savings_account_id`)
			return { created: new Map(created.map((r) => [r.id, new Date(r.created_at)])), base: new Map(base.map((r) => [r.id, BigInt(r.v) - BigInt(r.p)])), realized: new Map(realized.map((r) => [r.id, BigInt(r.s)])) }
		})

		const by: EarnPositionSummary[] = []
		let allTime = 0n
		let month = 0n
		let allOk = true
		let monthOk = true
		const missing = new Set<string>()
		const monthMissing = new Set<string>()
		let wSum = 0n
		let wApy = 0n
		for (const p of positions) {
			const d = dec(p.asset, p.chain)
			const rate = rates.get(p.asset.toUpperCase())
			const unreal = BigInt(p.yieldMinor)
			const real = BigInt(p.realizedYieldMinor)
			// Month earned = change in unrealised yield since the last snapshot before month start + yield realised on withdraw this month.
			const baseUnreal = facts.base.get(p.savingsAccountId) ?? ((facts.created.get(p.savingsAccountId) ?? new Date(0)) >= monthStart ? 0n : null)
			const monthAsset = baseUnreal === null ? null : unreal - baseUnreal + (facts.realized.get(p.savingsAccountId) ?? 0n)
			const apyBps = p.apy === null || !Number.isFinite(p.apy) ? null : BigInt(Math.round(p.apy * 100))
			by.push({ savingsAccountId: p.savingsAccountId, asset: p.asset, chain: p.chain, valueMinor: p.valueMinor, realizedYieldMinor: p.realizedYieldMinor, unrealizedYieldMinor: p.yieldMinor, earnedThisMonthMinor: monthAsset === null ? null : monthAsset.toString(), apyPct: apyBps === null ? null : pctFromBps(apyBps) })
			if (!rate || d === undefined) {
				allOk = false
				missing.add(p.asset)
				continue
			}
			allTime += convertMinor(unreal + real, d, rate.rate, REPORT_DECIMALS)
			if (monthAsset === null) {
				monthOk = false
				monthMissing.add(p.asset)
			} else month += convertMinor(monthAsset, d, rate.rate, REPORT_DECIMALS)
			if (apyBps !== null) {
				const v = convertMinor(BigInt(p.valueMinor), d, rate.rate, REPORT_DECIMALS)
				if (v > 0n) {
					wSum += v
					wApy += v * apyBps
				}
			}
		}
		const byMonthNull = by.some((b) => b.earnedThisMonthMinor === null)
		return {
			positions: positions.length,
			earnedAllTimeMinor: allOk ? allTime.toString() : null,
			earnedThisMonthMinor: allOk && monthOk ? month.toString() : null,
			blendedApyPct: wSum > 0n ? pctFromBps(wApy / wSum) : null,
			reason: allOk ? (wSum > 0n ? null : 'no APY available for current positions') : `no USD rate for ${[...missing].join(', ')}`,
			monthReason: !allOk ? `no USD rate for ${[...missing].join(', ')}` : byMonthNull || !monthOk ? `no snapshot before ${monthStart.toISOString().slice(0, 10)} for a position opened earlier (${[...monthMissing].join(', ') || 'unknown'}); month yield not derivable` : null,
			byPosition: by,
		}
	})

/**
 * Holds for many accounts: ONE grouped candidate query finds the accounts that have ANY row in a hold-producing table, then the
 * canonical provider sum (holds.ts totalHolds, the same formula every debit path uses) runs only for those. If a provider is
 * registered that this pre-filter does not know, every account is evaluated (never a false zero).
 */
const holdsFor = async (db: DbClient, ids: string[]): Promise<Map<string, Array<{ kind: string; amountMinor: bigint }>>> => {
	const out = new Map<string, Array<{ kind: string; amountMinor: bigint }>>(ids.map((i) => [i, []]))
	if (ids.length === 0) return out
	let cand = ids
	if (holdProviderNames().every((n) => KNOWN_HOLD_PROVIDERS.has(n))) {
		const l = inList(ids)
		const r = await rowsOf<{ id: string }>(
			db,
			sql`select account_id as id from bank_card_holds where account_id in (${l}) and status = 'active'
				union select account_id from bank_card_shortfalls where account_id in (${l}) and status = 'open'
				union select payer_account_id from bank_escrows where payer_account_id in (${l}) and status = 'funding'
				union select account_id from bank_agent_spend where account_id in (${l}) and status = 'reserved'
				union select payer_account_id from bank_streams where payer_account_id in (${l}) and pending_minor is not null and ended_at is null
				union select from_account from bank_transfers where from_account in (${l}) and status = 'pending'
				union select account_id from bank_credit_lines where account_id in (${l}) and kind = 'receivable' and status = 'active'
				union select a.id from bank_accounts a join bank_accounts b on b.chain = a.chain and lower(b.address) = lower(a.address)
					join bank_credit_lines cl on cl.account_id = b.id and cl.kind = 'collateralized' and cl.status = 'active' where a.id in (${l})`,
		)
		cand = r.map((x) => x.id)
	}
	for (const id of cand) out.set(id, await holdBreakdown(id, db as unknown as BankTx))
	return out
}

const HOLD_RELEASE: Record<string, string> = {
	'pending-transfer': 'Released when the pending transfer settles or fails.',
	card: 'Released when the card authorization is captured or expires.',
	card_shortfall: 'Released once the card shortfall is repaid.',
	escrow: 'Released when the escrow is funded or cancelled.',
	'agent-pay': 'Released when the agent payment settles or is cancelled.',
	stream: 'Released when the next stream settlement runs or the stream ends.',
	collateral: 'Released when the linked credit line is repaid or closed.',
	receivable_collection: 'Released when the receivable is collected or the credit line closes.',
}
const holdRelease = (kind: string): string => HOLD_RELEASE[kind] ?? 'Released when the underlying operation completes.'

const vaultNames = new Map<string, { name: string; at: number }>()
const vaultName = async (chain: string, asset: string, vault: string): Promise<string | null> => {
	const key = `${chain}:${vault.toLowerCase()}`
	const hit = vaultNames.get(key)
	if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.name
	const a = findAsset(asset, chain)
	if (!a || a.chainId === null) return null
	try {
		const v = await Promise.race([fetchVault(a.chainId, chain, vault), new Promise<null>((r) => setTimeout(() => r(null), 1500))])
		if (!v?.name) return null
		vaultNames.set(key, { name: v.name, at: Date.now() })
		return v.name
	} catch {
		return null
	}
}
const displayNameFor = (a: { kind: string; label: string | null; asset: string }, vault: string | null): string => {
	const l = a.label ?? ''
	if (l.startsWith('earn:') || a.kind === 'savings') return vault ? `Savings · ${vault}` : 'Savings'
	if (l.startsWith('escrow:') || a.kind === 'escrow') return l.startsWith('remit:') ? 'Claim link' : 'Escrow'
	if (l.startsWith('remit:')) return 'Claim link'
	if (a.kind === 'pool') return 'Payout pool'
	return a.label ?? `${a.asset} ${a.kind}`
}

const heldInfo = (a: { kind: string; label: string | null; metadata?: unknown }): { kind: HeldItem['kind']; releaseCondition: string } => {
	const md = (a.metadata ?? {}) as { remittanceId?: unknown }
	if (a.kind === 'pool') return { kind: 'pool', releaseCondition: 'Payout-pool liquidity: withdrawable only by the pool operator under the pool terms; not available for spending.' }
	if (typeof md.remittanceId === 'string' || (a.label ?? '').startsWith('remit:')) return { kind: 'claim_link', releaseCondition: 'Goes to the recipient if they claim the link; refunds to you only if the link expires unclaimed or you cancel it.' }
	return { kind: 'escrow', releaseCondition: 'Released to the payee when milestones are approved or an arbiter decides; refunded to you only on cancellation, expiry or an arbiter ruling. May not return.' }
}

const summary = (owner: BankOwner): Fx<BankSummary> =>
	Effect.gen(function* () {
		yield* Effect.try({ try: () => ownerRateLimit('summary', owner, 60), catch: (e) => e as BankError })
		const now = new Date()
		const ledger = yield* BankLedgerService
		const all = yield* ledger.getAccounts(owner) // owner-scoped by the ledger service
		const accts = all.slice(0, MAX_ACCOUNTS)
		const ids = accts.map((a) => a.id)

		const facts = yield* bankDb(async (db) => {
			const holds = await holdsFor(db, ids)
			const sums = new Map<string, { sum: bigint; last: Date | null }>()
			if (ids.length) {
				const r = await rowsOf<{ id: string; s: string; last: Date | null }>(db, sql`select account_id as id, coalesce(sum(case when direction = 'credit' then amount_minor else -amount_minor end), 0)::text as s, max(created_at) as last from bank_ledger_entries where account_id in (${inList(ids)}) group by account_id`)
				for (const x of r) sums.set(x.id, { sum: BigInt(x.s), last: x.last })
			}
			const flight = new Map<string, { in: bigint; out: bigint }>()
			const vaults = new Map<string, string>()
			if (ids.length) {
				const l = inList(ids)
				const fo = await rowsOf<{ id: string; s: string }>(db, sql`select from_account as id, coalesce(sum(amount_minor), 0)::text as s from bank_transfers where from_account in (${l}) and status in ('pending','submitted') group by from_account`)
				for (const x of fo) flight.set(x.id, { in: flight.get(x.id)?.in ?? 0n, out: BigInt(x.s) })
				const fi = await rowsOf<{ id: string; s: string }>(db, sql`select to_account as id, coalesce(sum(amount_minor), 0)::text as s from bank_transfers where to_account in (${l}) and status in ('pending','submitted') group by to_account`)
				for (const x of fi) flight.set(x.id, { in: BigInt(x.s), out: flight.get(x.id)?.out ?? 0n })
				const vr = await rowsOf<{ id: string; vault: string }>(db, sql`select savings_account_id as id, vault from bank_earn_positions where savings_account_id in (${l})`)
				for (const x of vr) vaults.set(x.id, x.vault)
			}
			return { holds, sums, flight, vaults }
		})
		const vaultLabels = new Map<string, string>()
		yield* Effect.promise(() =>
			Promise.all(
				accts.filter((a) => facts.vaults.has(a.id)).map(async (a) => {
					const n = await vaultName(a.chain, a.asset, facts.vaults.get(a.id) as string)
					if (n) vaultLabels.set(a.id, n)
				}),
			),
		)

		const rates = new Map<string, RateInfo | null>()
		yield* resolveSymbols([...new Set(accts.map((a) => a.asset.toUpperCase()))], now, rates)

		const failedSources: string[] = []
		const earnR = yield* Effect.either(earnSection(owner, now, rates))
		let earn: BankSummary['earn']
		if (earnR._tag === 'Right') earn = earnR.right
		else {
			failedSources.push('earn')
			// Machine reason code only: the underlying error text is never put in a success payload.
			earn = { positions: 0, earnedAllTimeMinor: null, earnedThisMonthMinor: null, blendedApyPct: null, reason: 'earn_unavailable', monthReason: 'earn_unavailable', byPosition: [] }
		}
		const posValue = new Map(earn.byPosition.map((p) => [p.savingsAccountId, p.valueMinor]))

		const excluded: BankSummary['total']['excluded'] = []
		const heldExcluded: BankSummary['held']['excluded'] = []
		const heldItems: HeldItem[] = []
		const pegged = new Set<string>()
		let total = 0n
		let heldTotal = 0n
		const outAccts: SummaryAccount[] = accts.map((a) => {
			const spendable = SPENDABLE_KINDS.has(a.kind)
			const useValue = a.kind === 'savings' && posValue.has(a.id)
			const valued = BigInt(useValue ? (posValue.get(a.id) as string) : a.balanceMinor)
			const bal = BigInt(a.balanceMinor)
			const holdList = facts.holds.get(a.id) ?? []
			const holds = holdList.reduce((x, h) => x + h.amountMinor, 0n)
			const d = dec(a.asset, a.chain)
			const rate = rates.get(a.asset.toUpperCase()) ?? null
			let reporting: SummaryAccount['reporting'] = null
			if (rate && d !== undefined) {
				const v = convertMinor(valued, d, rate.rate, REPORT_DECIMALS)
				reporting = { valueMinor: v.toString(), ...rate }
				if (spendable) total += v
				else heldTotal += v
				if (rate.assumedPeg && (spendable || valued !== 0n)) pegged.add(a.asset)
			} else if (valued !== 0n) (spendable ? excluded : heldExcluded).push({ asset: a.asset, chain: a.chain, accountId: a.id, balanceMinor: valued.toString(), reason: d === undefined ? 'unsupported_asset' : 'no_rate' })
			if (!spendable) {
				const h = heldInfo(a as { kind: string; label: string | null; metadata?: unknown })
				if (valued !== 0n || bal !== 0n) heldItems.push({ accountId: a.id, kind: h.kind, asset: a.asset, chain: a.chain, balanceMinor: a.balanceMinor, reporting, releaseCondition: h.releaseCondition })
			}
			return { gas: null, id: a.id, name: a.label ?? `${a.asset} ${a.kind}`, kind: a.kind, status: a.status, asset: a.asset, chain: a.chain, decimals: d ?? null, balanceMinor: a.balanceMinor, availableMinor: (bal - holds).toString(), holdsMinor: holds.toString(), holds: holdList.map((h) => ({ kind: h.kind, amountMinor: h.amountMinor.toString(), releaseCondition: holdRelease(h.kind) })), displayName: displayNameFor(a as { kind: string; label: string | null; asset: string }, vaultLabels.get(a.id) ?? null), bucket: spendable ? 'spendable' : 'held', valueBasis: useValue ? 'current_value' : 'ledger_balance', valueAsOf: now.toISOString(), reporting }
		})

		// Gas hint per wallet-backed account: cached 60s per wallet, 5s RPC timeout, never fatal (null on failure).
		const gasList = yield* Effect.promise(() => Promise.all(accts.map((a) => summaryGasFor(a.chain, a.address ?? null))))
		outAccts.forEach((o, ix) => { o.gas = gasList[ix] ?? null })

		const rateTimes = [...rates.values()].filter((r): r is RateInfo => !!r && !r.assumedPeg).map((r) => new Date(r.rateAsOf).getTime())
		const ratesAsOf = rateTimes.length ? new Date(Math.min(...rateTimes)).toISOString() : null
		const needLive = outAccts.some((a) => a.reporting?.assumedPeg || (!a.reporting && BigInt(a.balanceMinor) !== 0n))
		let staleReason: string | null = null
		if (ratesAsOf && now.getTime() - new Date(ratesAsOf).getTime() > STALE_RATE_MS) staleReason = 'rates older than 15 minutes'
		else if (needLive) staleReason = 'live price feed unavailable for some assets'

		// Real on-chain status per account (integrity.ts). Never fatal: a failure leaves every account `unknown` and is flagged.
		const syncR = yield* Effect.either(Effect.tryPromise({ try: () => syncStatusForAccounts(ids), catch: (e) => bankErr('UPSTREAM', String(e)) }))
		if (syncR._tag === 'Left') failedSources.push('onchain_status')
		const sync = syncR._tag === 'Right' ? syncR.right : {}

		return {
			accounts: outAccts,
			accountsTruncated: all.length > accts.length,
			total: { currency: 'USD', decimals: 2, totalMinor: total.toString(), excluded, assumedPegAssets: [...pegged] },
			held: { currency: 'USD', decimals: 2, totalMinor: heldTotal.toString(), items: heldItems, excluded: heldExcluded },
			earn,
			freshness: {
				asOf: now.toISOString(),
				stale: staleReason !== null,
				staleReason,
				ratesAsOf,
				reconcile: accts.map((a) => {
					const s = facts.sums.get(a.id)
					const delta = BigInt(a.balanceMinor) - (s?.sum ?? 0n)
					const oc = sync[a.id]
					return {
						accountId: a.id,
						status: delta === 0n ? ('in_sync' as const) : ('drift' as const),
						lastCheckedAt: now.toISOString(),
						deltaMinor: delta.toString(),
						basis: 'ledger_entries' as const,
						onchain: { status: oc?.status ?? ('unknown' as const), ...(oc?.overdue ? { overdue: true } : {}), checkedAt: oc?.checkedAt ?? null, reason: oc ? oc.reason : 'on-chain status unavailable', inFlightInMinor: (facts.flight.get(a.id)?.in ?? 0n).toString(), inFlightOutMinor: (facts.flight.get(a.id)?.out ?? 0n).toString() },
					}
				}),
			},
			partial: failedSources.length > 0,
			failedSources,
		}
	})

// ------------------------------------------------------------------ inbox

interface Ctx {
	owner: BankOwner
	scopes: BankOwner[]
	actorUserId: number | null
	via: 'user' | 'agent'
	/** normalised live init-data username, or null */
	liveUsername: string | null
	/** SESSION wallet of a wallet sign-in (lowercase), else null. Gates wallet-bound claim links. */
	liveWallet?: string | null
	/** wallet session chain + proof kind: contract proofs only see links bound to their chain */
	liveWalletCtx?: { chainId: number; proof: 'eoa' | 'contract' } | null
	memberships: Array<{ orgId: string; role: OrgRole; orgName: string }>
}
const FINANCE_ROLES = new Set<string>(['owner', 'admin', 'approver', 'accountant'])
const ACTION_LABEL: Record<string, string> = { transfer: 'transfer', payroll_run: 'payroll run', new_payee: 'new payee' }

type Src = (ctx: Ctx) => Effect.Effect<InboxItem[], BankError, Deps>

const approvals: Src = (ctx) =>
	bankDb(async (db) => {
		if (ctx.actorUserId === null || ctx.memberships.length === 0) return []
		const orgIds = ctx.memberships.map((m) => m.orgId)
		const reqs = await rowsOf<{ id: string; org_id: string; action: string; payload: Record<string, unknown>; requested_by: number; status: string; required_approvals: number; approver_roles: OrgRole[]; expires_at: Date; created_at: Date }>(
			db,
			sql`select id, org_id, action, payload, requested_by, status, required_approvals, approver_roles, expires_at, created_at from bank_approval_requests where org_id in (${inList(orgIds)}) and status = 'pending' and expires_at > now() order by created_at desc limit 100`,
		)
		if (reqs.length === 0) return []
		const decisions = await rowsOf<{ request_id: string; user_id: number; role: OrgRole; decision: 'approve' | 'reject' }>(db, sql`select request_id, user_id, role, decision from bank_approval_decisions where request_id in (${inList(reqs.map((r) => r.id))})`)
		const now = new Date()
		const mine = reqs.filter((r) => {
			const m = ctx.memberships.find((x) => x.orgId === r.org_id)
			if (!m) return false
			return (
				validateDecision({
					status: r.status,
					expiresAt: new Date(r.expires_at),
					requestedBy: r.requested_by,
					approverRoles: r.approver_roles,
					decider: { userId: ctx.actorUserId!, role: m.role, via: ctx.via },
					existing: decisions.filter((d) => d.request_id === r.id).map((d) => ({ userId: d.user_id, role: d.role, decision: d.decision })),
					now,
				}) === null
			)
		}).slice(0, PER_SOURCE)
		// Asset lookup for amount-carrying payloads, scoped to the request's own org.
		const acctIds = [...new Set(mine.map((r) => (typeof r.payload.from === 'string' ? r.payload.from : null)).filter((x): x is string => !!x))]
		const runIds = [...new Set(mine.map((r) => (typeof r.payload.runId === 'string' ? r.payload.runId : null)).filter((x): x is string => !!x))]
		const accts = acctIds.length ? await rowsOf<{ id: string; owner_id: string; asset: string; chain: string }>(db, sql`select id, owner_id, asset, chain from bank_accounts where owner_type = 'org' and id in (${inList(acctIds)})`) : []
		const runs = runIds.length ? await rowsOf<{ id: string; owner_id: string; asset: string; chain: string }>(db, sql`select id, owner_id, asset, chain from bank_payroll_runs where owner_type = 'org' and id in (${inList(runIds)})`) : []
		return mine.map((r): InboxItem => {
			const p = r.payload
			const amt = typeof p.amountMinor === 'string' ? p.amountMinor : typeof p.totalMinor === 'string' ? p.totalMinor : null
			const ref = accts.find((a) => a.id === p.from && a.owner_id === r.org_id) ?? runs.find((x) => x.id === p.runId && x.owner_id === r.org_id)
			const asset = typeof p.asset === 'string' ? p.asset : ref?.asset
			const chain = typeof p.chain === 'string' ? p.chain : ref?.chain
			const d = asset && chain ? dec(asset, chain) : undefined
			const org = ctx.memberships.find((m) => m.orgId === r.org_id)?.orgName ?? 'Organisation'
			const expires = new Date(r.expires_at)
			return {
				id: `approval:${r.id}`,
				type: 'approval',
				title: `Approve ${ACTION_LABEL[r.action] ?? r.action}`,
				subtitle: `${org}${amt && asset && chain ? ` · ${money(amt, asset, chain)}` : ''}`,
				...(amt && /^\d+$/.test(amt) ? { amountMinor: amt } : {}),
				...(asset ? { asset } : {}),
				...(d !== undefined ? { decimals: d } : {}),
				dueAt: expires.toISOString(),
				severity: expires.getTime() - now.getTime() < 12 * 3_600_000 ? 'critical' : 'warn',
				href: '/bank/business',
				createdAt: iso(r.created_at),
			}
		})
	})

const invoicesOwed: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; slug: string; amount: string; due: string; asset: string; chain: string; status: string; memo: string | null; due_at: Date | null; created_at: Date }>(
			db,
			sql`select id, slug, amount_minor::text as amount, (amount_minor - paid_minor)::text as due, asset, chain, status, memo, due_at, created_at from bank_invoices i where ${scopeSql('i.payer_owner_type', 'i.payer_owner_id', ctx.scopes)} and status in ('open','overdue','partially_paid') order by due_at asc nulls last limit ${PER_SOURCE}`,
		)
		const now = Date.now()
		return rows.filter((r) => BigInt(r.due) > 0n).map((r): InboxItem => {
			const dueMs = r.due_at ? new Date(r.due_at).getTime() : null
			const overdue = r.status === 'overdue' || (dueMs !== null && dueMs < now)
			return {
				id: `invoice_due:${r.id}`, type: 'invoice_due', title: overdue ? 'Invoice overdue' : 'Invoice to pay',
				subtitle: `${r.memo ?? r.slug} · ${money(r.due, r.asset, r.chain)} due`,
				amountMinor: r.due, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
				...(r.due_at ? { dueAt: iso(r.due_at) } : {}),
				severity: overdue ? 'critical' : dueMs !== null && dueMs - now < 3 * 86_400_000 ? 'warn' : 'info',
				href: '/bank/payments', createdAt: iso(r.created_at),
			}
		})
	})

const receivablesOverdue: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; slug: string; due: string; asset: string; chain: string; memo: string | null; due_at: Date | null; created_at: Date }>(
			db,
			sql`select id, slug, (amount_minor - paid_minor)::text as due, asset, chain, memo, due_at, created_at from bank_invoices i where ${scopeSql('i.payee_owner_type', 'i.payee_owner_id', ctx.scopes)} and (status = 'overdue' or (status in ('open','partially_paid') and due_at < now())) order by due_at asc nulls last limit ${PER_SOURCE}`,
		)
		const now = Date.now()
		return rows.filter((r) => BigInt(r.due) > 0n).map((r): InboxItem => ({
			id: `invoice_overdue_receivable:${r.id}`, type: 'invoice_overdue_receivable', title: 'Invoice unpaid and overdue',
			subtitle: `${r.memo ?? r.slug} · ${money(r.due, r.asset, r.chain)} owed to you`,
			amountMinor: r.due, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
			...(r.due_at ? { dueAt: iso(r.due_at) } : {}),
			severity: r.due_at && now - new Date(r.due_at).getTime() > 14 * 86_400_000 ? 'critical' : 'warn',
			href: '/bank/payments', createdAt: iso(r.created_at),
		}))
	})

const claimsIncoming: Src = (ctx) =>
	bankDb(async (db) => {
		if (ctx.owner.ownerType !== 'user' || !/^\d+$/.test(ctx.owner.ownerId)) return []
		const [u] = await rowsOf<{ telegram_id: string | null }>(db, sql`select telegram_id::text as telegram_id from users where id = ${Number(ctx.owner.ownerId)}`)
		const lw = ctx.liveWallet ?? null
		const lwContractChain = ctx.liveWalletCtx?.proof === 'contract' ? ctx.liveWalletCtx.chainId : null // contract proofs only see links bound to their chain (default Base 8453)
		const lwIsContract = ctx.liveWalletCtx?.proof === 'contract' || (lw != null && !ctx.liveWalletCtx)
		if (!u || (!u.telegram_id && !lw)) return []
		// Only links bound to THIS immutable telegram id (metadata.claimFor.telegramId; for @username links it is captured at creation).
		// A link bound only to a username is listed only when the caller's LIVE init-data username matches (never the cached column). Open bearer links are never listed.
		const rows = await rowsOf<{ id: string; amount: string; asset: string; chain: string; memo: string | null; exp: Date | null; created_at: Date }>(
			db,
			sql`select id, amount_minor::text as amount, send_asset as asset, send_chain as chain, memo, claim_expires_at as exp, created_at from bank_remittances
				where status = 'awaiting_claim' and claim_expires_at > now() and not (sender_type = ${ctx.owner.ownerType} and sender_id = ${ctx.owner.ownerId})
				and ((${lw}::text is not null and metadata->'claimFor'->>'wallet' = ${lw}::text and (not ${lwIsContract}::boolean or coalesce((metadata->'claimFor'->>'chainId')::int, 8453) = ${lwContractChain}::int))
					or (${lw}::text is null and ${u.telegram_id}::text is not null and metadata->'claimFor'->>'telegramId' = ${u.telegram_id}::text)
					or (${lw}::text is null and ${u.telegram_id}::text is not null and metadata->'claimFor'->>'telegramId' is null and ${ctx.liveUsername}::text is not null and metadata->'claimFor'->>'username' = ${ctx.liveUsername}::text))
				order by claim_expires_at asc limit ${PER_SOURCE}`,
		)
		const now = Date.now()
		return rows.map((r): InboxItem => ({
			id: `claim_incoming:${r.id}`, type: 'claim_incoming', title: 'Money waiting for you',
			subtitle: `${money(r.amount, r.asset, r.chain)}${r.memo ? ` · ${r.memo}` : ''}`,
			amountMinor: r.amount, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
			...(r.exp ? { dueAt: iso(r.exp) } : {}),
			severity: r.exp && new Date(r.exp).getTime() - now < 24 * 3_600_000 ? 'warn' : 'info',
			href: '/bank/claim', createdAt: iso(r.created_at),
		}))
	})

const claimsExpiring: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; amount: string; asset: string; chain: string; ref: string | null; exp: Date; created_at: Date }>(
			db,
			sql`select id, amount_minor::text as amount, send_asset as asset, send_chain as chain, recipient_ref as ref, claim_expires_at as exp, created_at from bank_remittances r
				where ${scopeSql('r.sender_type', 'r.sender_id', [ctx.owner])} and status = 'awaiting_claim' and claim_expires_at > now() and claim_expires_at < now() + interval '48 hours'
				order by claim_expires_at asc limit ${PER_SOURCE}`,
		)
		const now = Date.now()
		return rows.map((r): InboxItem => ({
			id: `claim_expiring:${r.id}`, type: 'claim_expiring', title: 'Claim link expiring unclaimed',
			subtitle: `${money(r.amount, r.asset, r.chain)}${r.ref ? ` · for ${r.ref}` : ''} · refunds to you on expiry`,
			amountMinor: r.amount, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
			dueAt: iso(r.exp), severity: new Date(r.exp).getTime() - now < 6 * 3_600_000 ? 'warn' : 'info',
			href: '/bank/activity', createdAt: iso(r.created_at),
		}))
	})

const creditHealth: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; kind: string; level: string; asset: string; chain: string; owed: string; created_at: Date; updated_at: Date }>(
			db,
			sql`select id, kind, last_level as level, loan_asset as asset, chain, (principal_minor + accrued_interest_minor)::text as owed, created_at, updated_at from bank_credit_lines l
				where ${scopeSql('l.owner_type', 'l.owner_id', ctx.scopes)} and status = 'active' and last_level in ('warn','critical') order by updated_at desc limit ${PER_SOURCE}`,
		)
		// Amount to cure needs a live oracle price + Morpho position (chain RPC); not derivable here, so amountMinor is omitted and the outstanding debt is shown in the subtitle.
		return rows.map((r): InboxItem => ({
			id: `credit_health:${r.id}`, type: 'credit_health', title: r.level === 'critical' ? 'Credit line at risk of liquidation' : 'Credit line health low',
			subtitle: `${r.kind} · ${money(r.owed, r.asset, r.chain)} outstanding`,
			severity: r.level === 'critical' ? 'critical' : 'warn', href: '/bank/credit', createdAt: iso(r.updated_at),
		}))
	})

const cardRefunds: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; amount: string; merchant: string | null; asset: string; chain: string; created_at: Date }>(
			db,
			sql`select t.id, t.amount_minor::text as amount, t.merchant_name as merchant, a.asset, a.chain, t.created_at
				from bank_card_transactions t join bank_cards c on c.id = t.card_id join bank_accounts a on a.id = c.account_id
				where ${scopeSql('c.owner_type', 'c.owner_id', ctx.scopes)} and t.type = 'refund' and t.settlement_status = 'pending'
				order by t.created_at desc limit ${PER_SOURCE}`,
		)
		return rows.map((r): InboxItem => ({
			id: `card_refund:${r.id}`, type: 'card_refund', title: 'Card refund pending',
			subtitle: `${r.merchant ?? 'Merchant'} · ${money(r.amount, r.asset, r.chain)}`,
			amountMinor: r.amount, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
			severity: 'info', href: '/bank/cards', createdAt: iso(r.created_at),
		}))
	})

const failedTransfers: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; type: string; amount: string; asset: string; chain: string; reason: string | null; created_at: Date }>(
			db,
			sql`select id, type, amount_minor::text as amount, asset, chain, failure_reason as reason, created_at from bank_transfers t
				where ${scopeSql('t.owner_type', 't.owner_id', ctx.scopes)} and status = 'failed' and created_at > now() - interval '7 days'
				order by created_at desc limit ${PER_SOURCE}`,
		)
		return rows.map((r): InboxItem => ({
			id: `transfer_stuck:${r.id}`, type: 'transfer_stuck', title: 'Transfer failed',
			subtitle: `${r.type} · ${money(r.amount, r.asset, r.chain)}${r.reason ? ` · ${classifyFailure(r.reason).message}` : ''}`,
			amountMinor: r.amount, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
			severity: 'warn', href: '/bank/activity', createdAt: iso(r.created_at),
		}))
	})

const payrollFunding: Src = (ctx) =>
	bankDb(async (db) => {
		const rows = await rowsOf<{ id: string; label: string | null; status: string; total: string; asset: string; chain: string; bal: string | null; created_at: Date }>(
			db,
			sql`select r.id, r.label, r.status, r.total_minor::text as total, r.asset, r.chain, a.balance_minor::text as bal, r.created_at
				from bank_payroll_runs r left join bank_accounts a on a.id = r.funding_account_id
				where ${scopeSql('r.owner_type', 'r.owner_id', ctx.scopes)} and r.status in ('draft','approved') order by r.created_at desc limit ${PER_SOURCE}`,
		)
		return rows.map((r): InboxItem => {
			const short = r.bal === null ? 0n : BigInt(r.total) - BigInt(r.bal)
			const under = r.bal === null || short > 0n
			return {
				id: `payroll_funding:${r.id}`, type: 'payroll_funding',
				title: r.status === 'draft' ? 'Payroll run needs approval' : under ? 'Payroll run needs funding' : 'Payroll run ready to run',
				subtitle: `${r.label ?? r.id} · ${money(r.total, r.asset, r.chain)}${under && r.bal !== null ? ` · short ${money(short.toString(), r.asset, r.chain)}` : ''}`,
				amountMinor: under && r.bal !== null ? short.toString() : r.total, asset: r.asset, ...(dec(r.asset, r.chain) !== undefined ? { decimals: dec(r.asset, r.chain)! } : {}),
				severity: under ? 'warn' : 'info', href: '/bank/payroll', createdAt: iso(r.created_at),
			}
		})
	})

const opsAlertItems: Src = (ctx) =>
	listOpsAlerts(ctx.owner).pipe(
		Effect.map((alerts) =>
			alerts.slice(0, PER_SOURCE).map((a): InboxItem => ({
				id: `ops_alert:${a.kind}:${a.id}`, type: 'ops_alert', title: 'Needs review: stuck operation',
				subtitle: `${a.kind.replace('_', ' ')} · ${a.reason} · ${a.ageMinutes} min`,
				...(/^\d+$/.test(a.amountMinor) ? { amountMinor: a.amountMinor } : {}),
				severity: a.ageMinutes > 24 * 60 ? 'critical' : 'warn', href: '/bank/activity', createdAt: a.createdAt,
			})),
		),
	)

const SOURCES: Array<[InboxType, Src]> = [
	['approval', approvals],
	['invoice_due', invoicesOwed],
	['invoice_overdue_receivable', receivablesOverdue],
	['claim_incoming', claimsIncoming],
	['claim_expiring', claimsExpiring],
	['credit_health', creditHealth],
	['card_refund', cardRefunds],
	['transfer_stuck', failedTransfers],
	['payroll_funding', payrollFunding],
	['ops_alert', opsAlertItems],
]

const buildCtx = (owner: BankOwner, liveUsername: string | null, liveWallet: string | null = null, liveWalletCtx: { chainId: number; proof: 'eoa' | 'contract' } | null = null): Effect.Effect<Ctx, never, Deps> =>
	Effect.gen(function* () {
		const base: Ctx = { owner, scopes: [owner], actorUserId: null, via: 'user', liveUsername, liveWallet, liveWalletCtx, memberships: [] }
		const actor = yield* Effect.either(resolveActor(owner))
		if (actor._tag === 'Left') return base // e.g. unbound agent or partner owner: personal items only
		const rows = yield* Effect.either(
			bankDb((db) => rowsOf<{ org_id: string; role: OrgRole; name: string }>(db, sql`select m.org_id, m.role, o.name from bank_org_members m join bank_orgs o on o.id = m.org_id where m.user_id = ${actor.right.userId} limit 50`)),
		)
		const memberships = rows._tag === 'Right' ? rows.right.filter((r) => FINANCE_ROLES.has(r.role)).map((r) => ({ orgId: r.org_id, role: r.role, orgName: r.name })) : []
		// Org-owned items (invoices, payroll, credit) are listed for human members only; an agent sees its own + approvals it may decide.
		const orgScopes: BankOwner[] = actor.right.via === 'user' ? memberships.map((m) => ({ ownerType: 'org' as const, ownerId: m.orgId })) : []
		return { owner, scopes: [owner, ...orgScopes], actorUserId: actor.right.userId, via: actor.right.via, liveUsername, liveWallet, liveWalletCtx, memberships }
	})

const inbox = (owner: BankOwner, liveUsernameRaw?: string | null, liveWalletRaw?: string | null, liveWalletCtx?: { chainId: number; proof: 'eoa' | 'contract' } | null): Fx<BankInbox> =>
	Effect.gen(function* () {
		yield* Effect.try({ try: () => ownerRateLimit('inbox', owner, 60), catch: (e) => e as BankError })
		const ctx = yield* buildCtx(owner, (liveUsernameRaw ?? '').replace(/^@/, '').trim().toLowerCase() || null, liveWalletRaw ? liveWalletRaw.toLowerCase() : null, liveWalletCtx ?? null)
		const results = yield* Effect.forEach(SOURCES, ([type, src]) => Effect.either(src(ctx)).pipe(Effect.map((r) => ({ type, r }))), { concurrency: 5 })
		const failedSources: InboxType[] = []
		const items: InboxItem[] = []
		const counts = Object.fromEntries(INBOX_TYPES.map((t) => [t, 0])) as Record<InboxType, number>
		for (const { type, r } of results) {
			if (r._tag === 'Left') failedSources.push(type)
			else {
				counts[type] = r.right.length
				items.push(...r.right)
			}
		}
		items.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
		return { items: items.slice(0, MAX_INBOX), counts, partial: failedSources.length > 0, failedSources, truncated: items.length > MAX_INBOX }
	})

export const BankOverviewServiceLive = Layer.succeed(BankOverviewService, { summary, inbox })
