# Neobank data overview: GET /summary and GET /inbox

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
