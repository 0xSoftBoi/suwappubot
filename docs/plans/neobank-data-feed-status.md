# Neobank data feed: GET /feed, GET /recipients/resolve, GET /recipients/recent

Mounted on every bank app: `/webapp/bank/*` (Telegram auth), `/v1/agent/bank/*` (agent key). Responses are wrapped by the shared `run()` as `{ success: true, ...body }`. All money is an integer base-unit string. Read-only. Status: IN PROGRESS (see Done/Remaining at the bottom).

## Response types (contract)

```ts
export type FeedItemType =
  | 'transfer' | 'fx'
  | 'earn_deposit' | 'earn_withdrawal' | 'earn_yield'
  | 'credit_draw' | 'credit_repayment'
  | 'card_authorization' | 'card_settlement' | 'card_refund'
  | 'invoice_received' | 'invoice_paid'
  | 'escrow_fund' | 'escrow_release' | 'escrow_refund'
  | 'stream_settlement' | 'payroll_payout'
  | 'ramp_deposit' | 'ramp_cashout'
  | 'claim_link_sent' | 'claim_link_claimed'

export interface FeedCounterparty {
  kind: 'user' | 'org' | 'merchant' | 'address' | 'vault' | 'self' | 'provider' | 'unknown'
  name: string
  handle?: string            // Suwappu username, only for kind 'user'
  address?: string
}

export interface FeedItem {
  id: string                 // globally unique: transfers use the raw 'xfer_...' id, other sources '<prefix>:<id>'
  type: FeedItemType
  direction: 'in' | 'out' | 'internal'   // relative to the owner; relative to the account when ?accountId= is set (then never 'internal')
  status: 'pending' | 'confirmed' | 'failed' | 'reversed'
  amountMinor: string
  asset: string
  decimals: number | null
  chain: string
  accountId: string | null
  occurredAt: string         // ISO-8601, the row's immutable created_at (stable ordering)
  counterparty: FeedCounterparty
  title: string              // "To @oren", "From Lumen Studio", "Card at Figma", "Yield from Steakhouse Prime"
  memo?: string
  feeMinor?: string
  txHash?: string
  explorerUrl?: string
  href: string               // in-app route hint, e.g. '/bank/activity/xfer_...'
  ref: { table: string; id: string }
}

export interface FeedResponse {
  items: FeedItem[]
  nextCursor: string | null  // opaque; pass back as ?cursor=
  hasMore: boolean
  partial: boolean
  failedSources: string[]    // e.g. ['card_authorizations']
  asOf: string
}
// GET /feed?accountId=&orgId=&types=a,b&limit=1..100(default 30)&cursor=
// orgId: caller must be an org member with transfer.view; feed is then that org's accounts.

export interface RecipientAccountPublic { id: string; asset: string; chain: string }
export interface RecipientResolution {
  found: boolean
  kind: 'user' | 'address' | 'unknown'
  userId?: string            // opaque Suwappu user id, only for kind 'user'
  displayName: string
  handle?: string
  accounts?: RecipientAccountPublic[]   // active checking accounts (receive-capable), no balances
  firstTime: boolean         // caller has not sent to this recipient before
  address?: string
}
// GET /recipients/resolve?q=  (exact match only: @handle | handle | telegram numeric id | 0x address | solana address)
// Rate limited (IP + per-owner). Same shape (found:false) for not found.

export interface RecentRecipient {
  kind: 'user' | 'address'
  name: string
  handle?: string
  address?: string
  userId?: string
  lastSentAt: string
  count: number
}
// GET /recipients/recent?limit=1..50 -> { recipients: RecentRecipient[] }
```

## Sources

Included: transfers (all of internal/onchain/agent/fx/earn/credit/card/escrow/payroll/remittance/payout, classified by transfer type + metadata, enriched by batched lookups), card authorizations (non-captured), invoice payments received onchain (no ledger transfer), ramp transfers without a ledger transfer, earn ops without a ledger transfer, earn yield accruals (snapshot deltas).
Not included: escrow/credit state events with no money movement; partner fee legs (folded into `feeMinor`).

## Done / Remaining

Status: A, B, C, D implemented; `bun run check` green; `check:openapi` in sync.

- Done: `GET /feed`, `GET /recipients/resolve` (IP limit 30/min via `ipRateLimit` + 20/min per owner), `GET /recipients/recent`; BankFeedService registered in BankLayer; keyset indexes (drizzle 0048 + `database/bank_ddl/feed_idx.py`); SDK `client.bank.feed/resolveRecipient/recentRecipients` + types; MCP tools `bank_feed`, `bank_resolve_recipient`, `bank_recent_recipients`.
- D: cards already store and return `brand`, `last4`, `expMonth`, `expYear` (bank_cards, written at issue time). Credit line `health` now has `suggestedMaxBorrowMinor` (remaining safe borrow at 90% of LLTV; Morpho Blue has no separate borrow LTV), `bufferBps` (1000) and `asOf`.
- Remaining / caveats: not yet exercised against a live database (no tests by instruction). Org-account feed needs `orgId` (member + transfer.view). `asOf` on other list/detail views (earn positions, cards) not added beyond credit health and the feed. Payer-side on-chain invoice payments are not ledger transfers and so are absent. Vault names come from the Morpho REST API (cached 1h, 2.5s timeout, falls back to "Earn vault"). Counterparty names for non-self users are first name or @handle only; org-owned accounts show the org name.
- `check:mcp` lists the new tools among the hand-written schemas (informational, same as the other bank tools).
