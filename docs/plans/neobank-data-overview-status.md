# Neobank data overview: GET /summary and GET /inbox

## CHANGED (round 3) - additive only

Envelope: `GET /summary` returns `{ success: true, ...BankSummary }` (flat, NOT wrapped). SDK `bank.overview.summary()` returns that envelope.

```ts
// SummaryAccount += 
holds: Array<{ kind: string; amountMinor: string; releaseCondition: string }> // kind = holds-registry provider name ('pending-transfer'|'card'|'card_shortfall'|'escrow'|'agent-pay'|'stream'|'collateral'|'receivable_collection'); non-zero only; amounts sum to holdsMinor
displayName: string // `name` unchanged. earn:<id> -> "Savings · <vault name>" (or "Savings" if the vault name lookup fails/times out 1.5s); escrow:* -> "Escrow"; remit:* -> "Claim link"; pool -> "Payout pool"; else = name
// freshness.reconcile[].onchain +=
inFlightInMinor: string  // sum of pending|submitted transfers INTO this account (caller's own accounts only)
inFlightOutMinor: string // sum of pending|submitted transfers OUT of this account
```
Source: `holds.ts holdBreakdown()` (calls the registered providers; no duplicated hold SQL); `BankOverviewService.ts` (holdsFor, displayNameFor, facts.flight).

Live example (user A, real response): `{"id":"acct_...168121","name":"earn:ee8f4ec567","displayName":"Savings · Gauntlet USDC Prime", ...}` and `{"name":"remit:rem_25ff97f6...","displayName":"Claim link"}`, `{"name":"escrow:esc_fbd7ab5875ea459cbef0f95a01f02768","displayName":"Escrow"}`; `onchain.inFlightInMinor:"0"`, `inFlightOutMinor:"0"`; `holds: []` (no active holds in the live data; a non-empty holds array was NOT observed live).


## CHANGED (security-review round; supersedes anything below that conflicts)

- `GET /summary` now also returns, per account: `bucket: 'spendable'|'held'`, `valueBasis: 'ledger_balance'|'current_value'`, `valueAsOf: Iso`.
- **`total` is spendable only.** Kinds counted: `checking`, `savings`, `treasury`, `credit`. `total.totalMinor` is the exact sum of the returned spendable accounts' `reporting.valueMinor`. Savings with an earn position are valued at the current vault asset value (`valueBasis:'current_value'`, `valueAsOf` = the live read), otherwise ledger balance.
- **New `held` block** (never folded into `total`): kinds `escrow` (item `kind:'escrow'`, or `'claim_link'` for claim-link escrows) and `pool` (`'pool'`). `held: { currency:'USD', decimals:2, totalMinor, items:[{accountId, kind, asset, chain, balanceMinor, reporting|null, releaseCondition}], excluded[] }`. `releaseCondition` is display text explaining when (and whether) the money returns. Collateral and other holds are NOT in `held`: they stay in each account's `holdsMinor` (reduces `availableMinor`).
- Reporting values are computed in exact BigInt and rounded DOWN (floor) to cents, rate truncated to 12 dp (was half-up per account).
- `freshness.reconcile[]` keeps the ledger-internal fields (`status`, `deltaMinor`, `basis:'ledger_entries'`) and adds `onchain: { status:'in_sync'|'settling'|'drift'|'unknown', checkedAt: Iso|null, reason: string|null }` (real on-chain reconcile of the account's wallet). Failure to read it: `onchain.status 'unknown'` and `'onchain_status'` in `failedSources`.
- `earn.reason`/`monthReason` when earn fails is the machine code `earn_unavailable` (no raw error text in a 200 body).
- Rate limit: 60 requests/min per owner on `/summary` and on `/inbox`; over it -> `429 {error_code:'RATE_LIMITED'}` + `Retry-After`.
- Errors: a database failure is `500 {success:false, error:'INTERNAL', error_code:'INTERNAL', message:'Internal error', correlation_id}` (no SQL). New codes: `RATE_LIMITED` (429), `SOURCE_UNAVAILABLE` (503), `INTERNAL` (500).
- Inbox: `claim_incoming` lists only links bound to the caller's immutable Telegram id (username-only links are not listed). `payroll_funding` titles: `Payroll run needs approval` (draft), `Payroll run needs funding` (approved, short), `Payroll run ready to run`.


Mounted on every bank app: `/webapp/bank/*` (Telegram auth), `/v1/agent/bank/*` (agent key). Response is wrapped by the shared `run()` as `{ success: true, ...body }`. All money is an integer base-unit string; no floats. Read-only: no ledger writes, no fund movement.

## Response types (contract)

```ts
export type Iso = string

export interface RateInfo {
  /** USD per 1 whole asset unit, decimal string. */
  rate: string
  rateSource: string            // 'prices.ts:usd' (CoinGecko / Chainlink via lib/prices) | 'assumed_peg'
  rateAsOf: Iso
  /** true only when a USD stablecoin had no live price and 1:1 was assumed. */
  assumedPeg: boolean
}

export interface SummaryAccount {
  id: string
  name: string                  // label ?? `${asset} ${kind}`
  kind: string
  status: string
  asset: string
  chain: string
  decimals: number | null
  balanceMinor: string          // ledger balance (same source as GET /accounts)
  availableMinor: string        // balance minus active holds (holds registry)
  holdsMinor: string
  reporting: ({ valueMinor: string } & RateInfo) | null   // USD minor, 2 decimals; null when no rate (see total.excluded)
}

export interface BankSummary {
  accounts: SummaryAccount[]    // capped at 200
  accountsTruncated: boolean
  total: {
    currency: 'USD'
    decimals: 2
    totalMinor: string          // sum of converted accounts only
    excluded: Array<{ asset: string; chain: string; accountId: string; balanceMinor: string; reason: string }>
    assumedPegAssets: string[]
  }
  earn: {
    positions: number
    earnedAllTimeMinor: string | null       // USD minor: realized + unrealized yield
    earnedThisMonthMinor: string | null     // USD minor
    blendedApyPct: string | null            // value-weighted net APY, 2dp percent string
    reason: string | null                   // why anything above is null
    monthReason: string | null
    byPosition: Array<{ savingsAccountId: string; asset: string; chain: string; valueMinor: string; realizedYieldMinor: string; unrealizedYieldMinor: string; earnedThisMonthMinor: string | null; apyPct: string | null }>
  }
  freshness: {
    asOf: Iso
    stale: boolean
    staleReason: string | null
    ratesAsOf: Iso | null
    reconcile: Array<{ accountId: string; status: 'in_sync' | 'drift' | 'unknown'; lastCheckedAt: Iso | null; deltaMinor: string | null; basis: 'ledger_entries' | 'none' }>
  }
  partial: boolean
  failedSources: string[]       // e.g. ['earn'] when a sub-source failed; remaining fields still returned
}

export type InboxType =
  | 'approval' | 'invoice_due' | 'invoice_overdue_receivable' | 'claim_incoming' | 'claim_expiring'
  | 'credit_health' | 'card_refund' | 'transfer_stuck' | 'payroll_funding' | 'ops_alert'

export interface InboxItem {
  id: string
  type: InboxType
  title: string
  subtitle: string
  amountMinor?: string
  asset?: string
  decimals?: number
  dueAt?: Iso
  severity: 'info' | 'warn' | 'critical'
  href: string                  // terminal route, e.g. /bank/payments
  createdAt: Iso
}

export interface BankInbox {
  items: InboxItem[]            // sorted critical > warn > info, then createdAt desc; max 100
  counts: Record<InboxType, number>
  partial: boolean
  failedSources: InboxType[]
  truncated: boolean
}
```

## Status

Done:
- `GET /summary`, `GET /inbox` in `api-ts/src/services/bank/BankOverviewService.ts` + `src/routes/bank/overview.ts`; registered in `routes/bank/index.ts` and `BankLayer`.
- SDK: `client.bank.overview.summary()/inbox()`, types in `packages/sdk/src/types.ts` (`BankSummary`, `BankInbox`, ...). MCP: `bank_summary`, `bank_inbox` (`mcpTools.ts`, `mcp.ts`).
- Index `ix_bank_remittances_awaiting_claim` (partial, awaiting_claim): drizzle `0047_bank_overview_idx.sql` + journal + `database/bank_ddl/remit_ramps.py`.
- `bun run check` green; `check:openapi` in sync; `check:mcp` passes (bank tools are hand-written schemas like the rest).

Inbox notes:
- `credit_health` has no `amountMinor` (cure amount needs live oracle + Morpho RPC); subtitle shows outstanding debt. Level comes from stored `bank_credit_lines.last_level` (LTV monitor).
- `claim_incoming` lists only links bound to the caller's telegram id/username; open bearer links are never listed. Href is `/bank/claim` (token is not recoverable).
- Org items (invoices, payroll, credit) only for human members with owner/admin/approver/accountant role; agents get their own items plus approvals they may decide (bound agents only).
- Approval amount: `payload.amountMinor` (transfer) or `payload.totalMinor` (payroll_run); `new_payee` carries no amount.
- Payroll `payroll_funding`: draft/approved runs; `amountMinor` = shortfall when underfunded, else run total.
- Not run live: no DB available here; queries typecheck only.

Remaining / null-with-reason decisions:
- `freshness.reconcile` uses the ledger-internal check (sum of ledger entries vs `balance_minor`); no persisted on-chain reconcile state exists, so on-chain drift is not covered (`basis`). Call `GET /accounts/:id/reconcile` for on-chain.
- `earn.earnedThisMonthMinor` is null with `monthReason` when a position predates the month and no snapshot exists before month start.
- `rateAsOf` is the fetch time (lib/prices has a 60s cache; no per-quote timestamp).

## CHANGED: on-chain sync status gains `overdue`
`freshness.reconcile[].onchain` (and `/integrity` accounts) map internal `settling_overdue` to `status: 'settling'` plus optional `overdue: true` (omitted in `/summary` when false; always present in `/integrity`). The `status` union is unchanged; SDK `BankSummary` and terminal `ReconcileStatus.onchain` gain optional `overdue?: boolean`. Source: `syncStatusForAccounts` in `api-ts/src/services/bank/integrity.ts`.
