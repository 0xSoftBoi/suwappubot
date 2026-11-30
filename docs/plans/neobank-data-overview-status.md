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

Done: (updated at end of run)

Remaining / null-with-reason decisions:
- `freshness.reconcile` uses the ledger-internal check (sum of ledger entries vs `balance_minor`); no persisted on-chain reconcile state exists, so on-chain drift is not covered (`basis`). Call `GET /accounts/:id/reconcile` for on-chain.
- `earn.earnedThisMonthMinor` is null with `monthReason` when a position predates the month and no snapshot exists before month start.
- `rateAsOf` is the fetch time (lib/prices has a 60s cache; no per-quote timestamp).
