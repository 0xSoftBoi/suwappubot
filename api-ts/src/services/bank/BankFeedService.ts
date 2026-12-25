/**
 * BankFeedService — read-only unified activity feed + recipient picker helpers.
 * Keyset pagination on (created_at at microsecond precision, id collate "C"), stable under inserts.
 * Owner scoping: every query is bound to the owner's own account ids (owner_type + owner_id) or, for orgs,
 * to an org the caller is a member of (authorize 'transfer.view'). No writes, no fund movement.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { Context, Effect, Layer } from 'effect'
import { type SQL, sql } from 'drizzle-orm'
import { getExplorerUrl } from '../../config/chains'
import type { EnvService } from '../../config/EnvService'
import type { DbClient, DrizzleService } from '../../db'
import { logger } from '../../lib/logger'
import { findAsset } from './assets'
import { authorize, orgSecret } from './BankOrgService'
import { type BankOwner, bankDb } from './db'
import { ownerRateLimit } from './ownerRateLimit'
import { type BankError, bankErr } from './errors'

type Fx<A> = Effect.Effect<A, BankError, DrizzleService>
type FxE<A> = Effect.Effect<A, BankError, DrizzleService | EnvService>

export type FeedItemType =
	| 'transfer' | 'fx' | 'earn_deposit' | 'earn_withdrawal' | 'earn_yield' | 'credit_draw' | 'credit_repayment'
	| 'card_authorization' | 'card_settlement' | 'card_refund' | 'invoice_received' | 'invoice_paid'
	| 'escrow_fund' | 'escrow_release' | 'escrow_refund' | 'stream_settlement' | 'payroll_payout'
	| 'ramp_deposit' | 'ramp_cashout' | 'claim_link_sent' | 'claim_link_claimed'

export const FEED_TYPES: readonly FeedItemType[] = [
	'transfer', 'fx', 'earn_deposit', 'earn_withdrawal', 'earn_yield', 'credit_draw', 'credit_repayment',
	'card_authorization', 'card_settlement', 'card_refund', 'invoice_received', 'invoice_paid',
	'escrow_fund', 'escrow_release', 'escrow_refund', 'stream_settlement', 'payroll_payout',
	'ramp_deposit', 'ramp_cashout', 'claim_link_sent', 'claim_link_claimed',
]

export interface FeedCounterparty {
	kind: 'user' | 'org' | 'merchant' | 'address' | 'vault' | 'self' | 'provider' | 'unknown'
	name: string
	handle?: string
	address?: string
}
export { classifyFailure, type FeedFailureCode } from './failureText'
import { classifyFailure, type FeedFailureCode } from './failureText'
const decRate = (fromMinor: bigint, fromDec: number, toMinor: bigint, toDec: number): string => {
	if (fromMinor <= 0n) return '0'
	const scaled = (toMinor * 10n ** BigInt(fromDec) * 10n ** 8n) / (fromMinor * 10n ** BigInt(toDec))
	const str = scaled.toString().padStart(9, '0')
	const frac = str.slice(-8).replace(/0+$/, '')
	return frac ? `${str.slice(0, -8)}.${frac}` : str.slice(0, -8)
}

export interface FeedItem {
	id: string
	type: FeedItemType
	direction: 'in' | 'out' | 'internal'
	status: 'pending' | 'confirmed' | 'failed' | 'reversed'
	amountMinor: string
	asset: string
	decimals: number | null
	chain: string
	accountId: string | null
	occurredAt: string
	counterparty: FeedCounterparty
	title: string
	memo?: string
	feeMinor?: string
	/** Failed items only (transfers): stable machine code + fixed safe text. Never raw provider/RPC text. */
	failureReason?: { code: FeedFailureCode; message: string }
	/** `fx` items: the second (received) leg. `final` false = quoted amount, not yet settled. */
	fx?: { toAmountMinor: string; toAsset: string; toDecimals: number | null; rate: string; final: boolean }
	/** `earn_yield` items: true when the exact `amountMinor` is worth less than one cent (UI must show the exact amount, not "+$0.00"). */
	subCent?: boolean
	txHash?: string
	explorerUrl?: string
	href: string
	ref: { table: string; id: string }
}
export interface FeedResponse {
	items: FeedItem[]
	nextCursor: string | null
	hasMore: boolean
	partial: boolean
	failedSources: string[]
	asOf: string
}
export interface FeedQuery {
	accountId?: string | undefined
	orgId?: string | undefined
	types?: FeedItemType[] | undefined
	limit?: number | undefined
	cursor?: string | undefined
}
/**
 * Minimal pay-to hint. Deliberately NO internal user id, NO first name (displayName is the @handle the caller already typed, or a shortened
 * address) and NEVER balances. `recipientRef` is an opaque, caller-bound, 15-minute HMAC reference that escrow-create accepts as `payeeRef`.
 */
export interface RecipientResolution {
	found: boolean
	kind: 'user' | 'address' | 'unknown'
	displayName: string
	handle?: string
	address?: string
	firstTime: boolean
	accounts: Array<{ id: string; asset: string; chain: string }>
	recipientRef?: string
	/** EVM address that is a Suwappu user's linked wallet (display only). */
	linkedSuwappuUser?: { displayName: string }
}
export interface RecentRecipient {
	kind: 'user' | 'address'
	name: string
	handle?: string
	address?: string
	userId?: string
	recipientRef?: string
	lastSentAt: string
	count: number
}

type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
interface Raw { src: string; id: string; ts: string; row: Row }
interface Acct { id: string; owner_type: string; owner_id: string; kind: string; label: string | null; asset: string; chain: string }

const TS = (col: string) => sql.raw(`to_char(${col},'YYYY-MM-DD"T"HH24:MI:SS.US')`)
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/
const iso = (ts: string) => `${ts.slice(0, 23)}Z`
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)
const inList = (xs: string[]): SQL => sql.join(xs.map((x) => sql`${x}`), sql`, `)
const rows = async (db: DbClient, q: SQL): Promise<Row[]> => (await db.execute(q)) as unknown as Row[]

export const encodeCursor = (ts: string, id: string): string => Buffer.from(JSON.stringify({ t: ts, i: id })).toString('base64url')
export const decodeCursor = (c: string): { ts: string; id: string } | null => {
	try {
		const j = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { t?: unknown; i?: unknown }
		if (typeof j.t !== 'string' || typeof j.i !== 'string' || !TS_RE.test(j.t) || j.i.length > 220) return null
		return { ts: j.t, id: j.i }
	} catch {
		return null
	}
}

const cur = (tsCol: string, idExpr: string, c: { ts: string; id: string } | null): SQL =>
	c ? sql`and (${sql.raw(tsCol)}, (${sql.raw(idExpr)}) collate "C") < (${c.ts}::timestamp, ${c.id}::text)` : sql``

const tStatus = (s: string): FeedItem['status'] => (s === 'confirmed' ? 'confirmed' : s === 'failed' ? 'failed' : s === 'reversed' ? 'reversed' : 'pending')

const explorer = (asset: string, chain: string, tx: string | null): string | undefined => {
	if (!tx) return undefined
	const a = findAsset(asset, chain)
	if (!a) return undefined
	if (a.family === 'solana') return `https://solscan.io/tx/${tx}`
	return (a.chainId != null ? getExplorerUrl(a.chainId, tx) : null) ?? undefined
}

// ---- owner scoping ---------------------------------------------------------------------------------------------
const scopeOwner = (owner: BankOwner, orgId: string | undefined): Fx<BankOwner> =>
	orgId ? authorize(owner, orgId, 'transfer.view').pipe(Effect.map(() => ({ ownerType: 'org', ownerId: orgId }) as BankOwner)) : Effect.succeed(owner)

// ---- sources ---------------------------------------------------------------------------------------------------
interface Ctx { db: DbClient; owner: BankOwner; mine: Map<string, Acct>; ids: string[]; accountId: string | undefined; c: { ts: string; id: string } | null; n: number; floors: string[] }
type Source = { name: string; run: (x: Ctx) => Promise<Raw[]> }

const SOURCES: Source[] = [
	{
		name: 'transfers',
		run: async (x) => {
			const out = new Map<string, Raw>()
			for (const col of ['from_account', 'to_account']) {
				const r = await rows(
					x.db,
					sql`select t.id, ${TS('t.created_at')} as ts, t.type, t.from_account, t.to_account, t.to_external, t.amount_minor::text as amount_minor, t.asset, t.chain, t.status, t.tx_hash, t.failure_reason, t.memo, t.metadata, t.owner_type, t.owner_id
						from bank_transfers t where t.${sql.raw(col)} in (${inList(x.ids)}) and coalesce(t.metadata->>'partnerFee','') <> 'true' ${cur('t.created_at', 't.id', x.c)}
						order by t.created_at desc, t.id collate "C" desc limit ${x.n + 1}`,
				)
				for (const row of r) out.set(row.id as string, { src: 'transfers', id: row.id as string, ts: row.ts as string, row })
			}
			return [...out.values()]
		},
	},
	{
		name: 'card_authorizations',
		run: async (x) =>
			(
				await rows(
					x.db,
					sql`select 'cauth:' || a.id as id, ${TS('a.created_at')} as ts, a.amount_minor::text as amount_minor, a.merchant_name, a.status, a.reason, a.memo, c.account_id, acc.asset, acc.chain
						from bank_card_authorizations a join bank_cards c on c.id = a.card_id join bank_accounts acc on acc.id = c.account_id
						where c.owner_type = ${x.owner.ownerType} and c.owner_id = ${x.owner.ownerId} ${x.accountId ? sql`and c.account_id = ${x.accountId}` : sql``} and a.status <> 'captured'
						${cur('a.created_at', `'cauth:' || a.id`, x.c)} order by a.created_at desc, ('cauth:' || a.id) collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'card_authorizations', id: row.id as string, ts: row.ts as string, row })),
	},
	{
		name: 'card_transactions',
		run: async (x) =>
			(
				await rows(
					x.db,
					sql`select 'ctxn:' || k.id as id, ${TS('k.created_at')} as ts, k.amount_minor::text as amount_minor, k.type, k.merchant_name, k.settlement_status, k.memo, c.account_id, acc.asset, acc.chain
						from bank_card_transactions k join bank_cards c on c.id = k.card_id join bank_accounts acc on acc.id = c.account_id
						where c.owner_type = ${x.owner.ownerType} and c.owner_id = ${x.owner.ownerId} ${x.accountId ? sql`and c.account_id = ${x.accountId}` : sql``} and k.transfer_id is null
						${cur('k.created_at', `'ctxn:' || k.id`, x.c)} order by k.created_at desc, ('ctxn:' || k.id) collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'card_transactions', id: row.id as string, ts: row.ts as string, row })),
	},
	{
		name: 'invoice_payments',
		run: async (x) =>
			(
				await rows(
					x.db,
					sql`select 'ipay:' || p.id as id, ${TS('p.created_at')} as ts, p.amount_minor::text as amount_minor, p.status, p.tx_hash, i.slug, i.memo, i.payee_account_id as account_id, i.asset, i.chain, i.payer_owner_type, i.payer_owner_id
						from bank_invoice_payments p join bank_invoices i on i.id = p.invoice_id
						where i.payee_owner_type = ${x.owner.ownerType} and i.payee_owner_id = ${x.owner.ownerId} ${x.accountId ? sql`and i.payee_account_id = ${x.accountId}` : sql``} and p.transfer_id is null
						${cur('p.created_at', `'ipay:' || p.id`, x.c)} order by p.created_at desc, ('ipay:' || p.id) collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'invoice_payments', id: row.id as string, ts: row.ts as string, row })),
	},
	{
		name: 'ramp_transfers',
		run: async (x) =>
			(
				await rows(
					x.db,
					sql`select 'ramp:' || r.id as id, ${TS('r.created_at')} as ts, r.amount_minor::text as amount_minor, r.fee_minor::text as fee_minor, r.direction, r.status, r.source_currency, r.account_id, acc.asset, acc.chain
						from bank_ramp_transfers r left join bank_accounts acc on acc.id = r.account_id
						where r.owner_type = ${x.owner.ownerType} and r.owner_id = ${x.owner.ownerId} ${x.accountId ? sql`and r.account_id = ${x.accountId}` : sql``} and r.bank_transfer_id is null
						${cur('r.created_at', `'ramp:' || r.id`, x.c)} order by r.created_at desc, ('ramp:' || r.id) collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'ramp_transfers', id: row.id as string, ts: row.ts as string, row })),
	},
	{
		name: 'earn_ops',
		run: async (x) =>
			(
				await rows(
					x.db,
					sql`select 'eop:' || e.id as id, ${TS('e.created_at')} as ts, e.assets_minor::text as amount_minor, e.kind, e.status, e.vault, e.chain, e.tx_hash, e.savings_account_id, e.checking_account_id
						from bank_earn_ops e where e.owner_type = ${x.owner.ownerType} and e.owner_id = ${x.owner.ownerId} and e.transfer_id is null
						${x.accountId ? sql`and (e.savings_account_id = ${x.accountId} or e.checking_account_id = ${x.accountId})` : sql``}
						${cur('e.created_at', `'eop:' || e.id`, x.c)} order by e.created_at desc, ('eop:' || e.id) collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'earn_ops', id: row.id as string, ts: row.ts as string, row })),
	},
	{
		name: 'earn_yield',
		run: async (x) => {
			const sav = [...x.mine.values()].filter((a) => a.kind === 'savings' && (!x.accountId || a.id === x.accountId)).map((a) => a.id)
			if (sav.length === 0) return []
			// Bound the scan to this page's time window: floor = ts of the (n+1)th newest snapshot below the cursor. The page is later cut at the
			// highest floor so every source is complete down to it. The previous snapshot (for the yield delta) is a point lookup on the index.
			const fl = await rows(x.db, sql`select ${TS('s.taken_at')} as ts from bank_earn_snapshots s where s.savings_account_id in (${inList(sav)}) ${cur('s.taken_at', `'eyld:' || s.id`, x.c)} order by s.taken_at desc offset ${x.n} limit 1`)
			const floor = (fl[0]?.ts as string | undefined) ?? null
			if (floor) x.floors.push(floor)
			return (
				await rows(
					x.db,
					sql`select * from (select 'eyld:' || s.id as id, ${TS('s.taken_at')} as ts, s.taken_at, s.savings_account_id, s.vault,
							((s.value_minor - s.principal_minor) - coalesce((select p.value_minor - p.principal_minor from bank_earn_snapshots p where p.savings_account_id = s.savings_account_id and p.vault = s.vault and p.taken_at < s.taken_at order by p.taken_at desc limit 1), 0))::text as amount_minor
						from bank_earn_snapshots s where s.savings_account_id in (${inList(sav)}) ${floor ? sql`and s.taken_at >= ${floor}::timestamp` : sql``} ${cur('s.taken_at', `'eyld:' || s.id`, x.c)}) q
						where q.amount_minor::numeric > 0 order by q.taken_at desc, q.id collate "C" desc limit ${x.n + 1}`,
				)
			).map((row) => ({ src: 'earn_yield', id: row.id as string, ts: row.ts as string, row }))
		},
	},
	{
		name: 'invoice_payments_payer',
		run: async (x) =>
			x.accountId
				? []
				: (
						await rows(
							x.db,
							sql`select 'ipayp:' || p.id as id, ${TS('p.created_at')} as ts, p.amount_minor::text as amount_minor, p.status, p.tx_hash, i.id as invoice_id, i.slug, i.memo, i.asset, i.chain, i.payee_owner_type, i.payee_owner_id
								from bank_invoice_payments p join bank_invoices i on i.id = p.invoice_id
								where i.payer_owner_type = ${x.owner.ownerType} and i.payer_owner_id = ${x.owner.ownerId} and p.transfer_id is null
								${cur('p.created_at', `'ipayp:' || p.id`, x.c)} order by p.created_at desc, ('ipayp:' || p.id) collate "C" desc limit ${x.n + 1}`,
						)
					).map((row) => ({ src: 'invoice_payments_payer', id: row.id as string, ts: row.ts as string, row })),
	},
]
// ---- classification --------------------------------------------------------------------------------------------
const classifyTransfer = (t: Row, dir: FeedItem['direction'], accts: Map<string, Acct>): FeedItemType => {
	const m = (t.metadata ?? {}) as Row
	switch (t.type as string) {
		case 'fx': return 'fx'
		case 'earn': return accts.get(t.to_account as string)?.kind === 'savings' && dir !== 'in' ? 'earn_deposit' : accts.get(t.from_account as string)?.kind === 'savings' ? 'earn_withdrawal' : 'earn_deposit'
		case 'credit': return dir === 'in' ? 'credit_draw' : 'credit_repayment'
		case 'card': return m.refund ? 'card_refund' : 'card_settlement'
		case 'escrow': return m.kind === 'release' ? 'escrow_release' : m.kind === 'refund' ? 'escrow_refund' : 'escrow_fund'
		case 'payroll': return 'payroll_payout'
		case 'remittance': return m.claim ? 'claim_link_claimed' : m.escrow || m.refund ? 'claim_link_sent' : 'transfer'
		case 'payout': return m.rampTransferId ? 'ramp_cashout' : 'transfer'
		default:
			if (m.invoiceId) return dir === 'in' ? 'invoice_received' : 'invoice_paid'
			if (m.streamId) return 'stream_settlement'
			return 'transfer'
	}
}

interface Pre { raw: Raw; item: FeedItem; meta: Row; other: Acct | null; ownerKey: string | null; vault?: string }

// ---- core feed -------------------------------------------------------------------------------------------------
const buildFeed = async (db: DbClient, owner: BankOwner, q: FeedQuery): Promise<FeedResponse> => {
	const limit = Math.min(Math.max(q.limit ?? 30, 1), 100)
	const want = q.types && q.types.length ? new Set(q.types) : null
	const cur0 = q.cursor ? decodeCursor(q.cursor) : null
	if (q.cursor && !cur0) throw bankErr('VALIDATION', 'Invalid cursor')

	// Owner's accounts: the ONLY scope used by every source query.
	const acctRows = await rows(db, sql`select id, owner_type, owner_id, kind, label, asset, chain from bank_accounts where owner_type = ${owner.ownerType} and owner_id = ${owner.ownerId}`)
	const mine = new Map<string, Acct>(acctRows.map((a) => [a.id as string, a as Acct]))
	if (q.accountId && !mine.has(q.accountId)) throw bankErr('NOT_FOUND', 'Account not found')
	const ids = q.accountId ? [q.accountId] : [...mine.keys()]

	const failed = new Set<string>()
	const out: Pre[] = []
	let cursor = cur0
	let more = false
	const accts = new Map<string, Acct>(mine)
	const BATCH = Math.min(100, limit + 20)

	for (let round = 0; round < 6; round++) {
		const ctx: Ctx = { db, owner, mine, ids, accountId: q.accountId, c: cursor, n: BATCH, floors: [] }
		const results = await Promise.all(
			SOURCES.map(async (s) => {
				if (s.name === 'transfers' && ids.length === 0) return { s, r: [] as Raw[] }
				try {
					return { s, r: await s.run(ctx) }
} catch (e) {
failed.add(s.name)
logger.error({ source: s.name, err: String(e) }, '[bank] feed source failed')
return { s, r: [] as Raw[] }
}
}),
)
// A failed source must never be silently skipped: the cursor would move past its window and the client would never see those items.
if (failed.size) throw bankErr('SOURCE_UNAVAILABLE', `Activity temporarily unavailable (${[...failed].sort().join(', ')}); retry the same request`, { reason: 'feed_source_unavailable' })
let srcMore = false
		const merged: Raw[] = []
		for (const { r } of results) {
			if (r.length > BATCH) srcMore = true
			// Sort each source newest-first BEFORE truncating: a multi-query source (transfers: outgoing then incoming) would otherwise evict newer rows.
			const sorted = [...r].sort((a, b) => (a.ts === b.ts ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.ts < b.ts ? 1 : -1))
			merged.push(...sorted.slice(0, BATCH))
		}
merged.sort((a, b) => (a.ts === b.ts ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.ts < b.ts ? 1 : -1))
// A windowed source (earn_yield) is complete only down to its floor: cut the page there; the rest comes from the next round / page.
const floor = ctx.floors.length ? [...ctx.floors].sort().pop()! : null
const bounded = floor ? merged.filter((r) => r.ts >= floor) : merged
if (floor) srcMore = true
const page = bounded.slice(0, BATCH)
if (bounded.length > BATCH) srcMore = true
if (page.length === 0) {
if (floor) { cursor = { ts: floor, id: '' }; more = true; continue }
more = false
break
}

		// Batch-fetch the non-owned counterparty accounts of this page's transfers.
		const need = new Set<string>()
		for (const p of page) if (p.src === 'transfers') for (const k of ['from_account', 'to_account']) { const v = p.row[k] as string | null; if (v && !accts.has(v)) need.add(v) }
		if (need.size) for (const a of await rows(db, sql`select id, owner_type, owner_id, kind, label, asset, chain from bank_accounts where id in (${inList([...need])})`)) accts.set(a.id as string, a as Acct)

		for (const raw of page) {
			const pre = toItem(raw, accts, mine, q.accountId)
			if (pre && (!want || want.has(pre.item.type))) out.push(pre)
		}
		const last = page[page.length - 1]!
		cursor = { ts: last.ts, id: last.id }
		more = srcMore
		if (out.length > limit || !srcMore) break
	}
	if (out.length > limit) more = true
	const pageItems = out.slice(0, limit)
	const lastP = pageItems[pageItems.length - 1]
	await enrich(db, pageItems, accts)
	const nextCursor = !more ? null : out.length > limit && lastP ? encodeCursor(lastP.raw.ts, lastP.raw.id) : cursor ? encodeCursor(cursor.ts, cursor.id) : null
	return { items: pageItems.map((p) => p.item), nextCursor, hasMore: more, partial: false, failedSources: [], asOf: new Date().toISOString() }
}

const base = (raw: Raw, o: { type: FeedItemType; direction: FeedItem['direction']; status: FeedItem['status']; amountMinor: string; asset: string; chain: string; accountId: string | null; table: string; id: string; title: string; counterparty: FeedCounterparty; memo?: string | null; txHash?: string | null }): FeedItem => ({
	id: raw.id,
	type: o.type,
	direction: o.direction,
	status: o.status,
	amountMinor: o.amountMinor,
	asset: o.asset,
	decimals: findAsset(o.asset, o.chain)?.decimals ?? null,
	chain: o.chain,
	accountId: o.accountId,
	occurredAt: iso(raw.ts),
	counterparty: o.counterparty,
	title: o.title,
	...(o.memo ? { memo: o.memo } : {}),
	...(o.txHash ? { txHash: o.txHash, ...(explorer(o.asset, o.chain, o.txHash) ? { explorerUrl: explorer(o.asset, o.chain, o.txHash) as string } : {}) } : {}),
	href: `/bank/activity/${encodeURIComponent(raw.id)}`,
	ref: { table: o.table, id: o.id },
})

const SYSTEM_CP: FeedCounterparty = { kind: 'provider', name: 'Suwappu' }

const toItem = (raw: Raw, accts: Map<string, Acct>, mine: Map<string, Acct>, accountId: string | undefined): Pre | null => {
	const r = raw.row
	const self: FeedCounterparty = { kind: 'self', name: 'Your accounts' }
	switch (raw.src) {
		case 'transfers': {
			const from = r.from_account as string | null
			const to = r.to_account as string | null
			const fromMine = !!from && mine.has(from)
			const toMine = !!to && mine.has(to)
			let dir: FeedItem['direction'] = fromMine && toMine ? 'internal' : fromMine ? 'out' : 'in'
			if (accountId) dir = from === accountId ? 'out' : 'in'
			const type = classifyTransfer(r, fromMine && toMine && !accountId ? 'internal' : dir, accts)
			const otherId = dir === 'out' || (accountId && from === accountId) ? to : from
			const ext = r.to_external as { address?: string } | null
			const other = (!(fromMine && toMine) && otherId ? accts.get(otherId) : null) ?? null
			let cp: FeedCounterparty = fromMine && toMine ? self : other ? SYSTEM_CP : ext?.address ? { kind: 'address', name: short(ext.address), address: ext.address } : { kind: 'unknown', name: 'Unknown' }
			if (other && other.owner_type === 'system') cp = SYSTEM_CP
			else if (other && (other.owner_type === 'user' || other.owner_type === 'org')) cp = { kind: other.owner_type, name: other.owner_type === 'org' ? 'Organisation' : 'Suwappu user' }
			else if (other) cp = { kind: 'unknown', name: 'Suwappu account' }
			if (!from && dir === 'in' && ((r.metadata ?? {}) as Row).deposit === true) cp = { kind: 'address', name: 'On-chain deposit' }
			const asset = r.asset as string
			const chain = r.chain as string
			const accId = accountId ?? (fromMine ? from : toMine ? to : null)
			const base0 = base(raw, { type, direction: dir, status: tStatus(r.status as string), amountMinor: r.amount_minor as string, asset, chain, accountId: accId, table: 'bank_transfers', id: r.id as string, title: '', counterparty: cp, memo: r.memo as string | null, txHash: r.tx_hash as string | null })
			const ownerKey = other && (other.owner_type === 'user' || other.owner_type === 'org') ? `${other.owner_type}:${other.owner_id}` : null
			return { raw, item: base0, meta: (r.metadata ?? {}) as Row, other, ownerKey }
		}
		case 'card_authorizations': {
			const st = r.status as string
			const status: FeedItem['status'] = st === 'pending' ? 'pending' : st === 'declined' ? 'failed' : 'reversed'
			const name = (r.merchant_name as string | null) ?? 'Card merchant'
			const item = base(raw, { type: 'card_authorization', direction: 'out', status, amountMinor: r.amount_minor as string, asset: r.asset as string, chain: r.chain as string, accountId: r.account_id as string, table: 'bank_card_authorizations', id: (r.id as string).slice(6), title: `Card at ${name}`, counterparty: { kind: 'merchant', name }, memo: (r.memo ?? r.reason) as string | null })
			return { raw, item, meta: {}, other: null, ownerKey: null }
		}
		case 'card_transactions': {
			const refund = r.type === 'refund'
			const name = (r.merchant_name as string | null) ?? 'Card merchant'
			const ss = r.settlement_status as string
			const item = base(raw, { type: refund ? 'card_refund' : 'card_settlement', direction: refund ? 'in' : 'out', status: ss === 'failed' ? 'failed' : 'pending', amountMinor: r.amount_minor as string, asset: r.asset as string, chain: r.chain as string, accountId: r.account_id as string, table: 'bank_card_transactions', id: (r.id as string).slice(5), title: refund ? `Refund from ${name}` : `Card at ${name}`, counterparty: { kind: 'merchant', name }, memo: r.memo as string | null })
			return { raw, item, meta: {}, other: null, ownerKey: null }
		}
		case 'invoice_payments': {
			const item = base(raw, { type: 'invoice_received', direction: 'in', status: tStatus(r.status as string), amountMinor: r.amount_minor as string, asset: r.asset as string, chain: r.chain as string, accountId: r.account_id as string, table: 'bank_invoice_payments', id: (r.id as string).slice(5), title: `Invoice ${r.slug as string} paid`, counterparty: { kind: 'address', name: 'On-chain payer' }, memo: r.memo as string | null, txHash: r.tx_hash as string | null })
			return { raw, item, meta: {}, other: null, ownerKey: r.payer_owner_type && r.payer_owner_id ? `${r.payer_owner_type as string}:${r.payer_owner_id as string}` : null }
		}
		case 'invoice_payments_payer': {
			const item = base(raw, { type: 'invoice_paid', direction: 'out', status: tStatus(r.status as string), amountMinor: r.amount_minor as string, asset: r.asset as string, chain: r.chain as string, accountId: null, table: 'bank_invoice_payments', id: (r.id as string).slice(6), title: '', counterparty: { kind: 'address', name: 'On-chain payment' }, memo: r.memo as string | null, txHash: r.tx_hash as string | null })
			return { raw, item, meta: { invoiceId: r.invoice_id }, other: null, ownerKey: r.payee_owner_type && r.payee_owner_id ? `${r.payee_owner_type as string}:${r.payee_owner_id as string}` : null }
		}
		case 'ramp_transfers': {
			const dep = r.direction !== 'offramp'
			const st = r.status as string
			const status: FeedItem['status'] = st === 'completed' ? 'confirmed' : st === 'failed' ? 'failed' : st === 'returned' || st === 'refunded' ? 'reversed' : 'pending'
			const asset = (r.asset as string | null) ?? (r.source_currency as string)
			const chain = (r.chain as string | null) ?? ''
			const item = base(raw, { type: dep ? 'ramp_deposit' : 'ramp_cashout', direction: dep ? 'in' : 'out', status, amountMinor: r.amount_minor as string, asset, chain, accountId: r.account_id as string | null, table: 'bank_ramp_transfers', id: (r.id as string).slice(5), title: dep ? 'Bank deposit' : 'Cash-out to bank', counterparty: { kind: 'provider', name: 'Bank account' } })
			if (r.fee_minor) item.feeMinor = r.fee_minor as string
			if (!findAsset(asset, chain)) item.decimals = 2
			return { raw, item, meta: {}, other: null, ownerKey: null }
		}
		case 'earn_ops': {
			const dep = r.kind === 'deposit'
			const acc = mine.get(r.savings_account_id as string) ?? mine.get(r.checking_account_id as string)
			const item = base(raw, { type: dep ? 'earn_deposit' : 'earn_withdrawal', direction: accountId ? (dep ? (r.checking_account_id === accountId ? 'out' : 'in') : (r.savings_account_id === accountId ? 'out' : 'in')) : 'internal', status: tStatus(r.status === 'confirmed' ? 'confirmed' : r.status === 'failed' ? 'failed' : 'pending'), amountMinor: r.amount_minor as string, asset: acc?.asset ?? '', chain: r.chain as string, accountId: accountId ?? (r.checking_account_id as string), table: 'bank_earn_ops', id: (r.id as string).slice(4), title: '', counterparty: { kind: 'vault', name: 'Earn vault' }, txHash: r.tx_hash as string | null })
			return { raw, item, meta: {}, other: null, ownerKey: null, vault: r.vault as string }
		}
		case 'earn_yield': {
			const acc = mine.get(r.savings_account_id as string)
			const item = base(raw, { type: 'earn_yield', direction: 'in', status: 'confirmed', amountMinor: r.amount_minor as string, asset: acc?.asset ?? '', chain: acc?.chain ?? '', accountId: r.savings_account_id as string, table: 'bank_earn_snapshots', id: (r.id as string).slice(5), title: '', counterparty: { kind: 'vault', name: 'Earn vault' } })
			return { raw, item, meta: {}, other: null, ownerKey: null, vault: r.vault as string }
		}
		default:
			return null
	}
}

// ---- enrichment (batched) --------------------------------------------------------------------------------------
const vaultNames = new Map<string, { name: string; at: number }>()
const vaultName = async (vault: string, chain: string, asset: string): Promise<string | null> => {
	const key = `${chain}:${vault}`
	const hit = vaultNames.get(key)
	if (hit && Date.now() - hit.at < 3_600_000) return hit.name
	const chainId = findAsset(asset, chain)?.chainId
	if (!chainId) return null
	try {
		const res = await fetch(`https://api.morpho.org/v0/vaults-v1/${chainId}:${vault}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(2_500) })
		if (!res.ok) return null
		const j = (await res.json()) as { data?: { name?: string } }
		const name = j.data?.name
		if (!name) return null
		vaultNames.set(key, { name, at: Date.now() })
		return name
	} catch {
		return null
	}
}

const enrich = async (db: DbClient, pre: Pre[], _accts: Map<string, Acct>): Promise<void> => {
	if (pre.length === 0) return
	const uniq = (xs: Array<string | null | undefined>) => [...new Set(xs.filter((x): x is string => !!x))]
	const metaOf = (k: string) => uniq(pre.map((p) => (typeof p.meta[k] === 'string' ? (p.meta[k] as string) : null)))
	const safe = async <T>(f: () => Promise<T>, d: T): Promise<T> => { try { return await f() } catch { return d } }

	const earnIds = metaOf('earnOpId')
	const ctxIds = metaOf('cardTransactionId')
	const ptxIds = metaOf('providerTransactionId')
	const invIds = metaOf('invoiceId')
	const escIds = metaOf('escrowId')
	const runPayees = metaOf('payeeId')
	const xferIds = pre.filter((p) => p.raw.src === 'transfers').map((p) => p.raw.id)

	const [earn, ctx, ptx, inv, esc, payees, fees] = await Promise.all([
		earnIds.length ? safe(() => rows(db, sql`select id, vault, kind, chain from bank_earn_ops where id in (${inList(earnIds)})`), []) : [],
		ctxIds.length ? safe(() => rows(db, sql`select id, merchant_name from bank_card_transactions where id in (${inList(ctxIds)})`), []) : [],
		ptxIds.length ? safe(() => rows(db, sql`select provider_transaction_id as id, merchant_name from bank_card_transactions where provider_transaction_id in (${inList(ptxIds)})`), []) : [],
		invIds.length ? safe(() => rows(db, sql`select id, slug from bank_invoices where id in (${inList(invIds)})`), []) : [],
		escIds.length ? safe(() => rows(db, sql`select id, description from bank_escrows where id in (${inList(escIds)})`), []) : [],
		runPayees.length ? safe(() => rows(db, sql`select id, name from bank_payees where id in (${inList(runPayees)})`), []) : [],
		xferIds.length ? safe(() => rows(db, sql`select metadata->>'feeOfTransferId' as pid, sum(amount_minor)::text as fee from bank_transfers where metadata->>'feeOfTransferId' in (${inList(xferIds)}) and status <> 'failed' group by 1`), []) : [],
	])
	const by = (rs: Row[], k = 'id') => new Map<string, Row>(rs.map((r) => [r[k] as string, r]))
	const earnM = by(earn), ctxM = by(ctx), ptxM = by(ptx), invM = by(inv), escM = by(esc), payM = by(payees), feeM = by(fees, 'pid')

	// Counterparty owners (users / orgs), one query each.
	const userIds = uniq(pre.map((p) => (p.ownerKey?.startsWith('user:') && /^\d+$/.test(p.ownerKey.slice(5)) ? p.ownerKey.slice(5) : null)))
	const orgIds = uniq(pre.map((p) => (p.ownerKey?.startsWith('org:') ? p.ownerKey.slice(4) : null)))
	const [users, orgs] = await Promise.all([
		userIds.length ? safe(() => rows(db, sql`select id::text as id, case when telegram_id is null then null else username end as username, first_name, (telegram_id is null) as wallet_only, (select w.address from wallets w where w.user_id = users.id order by w.is_default desc, w.id limit 1) as addr from users where id in (${sql.join(userIds.map((u) => sql`${Number(u)}`), sql`, `)})`), []) : [],
		orgIds.length ? safe(() => rows(db, sql`select id, name from bank_orgs where id in (${inList(orgIds)})`), []) : [],
	])
	const userM = by(users), orgM = by(orgs)

	// Vault display names (cached, short timeout, never fatal).
	const vaultKeys = uniq(pre.map((p) => (p.vault ? `${p.item.chain}|${p.item.asset}|${p.vault}` : null)).concat(earn.map((e) => `${e.chain as string}|${pre.find((p) => p.meta.earnOpId === e.id)?.item.asset ?? ''}|${e.vault as string}`)))
	const vaultN = new Map<string, string>()
	await Promise.all(vaultKeys.map(async (k) => { const [chain, asset, v] = k.split('|') as [string, string, string]; const n = await vaultName(v, chain, asset); if (n) vaultN.set(k, n) }))

	for (const p of pre) {
		const it = p.item
		const m = p.meta
		const out = it.direction === 'out'
		// counterparty from owner lookup
		if (p.ownerKey) {
			const [kind, id] = p.ownerKey.split(':') as [string, string]
			if (kind === 'user') {
				const u = userM.get(id)
				if (u) it.counterparty = { kind: 'user', name: nameOfUser(u), ...(u.username ? { handle: u.username as string } : {}) }
			} else if (kind === 'org') {
				const o = orgM.get(id)
				if (o) it.counterparty = { kind: 'org', name: o.name as string }
			}
		}
		const cpName = it.counterparty.name
		const label = it.counterparty.handle ? `@${it.counterparty.handle}` : cpName
		// vault
		let vaultNm: string | null = null
		const eo = typeof m.earnOpId === 'string' ? earnM.get(m.earnOpId) : undefined
		const vkey = p.vault ? `${it.chain}|${it.asset}|${p.vault}` : eo ? `${eo.chain as string}|${it.asset}|${eo.vault as string}` : null
		if (vkey) vaultNm = vaultN.get(vkey) ?? 'Earn vault'
		if (vaultNm) it.counterparty = { kind: 'vault', name: vaultNm }
		// merchant
		const cm = (typeof m.cardTransactionId === 'string' ? ctxM.get(m.cardTransactionId) : undefined) ?? (typeof m.providerTransactionId === 'string' ? ptxM.get(m.providerTransactionId) : undefined)
		if (cm?.merchant_name) it.counterparty = { kind: 'merchant', name: cm.merchant_name as string }
		const inv0 = typeof m.invoiceId === 'string' ? invM.get(m.invoiceId) : undefined
		const esc0 = typeof m.escrowId === 'string' ? escM.get(m.escrowId) : undefined
		const pay0 = typeof m.payeeId === 'string' ? payM.get(m.payeeId) : undefined
		const nm = it.counterparty.name
		switch (it.type) {
			case 'transfer': it.title = m.deposit === true && it.direction === 'in' ? 'On-chain deposit' : it.direction === 'internal' ? 'Between your accounts' : out ? `To ${label}` : `From ${label}`; break
			case 'fx': it.title = out ? `Converted ${it.asset}` : `Received from conversion`; break
			case 'earn_deposit': it.title = `Deposit to ${vaultNm ?? 'Earn'}`; break
			case 'earn_withdrawal': it.title = `Withdrawal from ${vaultNm ?? 'Earn'}`; break
			case 'earn_yield': it.title = `Yield from ${vaultNm ?? 'Earn vault'}`; break
			case 'credit_draw': it.title = 'Credit draw'; break
			case 'credit_repayment': it.title = 'Credit repayment'; break
			case 'card_authorization': break
			case 'card_settlement': it.title = `Card at ${nm}`; break
			case 'card_refund': it.title = `Refund from ${nm}`; break
			case 'invoice_received': it.title = inv0 ? `Invoice ${inv0.slug as string} from ${label}` : `From ${label}`; break
			case 'invoice_paid': it.title = inv0 ? `Invoice ${inv0.slug as string} to ${label}` : `To ${label}`; break
			case 'escrow_fund': it.title = esc0?.description ? `Escrow funded: ${esc0.description as string}` : 'Escrow funded'; break
			case 'escrow_release': it.title = esc0?.description ? `Escrow released: ${esc0.description as string}` : 'Escrow released'; break
			case 'escrow_refund': it.title = esc0?.description ? `Escrow refunded: ${esc0.description as string}` : 'Escrow refunded'; break
			case 'stream_settlement': it.title = out ? `Stream payment to ${label}` : `Stream payment from ${label}`; break
			case 'payroll_payout': it.title = out ? `Payroll to ${pay0?.name ? (pay0.name as string) : label}` : `Payroll from ${label}`; break
			case 'claim_link_sent': it.title = m.refund ? 'Claim link refunded' : 'Claim link sent'; break
			case 'claim_link_claimed': it.title = 'Claim link received'; break
			default: break
		}
		if (pay0?.name && it.type === 'payroll_payout' && out) it.counterparty = { kind: 'unknown', name: pay0.name as string }
		const fee = feeM.get(p.raw.id)
		if (fee?.fee) it.feeMinor = fee.fee as string
		if (it.status === 'failed' && p.raw.src === 'transfers') it.failureReason = classifyFailure(p.raw.row.failure_reason)
		if (it.type === 'fx' && p.raw.src === 'transfers') {
			const fxm = (m.fx ?? {}) as { toAsset?: unknown; quotedToMinor?: unknown; receivedMinor?: unknown }
			const toMinorS = typeof fxm.receivedMinor === 'string' ? fxm.receivedMinor : typeof fxm.quotedToMinor === 'string' ? fxm.quotedToMinor : null
			if (typeof fxm.toAsset === 'string' && toMinorS && /^\d+$/.test(toMinorS)) {
				const toDec = findAsset(fxm.toAsset, it.chain)?.decimals ?? null
				it.fx = { toAmountMinor: toMinorS, toAsset: fxm.toAsset, toDecimals: toDec, rate: it.decimals !== null && toDec !== null ? decRate(BigInt(it.amountMinor), it.decimals, BigInt(toMinorS), toDec) : '', final: typeof fxm.receivedMinor === 'string' }
			}
		}
		if (it.type === 'earn_yield') {
			const a = findAsset(it.asset, it.chain)
			it.subCent = !!a && a.currency === 'USD' && BigInt(it.amountMinor) < 10n ** BigInt(Math.max(a.decimals - 2, 0))
		}
	}
}

// ---- recipients ------------------------------------------------------------------------------------------------
const RESOLVE_PER_MIN = 20

const EVM_RE = /^0x[0-9a-fA-F]{40}$/
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const HANDLE_RE = /^[A-Za-z][A-Za-z0-9_]{2,31}$/

// Opaque caller-bound recipient reference: base64url({o: caller, u: target user id, e: expiry}) + '.' + HMAC-SHA256 (key derived from the
// server signing secret, domain-separated). Only the server can mint/verify it; it is useless to any other caller and expires in 15 minutes.
const refKey = (secret: string) => createHmac('sha256', secret).update('suwappu:recipient-ref:v1').digest()
const mac = (secret: string, body: string) => createHmac('sha256', refKey(secret)).update(body).digest('base64url')
export const signRecipientRef = (secret: string, caller: BankOwner, targetUserId: string, ttlSeconds = 900): string => {
	const body = Buffer.from(JSON.stringify({ o: `${caller.ownerType}:${caller.ownerId}`, u: targetUserId, e: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url')
	return `${body}.${mac(secret, body)}`
}
export const verifyRecipientRef = (secret: string, caller: BankOwner, ref: string): BankOwner | null => {
	const [body, tag, extra] = ref.split('.')
	if (!body || !tag || extra !== undefined) return null
	const want = Buffer.from(mac(secret, body))
	const got = Buffer.from(tag)
	if (want.length !== got.length || !timingSafeEqual(want, got)) return null
	try {
		const j = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { o?: unknown; u?: unknown; e?: unknown }
		if (j.o !== `${caller.ownerType}:${caller.ownerId}` || typeof j.u !== 'string' || !/^\d+$/.test(j.u) || typeof j.e !== 'number' || j.e < Date.now() / 1000) return null
		return { ownerType: 'user', ownerId: j.u }
	} catch {
		return null
	}
}

/** Display name for a counterparty user row. A wallet-only user (no Telegram id) shows a shortened address, NEVER the internal web_<addr> username. */
const nameOfUser = (u: Row): string =>
	u.wallet_only === true ? (typeof u.addr === 'string' && u.addr ? `${u.addr.slice(0, 6)}...${u.addr.slice(-4)}` : 'Suwappu user') : (u.first_name as string | null) || (u.username ? `@${u.username as string}` : 'Suwappu user')

/** ONLY @username / Suwappu handle and on-chain addresses. Numeric Telegram ids and anything else are rejected (VALIDATION, 400). */
const resolveRecipient = async (db: DbClient, owner: BankOwner, qRaw: string, secret: string | null): Promise<RecipientResolution> => {
	ownerRateLimit('resolve', owner, RESOLVE_PER_MIN)
	const q = qRaw.trim()
	if (!q || q.length > 128) throw bankErr('VALIDATION', 'q is required (<=128 chars)')
	if (EVM_RE.test(q) || (!q.startsWith('@') && SOL_RE.test(q) && !HANDLE_RE.test(q))) {
		const seen = await rows(db, sql`select 1 as x from bank_transfers where owner_type = ${owner.ownerType} and owner_id = ${owner.ownerId} and lower(to_external->>'address') = ${q.toLowerCase()} and status <> 'failed' limit 1`)
		// Display only: does this EVM address belong to a Suwappu user's linked wallet? Reveals nothing else (no id, handle or accounts).
		const linked = EVM_RE.test(q) ? await rows(db, sql`select 1 as x from wallets where lower(address) = ${q.toLowerCase()} limit 1`) : []
		return { found: true, kind: 'address', displayName: short(q), address: q, firstTime: seen.length === 0, accounts: [], ...(linked.length ? { linkedSuwappuUser: { displayName: `Suwappu user ${short(q)}` } } : {}) }
	}
	const handle = q.replace(/^@/, '')
	if (!HANDLE_RE.test(handle)) throw bankErr('VALIDATION', 'q must be an @username / Suwappu handle or an on-chain address')
	const notFound: RecipientResolution = { found: false, kind: 'unknown', displayName: `@${handle}`, firstTime: true, accounts: [] }
	const found = await rows(db, sql`select id, username from users where lower(username) = ${handle.toLowerCase()} and telegram_id is not null limit 2`)
	const u = found.length === 1 ? found[0]! : null
	if (!u) return notFound
	const uid = String(u.id)
	const accts = await rows(db, sql`select id, asset, chain from bank_accounts where owner_type = 'user' and owner_id = ${uid} and kind = 'checking' and status = 'active' order by created_at`)
	const prior = await rows(db, sql`select 1 as x from bank_transfers t join bank_accounts a on a.id = t.to_account where t.owner_type = ${owner.ownerType} and t.owner_id = ${owner.ownerId} and a.owner_type = 'user' and a.owner_id = ${uid} and t.status <> 'failed' limit 1`)
	return {
		found: true,
		kind: 'user',
		displayName: `@${u.username as string}`,
		handle: u.username as string,
		accounts: accts.map((a) => ({ id: a.id as string, asset: a.asset as string, chain: a.chain as string })),
		firstTime: prior.length === 0,
		...(secret && !(owner.ownerType === 'user' && owner.ownerId === uid) ? { recipientRef: signRecipientRef(secret, owner, uid) } : {}),
	}
}

const recentRecipients = async (db: DbClient, owner: BankOwner, limit: number, secret: string | null): Promise<RecentRecipient[]> => {
	const lim = Math.min(Math.max(limit, 1), 50)
	const [users, addrs] = await Promise.all([
		rows(db, sql`select a.owner_id as uid, max(t.created_at) as last, ${TS('max(t.created_at)')} as ts, count(*)::int as c
			from bank_transfers t join bank_accounts a on a.id = t.to_account
			where t.owner_type = ${owner.ownerType} and t.owner_id = ${owner.ownerId} and a.owner_type = 'user' and not (${owner.ownerType} = 'user' and a.owner_id = ${owner.ownerId})
			and t.type in ('internal','remittance') and t.status <> 'failed' and coalesce(t.metadata->>'partnerFee','') <> 'true' and coalesce(t.metadata->>'claim','') = '' and coalesce(t.metadata->>'refund','') = ''
			group by a.owner_id order by max(t.created_at) desc limit ${lim}`),
		rows(db, sql`select lower(t.to_external->>'address') as addr, max(t.to_external->>'address') as raw, ${TS('max(t.created_at)')} as ts, count(*)::int as c
			from bank_transfers t where t.owner_type = ${owner.ownerType} and t.owner_id = ${owner.ownerId} and t.to_external is not null and t.type in ('onchain','remittance','internal') and t.status <> 'failed'
			group by 1 order by max(t.created_at) desc limit ${lim}`),
	])
	const uids = users.map((u) => String(u.uid)).filter((s) => /^\d+$/.test(s))
	const prof = uids.length ? await rows(db, sql`select id::text as id, case when telegram_id is null then null else username end as username, first_name, (telegram_id is null) as wallet_only, (select w.address from wallets w where w.user_id = users.id order by w.is_default desc, w.id limit 1) as addr from users where id in (${sql.join(uids.map((u) => sql`${Number(u)}`), sql`, `)})`) : []
	const pm = new Map<string, Row>(prof.map((p) => [p.id as string, p]))
	const list: RecentRecipient[] = []
	for (const u of users) {
		const p = pm.get(String(u.uid))
		if (!p) continue
		list.push({ kind: 'user', userId: String(u.uid), ...(secret ? { recipientRef: signRecipientRef(secret, owner, String(u.uid)) } : {}), name: nameOfUser(p), ...(p.username ? { handle: p.username as string } : {}), lastSentAt: iso(u.ts as string), count: Number(u.c) })
	}
	for (const a of addrs) list.push({ kind: 'address', name: short(a.raw as string), address: a.raw as string, lastSentAt: iso(a.ts as string), count: Number(a.c) })
	return list.sort((a, b) => (a.lastSentAt < b.lastSentAt ? 1 : -1)).slice(0, lim)
}

// ---- service ---------------------------------------------------------------------------------------------------
export class BankFeedService extends Context.Tag('BankFeedService')<
	BankFeedService,
	{
		readonly feed: (owner: BankOwner, q: FeedQuery) => Fx<FeedResponse>
		readonly resolveRecipient: (owner: BankOwner, q: string) => FxE<RecipientResolution>
		readonly resolvePayeeRef: (caller: BankOwner, ref: string) => FxE<BankOwner>
		readonly recentRecipients: (owner: BankOwner, limit?: number) => FxE<{ recipients: RecentRecipient[] }>
	}
>() {}

export const BankFeedServiceLive = Layer.succeed(BankFeedService, {
	feed: (owner, q) =>
		Effect.gen(function* () {
			yield* Effect.try({ try: () => ownerRateLimit('feed', owner, 120), catch: (e) => e as BankError })
			const scope = yield* scopeOwner(owner, q.orgId)
			return yield* bankDb((db) => buildFeed(db, scope, q))
		}),
	resolveRecipient: (owner, q) =>
		Effect.gen(function* () {
			const secret = yield* Effect.orElseSucceed(orgSecret, () => null)
			return yield* bankDb((db) => resolveRecipient(db, owner, q, secret))
		}),
	resolvePayeeRef: (caller, ref) =>
		Effect.gen(function* () {
			const secret = yield* orgSecret
			const payee = verifyRecipientRef(secret, caller, ref)
			if (!payee) return yield* Effect.fail(bankErr('VALIDATION', 'Invalid or expired payeeRef; resolve the recipient again'))
			return payee
		}),
	recentRecipients: (owner, limit) =>
		Effect.gen(function* () {
			const secret = yield* Effect.orElseSucceed(orgSecret, () => null)
			return yield* bankDb(async (db) => ({ recipients: await recentRecipients(db, owner, limit ?? 10, secret) }))
		}),
})
