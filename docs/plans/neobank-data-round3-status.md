# Neobank data round 3 status (additive truth fields)

Additive only. No existing field changes meaning. No money-movement logic touched.

## 2. /summary (BankOverviewService.ts) - code DONE, live check remaining
```ts
SummaryAccount += {
  holds: Array<{ kind: string; amountMinor: string; releaseCondition: string }>  // kind = holds-registry provider name; non-zero only; sum == holdsMinor
  displayName: string                                                            // `name` untouched
}
freshness.reconcile[].onchain += { inFlightInMinor: string; inFlightOutMinor: string } // caller's own accounts only, pending|submitted
```
Registry change: `holdBreakdown()` added to holds.ts (calls the registered providers; no duplicated SQL).

## 1. /feed (BankFeedService.ts) - code DONE, live check remaining
```ts
type FeedFailureCode = 'INSUFFICIENT_FUNDS' | 'REVERTED' | 'EXPIRED' | 'REJECTED' | 'UNKNOWN'
FeedItem += {
  failureReason?: { code: FeedFailureCode; message: string }   // failed transfer items; raw text never returned
  fx?: { toAmountMinor: string; toAsset: string; toDecimals: number | null; rate: string; final: boolean }
  subCent?: boolean                                            // earn_yield items
}
```

## 3. Transfer quote - REMAINING
Planned: `claimExpiresAt`, `feeMinor`, `feeAsset`, `feePayer`, `networkFee: 'paid_by_suwappu' | 'deducted' | 'none'` (read from the executor per transfer type).

## 4. Public invoice - REMAINING
Planned: `paidAt?: string`, `payments?: Array<{ amountMinor: string; confirmedAt: string; txHash?: string; explorerUrl?: string }>`.

## 5. Contract docs + SDK - REMAINING
Envelope per endpoint in both contract docs; SDK unwrap check in packages/sdk/src/bank.ts.

## Verification
Pending: restart.sh, A/B calls, check:openapi, check:mcp. `bun run check` is green after items 1 and 2.
