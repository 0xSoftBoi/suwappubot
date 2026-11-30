# Neobank data feed: GET /feed, GET /recipients/resolve, GET /recipients/recent

## CHANGED (round 5) - additive only

```ts
// POST /remittance/send (recipient.kind 'claim', first creation only; an idempotent replay does not repeat it) -> response +=
boundRecipient: {
  bound: boolean                         // true = locked to one Telegram account
  displayName?: string                   // that account's first name
  handle?: string                        // '@name'
  basis: 'telegram_id' | 'username_only' // username_only = legacy rule: whoever holds the username at claim time
}
// Public invoice view (GET public invoice by slug) +=
issuerName: string | null
issuerVerified: boolean   // true only when the name is the owning org's own name; false = "name provided by the requester"
// Failure text: every bank response field failureReason / lastError / settlementError (string) is now the classified safe message,
// with a sibling <field>Code ('INSUFFICIENT_FUNDS'|'INSUFFICIENT_GAS'|'REVERTED'|'EXPIRED'|'REJECTED'|'UNKNOWN'). Raw provider text is never returned.
// REVERTED copy: the amount was not sent but the network fee for the attempt was spent.
```

Binding rule: a @username link binds to a telegram id only if exactly one users row has that username AND its `username_verified_at` is within 30 days; otherwise it is stored username-only. Existing rows have no timestamp until the user next opens /start or the webapp.

## CHANGED (round 4: gas) - additive only

Suwappu does NOT sponsor gas. Every send that leaves a custody wallet is signed by the SENDER's wallet and paid in that wallet's native token (ETH on Base etc.); nothing is deducted from the sent amount. Same-wallet moves (incl. funding a claim-link escrow) are ledger-only: no gas.

```ts
// POST /remittance/quote -> quote +=
networkFeePaidFrom: 'none' | 'wallet_native_balance' | 'fee_token'   // use this. 'fee_token' is reserved (Tempo is not a bank chain today)
networkFee: 'paid_by_suwappu' | 'deducted' | 'none'                   // DEPRECATED in favour of networkFeePaidFrom ('deducted' is misleading); unchanged
gas: {
  required: boolean               // false for claim-link funding (same wallet)
  nativeAsset: string             // 'ETH' | 'MATIC' | 'BNB' ...
  nativeDecimals: number
  balanceWei: string | null       // wallet native balance, base units
  estimatedWei: string | null     // what the executor will require (estimateGas*1.2 x (gasPrice*1.5+tip)), same formula as chain.evmBuildCall
  sufficient: boolean | null      // balance >= estimatedWei * 1.5 (GAS_QUOTE_SAFETY); null = unknown, see reason. Never true without reading both.
  shortfallWei?: string           // when sufficient===false: (estimatedWei*1.5 - balanceWei)
  asOfBlock: number | null
  paidFrom: 'none' | 'wallet_native_balance' | 'fee_token'
  reason?: string                 // 'same_wallet_ledger_only' | 'rpc_unavailable: ..' | 'gas_estimate_failed: ..' | 'gas_preflight_unsupported_for_solana' | 'no_wallet_address'
}
// GET /summary: accounts[i] +=
gas: { nativeAsset: string; balanceWei: string; lowForSend: boolean } | null  // cached 60s per wallet; null on RPC failure/solana. lowForSend: balance < ~one ERC-20 transfer (65k gas ref, same buffers)
// FeedFailureCode += 'INSUFFICIENT_GAS'  (failureReason.message: fixed safe text)
type FeedFailureCode = 'INSUFFICIENT_FUNDS' | 'INSUFFICIENT_GAS' | 'REVERTED' | 'EXPIRED' | 'REJECTED' | 'UNKNOWN'
```
Live (local fork, agent wallet, 1 USDC, user kind): with 1 ETH -> `sufficient:true, estimatedWei:"135542500542170"`; with 0 ETH -> `sufficient:false, balanceWei:"0", shortfallWei:"203313750813255"`; claim -> `required:false, paidFrom:'none', reason:'same_wallet_ledger_only'`. Solana: `sufficient:null` + reason (unsupported). Wallet restored to its original balance after the test.
Submit path: the executor ALREADY refuses before signing when native gas is short (evmBuildCall -> GasShortfallError, inside the wallet lock, nothing broadcast, transfer reversed). That failure text now classifies as `INSUFFICIENT_GAS` in the feed. No synchronous 422 pre-check was added (see neobank-gas-preflight-status.md).
Source: `services/bank/gasPreflight.ts`, `BankRemittanceService.ts`, `BankFeedService.ts`, `BankOverviewService.ts`; SDK `BankGasPreflight`, `BankSummaryGas`.

## CHANGED (round 3) - additive only

Envelope: `GET /feed` -> `{ success: true, items, nextCursor, hasMore, partial, failedSources, asOf }` (flat). `GET /recipients/resolve` -> `{ success: true, recipient: {...} }` (WRAPPED, unchanged). `GET /recipients/recent` -> `{ success: true, recipients: [...] }`.

```ts
type FeedFailureCode = 'INSUFFICIENT_FUNDS' | 'REVERTED' | 'EXPIRED' | 'REJECTED' | 'UNKNOWN'
// FeedItem +=
failureReason?: { code: FeedFailureCode; message: string }  // status==='failed' transfer items only; message is a fixed safe string, raw provider/RPC text is never returned
fx?: { toAmountMinor: string; toAsset: string; toDecimals: number | null; rate: string; final: boolean } // type==='fx'; final=false means quoted amount (not yet settled); rate = to per 1 from, 8dp trimmed
subCent?: boolean // type==='earn_yield': true when exact amountMinor < 1 cent (USD stablecoins); show amountMinor exactly, not "+$0.00"
```
Source: `BankFeedService.ts` (`classifyFailure`, enrich()). Earn-op failures (`bank_earn_ops`) do not carry failureReason yet.

Live examples: user A yield item `{"type":"earn_yield","status":"confirmed","amountMinor":"11","asset":"USDC","subCent":true}`. `classifyFailure` run directly on real executor strings: "Insufficient available balance (1 < 2)" -> `{"code":"INSUFFICIENT_FUNDS","message":"Not enough available funds to complete this transfer."}`; "Transaction reverted on-chain" -> REVERTED; "blockhash expired before inclusion" -> EXPIRED; "Broadcast rejected: nonce too low https://rpc.x/key" -> REJECTED (URL dropped); unknown text -> UNKNOWN. NOT observed live: a failed feed item and an fx feed item (none exist in the live DB; no reseeding allowed).

### Transfer quote (POST /remittance/quote -> `{ success, quote }`, WRAPPED)
```ts
// request += recipientKind?: 'user'|'address'|'claim'|'payout'
// quote +=
feeMinor: string          // '0' for internal quotes; for rail quotes the provider value (may be null = unknown)
feeAsset: string          // the source account asset
feePayer: 'sender' | 'recipient' | 'none'
networkFee: 'paid_by_suwappu' | 'deducted' | 'none'
claimExpiresAt?: string   // only when recipientKind==='claim'; same claimExpiryFrom(env.BANK_REMIT_CLAIM_TTL_HOURS) the send path uses
```
Live (user A, 1 USDC): claim -> `{"feeMinor":"0","feePayer":"none","feeAsset":"USDC","networkFee":"none","claimExpiresAt":"2026-12-07T17:16:28.861Z"}`; user -> `{"feeMinor":"0","feePayer":"none","feeAsset":"USDC","networkFee":"deducted"}`.
Executor truth (BankTransferService.advance): same-wallet moves (account to account on one custody address, incl. funding a claim-link escrow) are ledger-only -> `none`. All other sends are on-chain transfers signed by the SENDER's custody wallet; native gas is taken from that wallet's native balance (GasShortfallError -> WALLET_UNAVAILABLE if empty). Suwappu does NOT sponsor gas; nothing is subtracted from the sent amount -> `deducted`. `paid_by_suwappu` is never returned today. Gas for the later claim payout is also paid from the sender's wallet.

### Public invoice (GET /public/bank/invoices/:slug -> `{ success, invoice }`, WRAPPED)
```ts
// invoice += (only when status==='paid' or paidMinor>0)
paidAt?: string | null
payments?: Array<{ amountMinor: string; confirmedAt: string; txHash?: string; explorerUrl?: string }> // confirmed only, no payer identity
```
Live: `{"paidAt":"2026-11-30T17:15:29.231Z","payments":[{"amountMinor":"12500000","confirmedAt":"2026-11-30T17:15:29.231Z"}],"status":"paid", ...}` (bank-transfer payment: no txHash). Open invoices carry neither field.


## CHANGED (security-review round; supersedes anything below that conflicts)

- **`GET /recipients/resolve` accepts ONLY an `@handle`/handle (letter first, 3-32 chars `[A-Za-z0-9_]`) or an on-chain address (0x EVM / Solana).** Numeric Telegram ids and anything else -> `400 VALIDATION`. A valid but unknown handle still returns `200 {found:false}`.
- Response is now `{ found, kind:'user'|'address'|'unknown', displayName, handle?, address?, firstTime, accounts: [{id, asset, chain}], recipientRef? }`. REMOVED: `userId`, first names (`displayName` is `@handle` or a shortened address), anything balance-like. `accounts` is always an array (empty for addresses / not found).
- `recipientRef` (kind `user`, not yourself): opaque, caller-bound, valid 15 minutes. Use it as `payeeRef` in `POST /escrows` instead of `payee` (exactly one of `payee` / `payeeRef`; escrow also needs `payeeAccountId` from `accounts`). A ref minted for another caller, tampered or expired -> `400`. For send / claim links keep using handle / address / telegram id as before; they never needed the internal id.
- `GET /recipients/recent`: unchanged shape for your own counterparties (still includes `userId`), plus `recipientRef`.
- Rate limits: resolve 20/min per owner (+ `ipRateLimit(30)`; MCP callers are now bucketed per agent), feed 120/min per owner; `429 RATE_LIMITED`.
- **Feed never skips a failed source.** If any source query fails the whole request fails `503 {error_code:'SOURCE_UNAVAILABLE', reason:'feed_source_unavailable'}` with `Retry-After: 3`; retry the SAME request/cursor. `partial` is always `false` and `failedSources` always `[]` (kept for compatibility).
- New item source: on-chain invoice payments you made as payer (`type:'invoice_paid'`, `direction:'out'`, `accountId:null`).
- `earn_yield` scan is bounded to the page window; `feeMinor` lookup is indexed. Errors: DB failures are `500 INTERNAL` with `correlation_id` (no SQL).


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
- Remaining / caveats: not yet exercised against a live database (no tests by instruction). Org-account feed needs `orgId` (member + transfer.view). `asOf` on other list/detail views (earn positions, cards) not added beyond credit health and the feed. Payer-side on-chain invoice payments appear in the feed as `invoice_paid` items. Vault names come from the Morpho REST API (cached 1h, 2.5s timeout, falls back to "Earn vault"). Counterparty names for non-self users are first name or @handle only; org-owned accounts show the org name.
- `check:mcp` lists the new tools among the hand-written schemas (informational, same as the other bank tools).

## CHANGED (round 6): claim links to @username are bound by live init data
- `POST /remittance/send` (recipient.kind `claim`, `username`): no Telegram id is captured from the cached `users.username` any more. `boundRecipient` = `{ bound: true, basis: 'telegram_username', handle: '@u', displayName?, displayNameIsHint?: true }`. `displayName` is a cached first name shown only when exactly one fresh (<= 7 days) row matches; label it as a hint, it is NOT proof of identity. An explicit `recipient.telegramId` still gives `basis: 'telegram_id'`. No recipient: `{ bound: false, basis: 'username_only' }` (open link). Invalid/empty username: 400 `VALIDATION`.
- `POST /remittance/claim/:token`: for username-bound links the claimer's CURRENT username in their signed Telegram init data (max age 300 s) must equal the link username (case-insensitive, `@` ignored). Errors (all 403): `CLAIM_USERNAME_REQUIRED` ("Set a Telegram username matching the link, then reopen it"), `CLAIM_USERNAME_MISMATCH`, `CLAIM_TELEGRAM_REQUIRED` (API-key/agent callers), `FORBIDDEN` (id-bound link, other account). Legacy username-only links follow the same rule.
- `GET /remittance/claim/:token` += `eligible: boolean` and, when false, `reason: 'not_bound_to_you' | 'username_required' | 'username_mismatch' | 'telegram_required'` (the bound username is not returned).
- `GET /inbox` `claim_incoming` lists username-bound links only when the caller's live init-data username matches.
- Types: `BankBoundRecipient`, `BankClaimPreviewEligibility`, `BankClaimErrorCode` in `packages/sdk/src/types.ts`.
