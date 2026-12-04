# Suwappu Bank with just a wallet: WP-W3 status (two custody modes, no Telegram assumed)

## CHANGED (wallet leftovers, 2026-12-04): wallet-bound claim links, labels, web claim/preview
```ts
// POST /bank/app/remittance/send (and webapp) recipient gains:
type Recipient = ... | { kind: 'wallet'; address: string }   // EVM; checksum or lowercase, bad mixed-case checksum -> 400 VALIDATION; never the sender's own wallet (400 VALIDATION)
// Web: wallet SESSION only -> 202 { approvalRequired, approvalId, summary } (typed data: action "Create a claim link for a wallet", recipient "Claim link for wallet 0x... [(a Suwappu user's wallet)]", amount). Telegram web session or unbound `claim`/username on web -> 403 MINIAPP_ONLY (unchanged). Mini App/agent: 200 with claimToken/claimPath like other claim links; boundRecipient.basis = 'wallet_address'.
// GET  /bank/app/remittance/claim/:token  now allowed on web (was MINIAPP_ONLY). Returns { claim: { eligible, reason?: 'wallet_required' | 'wallet_mismatch' | 'telegram_required' | ..., status, amountMinor, ... } }
// POST /bank/app/remittance/claim/:token  { choice: 'keep'; accountId?: string } -> wallet sessions ONLY and ONLY for a link bound to the session wallet. Telegram web -> 403 MINIAPP_ONLY.
//   Errors (403): CLAIM_WALLET_REQUIRED (Mini App / agent / non-wallet), CLAIM_WALLET_MISMATCH (another wallet), CLAIM_TELEGRAM_REQUIRED (wallet/web session on an unbound or telegram-bound link). Claimer must have an account (accountId) or one is opened.
// GET /bank/app/inbox for a wallet session lists wallet-bound links for that wallet (type 'claim_incoming'); telegram/username-bound links are not listed to wallet sessions.
// Approval summaries / typed-data `recipient` for sends to an address: "your connected wallet 0x...", "your Suwappu wallet 0x...", "Suwappu user 0x...", else the bare address.
// POST /bank/app/accounts/:id/sync-deposit now allowed for wallet AND Telegram web sessions (owner-scoped, rate limit 20/min per owner, idempotent): -> { success: true, creditedMinor: string, transfer: BankTransfer | null }
```

Design: `docs/plans/neobank-wallet-version.md` sections 3 and 4. api-ts only. MONEY-PATH + SECURITY (custody). Prior work: `neobank-wallet-api-status.md`.
Mount: all routes below live under `/bank/app/...` (same cookie session as the rest). Code: `src/routes/bank/wallet.ts`, `src/services/bank/walletBank.ts`, schema `src/db/schema/bankWalletTxs.ts`.

## Rules (all /wallet/* routes)
- Wallet sessions only (`authMethod === 'wallet'`). Telegram web session -> 403 `WALLET_SESSION_REQUIRED`; Mini App -> 403 `WALLET_SESSION_REQUIRED`.
- The address is ALWAYS the session wallet (`bankAuth.walletAddress`); no request field names an owner address. Rate limit per owner (`ownerRateLimit`).
- The server never signs, broadcasts or custodies for these routes. Nothing moves except by the wallet's own signature.

## Types (exact)
```ts
type ApiError = { success?: false; error: string; error_code: string; message: string }
type Hex = `0x${string}`

// GET /bank/app/wallet/balances   (cached <= 15 s per wallet; rate limited)
type WalletBalancesRes = {
  walletAddress: string            // EIP-55, the session wallet
  asOf: string                     // ISO
  chains: Array<{
    chain: string; chainId: number
    status: 'ok' | 'unavailable'
    reason?: string                // only when unavailable (safe text, no URLs)
    blockNumber: string | null     // decimal string; null when unavailable
    native: { nativeAsset: string; balanceWei: string; lowForSend: boolean } | null
    assets: Array<{
      asset: string; tokenAddress: string; decimals: number
      balanceMinor: string         // base units, decimal string
      reporting: { valueMinor: string; rate: string; rateSource: string; rateAsOf: string; assumedPeg: boolean } | null
    }>                             // empty when unavailable: NEVER a zero presented as fact
  }>
  total: { currency: 'USD'; decimals: 2; totalMinor: string; excluded: Array<{ chain: string; asset: string; reason: string }>; assumedPegAssets: string[]; incomplete: boolean } // incomplete=true if any chain unavailable
  scope: 'session_wallet'
}

// NOTE as built: responses also carry `success: true`. invoice = { slug, payTo } only. balanceSufficient is a hard boolean: if the chain cannot be read the route answers 503 CHAIN_UNAVAILABLE and builds nothing.
// gas heuristic lowForSend: native < 0.003 (ethereum) / 0.00005 (others).
// POST /bank/app/wallet/tx/transfer   (strict)
type TransferReq = { chainId: number; asset: string; to: string; amountMinor: string }   // amountMinor: /^[1-9]\d{0,37}$/
type UnsignedTxRes = {
  success: true
  tx: { chainId: number; from: string; to: string /* token contract */; data: Hex; value: '0' }
  summary: { recipient: string /* full EIP-55 */; recipientLabel: 'suwappu_user_wallet' | 'suwappu_deposit_address' | null
             amount: string /* "1.5 USDC" */; amountMinor: string; asset: string; network: string; tokenAddress: string }
  checks: { balanceSufficient: boolean; gasSufficient: boolean | null /* null = could not estimate */
            recipientIsContract: boolean | null; recipientIsTokenContract: false; firstTimeRecipient: boolean | null }
  invoice?: { slug: string; invoiceId: string; payTo: string }         // invoice-pay only
  account?: { id: string; label: string | null }                       // deposit only
}
// POST /bank/app/wallet/tx/invoice-pay  { slug: string }                      -> UnsignedTxRes (exact tagged amount)
// POST /bank/app/wallet/tx/deposit      { accountId: string; amountMinor: string } -> UnsignedTxRes (asset/chain/address from the ACCOUNT)

// POST /bank/app/wallet/tx/record   { chainId: number; txHash: Hex }
type RecordRes = { success: true; tx: WalletTx; verified: boolean /* false = receipt not yet available, stored pending, will be verified */ }
// GET /bank/app/wallet/activity?cursor=<opaque>&limit=<1..50, default 20>
type WalletTx = {
  id: string; chainId: number; chain: string; txHash: string; asset: string; to: string; amountMinor: string; decimals: number
  status: 'pending' | 'confirmed' | 'failed'; blockNumber: string | null; createdAt: string; explorerUrl: string; direction: 'out'
}
type WalletActivityRes = { items: WalletTx[]; nextCursor: string | null; scope: 'sent_from_this_app'; incoming: 'not_included' }

// GET /bank/app/wallet/me
type WalletMeRes = { walletAddress: string; chainId: number; label: 'your connected wallet'; suggestedRecipient: { kind: 'address'; address: string; label: 'your connected wallet' } }
```
Error codes: 400 `VALIDATION_ERROR`, `ASSET_UNSUPPORTED`, `INVALID_ADDRESS`, `RECIPIENT_REFUSED` (zero address / token contract / the asset's own contract), `AMOUNT_INVALID`; 403 `WALLET_SESSION_REQUIRED`; 404 `NOT_FOUND`; 409 `TX_NOT_FROM_WALLET`, `TX_NOT_A_TRANSFER`; 429 `RATE_LIMITED`; 503 `CHAIN_UNAVAILABLE`.

## Policy classification (`src/middleware/bankWebPolicy.ts`)
| Route | Class | Reason |
| --- | --- | --- |
| GET /wallet/balances, /wallet/activity, /wallet/me | WEB_OK_GET | read-only, scoped to the session wallet; handler 403s non-wallet sessions |
| POST /wallet/tx/transfer, /wallet/tx/invoice-pay, /wallet/tx/deposit | WEB_SAFE | build an unsigned tx; move nothing, sign nothing |
| POST /wallet/tx/record | WEB_SAFE | stores a user-supplied hash after on-chain verification it is FROM the session wallet |

## Also built (C8/C9)
- `/recipients/resolve` with an EVM address adds `linkedSuwappuUser?: { displayName: 'Suwappu user 0x1234…abcd' }` when the address is any Suwappu user's wallet (display only).
- Feed counterparty names and recent recipients: a wallet-only user (telegram_id NULL) shows a shortened address, never `web_<addr>`; the internal username is dropped. Handle resolve no longer matches users with a NULL telegram_id (so `@web_xxxx` cannot be probed).
- Audited null-safe already: approvalNotify/notifyWebSignIn (return false), BankOrgService invite bound check, BankRemittanceService telegramId claim (me.telegramId != null), Overview claim inbox (`!u.telegram_id` -> []).

## Verified live (2026-12-03, local stack, plain Hardhat chainId 8453, NO fork: not retried; a test ERC-20 was `hardhat_setCode`d at the real Base USDC address inside the SCRIPT `scratchpad/live/wl.ts`, `wl2.ts`; no product-code override)
PASS: balances == direct balanceOf to the base unit; request `?address=` ignored (session wallet used); value floor math (123.456789 USDC x 0.99914 = 12335 cents, my first expectation 12345 was the script's error); native + block; dead RPC (ethereum, polygon pointed at a closed port) -> `unavailable`/`rpc_error`, no zero, base ok, `total.incomplete`; transfer calldata decodes to transfer(to, amount) at the registry token; signed + sent by the test wallet moved exactly 700000 / 1500000; record pending (automine off) -> mined -> activity `confirmed` with block + explorer URL; record rejects another sender (409 TX_NOT_FROM_WALLET) and a native non-transfer (409 TX_NOT_A_TRANSFER); other wallet's session sees none of the txs; refusals zero address / token contract / unsupported asset / unsupported chain / bad checksum / extra field (400); Mini App on `/wallet/*` 403 WALLET_SESSION_REQUIRED; no session 401; invoice-pay amount == amount+tag (40000991) to the pay-to; deposit to an account the wallet does not own 404; `/wallet/me`; C9 linked address; check.ts summary+feed ALL PASS; w.ts A B C E first run 42 PASS (second back-to-back run hit 429 rate limits; one `C 1271 owner EIP-191 ... refused` line printed FAIL on the rerun and was NOT triaged; `A POST /accounts wallet-only` still 403 MINIAPP_ONLY because B5 is not built).
NOT VERIFIED: Telegram WEB session on /wallet/* (the same guard 403s any non-wallet web session; Mini App covered); invoice credited by the matcher (not run); real-fork token state; deposit success path (needs an account with an address, i.e. B5).

## Matcher note (A4)
The invoice scanner matches the ORIGINAL amount + tag total to the pay-to address (see `getPublicInvoice` comment: partial payments disable wallet checkout). The unsigned tx carries that exact amount; if the user edits the amount in their wallet it will NOT match and is not auto-credited (funds sit at the pay-to address; support/reconcile path). The UI must tell the user not to edit the amount.

## Done / remaining
- Done: A1 balances, A2 transfer + record, A3 activity (outgoing only: no indexer is integrated server-side, so incoming is `not_included`), A4 invoice-pay, B6 deposit builder (code; owner-checked, asset/chain/address from the account row; live success path not run), B7 `/wallet/me`, C8 display names + null-safety, C9 resolve, policy table, migration 0057 + Python DDL, SDK types (including W1/W2 types), job `wallet-tx-refresh` (30 s).
- B5 BUILT (api-ts), custody provisioning NOT exercised: `POST /bank/app/accounts` is now WEB_APPROVABLE (`POST /accounts` in `WEB_APPROVABLE_ROUTES`, strict schema `{ kind?: 'checking'|'savings'; asset: string; chain: string; label?: string }`, EVM assets only). A web session gets 202 `{ approvalRequired: true, approvalId, summary }` (needs `Idempotency-Key`, reuse the SAME key on the resubmit with `X-Bank-Approval`). Typed-data `action` = "Open a Suwappu account (held by Suwappu)", `recipient` = "Open a Suwappu account - USDC on base - held by Suwappu, withdrawable to your wallet 0x...", `payingAccount` = "none (no funds move)". After approval, resubmit executes: for a wallet session `ensureUserCustodyWallet(uid)` (walletBank.ts) creates a Turnkey sub-org wallet through `TurnkeyService.createOrgWallet('walletuser-<uid>','evm')` (the same managed-custody call org/agent wallets use) and inserts a NON-default `wallets` row (provider 'turnkey', own sub-org ids) for that user; then the normal `resolveCustodyWallet` + `openAccount`. The external wallet is never custody. Failure: 503 `CUSTODY_UNAVAILABLE` (no Turnkey credentials or Turnkey error; no env names leaked). How Telegram users get theirs today: Python bot / `/auth/turnkey/*` (`createSubOrgForTelegramUser`); org wallets: `ensureOrgCustodyWallet` (Turnkey + `/internal/agent/provision-wallet` mirror to Python). Untested assumption: the Python signer can sign for a `wallets` row created directly by api-ts (the org path mirrors through Python instead); an operator must test one real deposit/withdraw with Turnkey credentials before enabling. Multi-replica race may orphan one unfunded sub-org.
  Live: PASS approval created (202), typed data states custody + the connected wallet, approve-wallet, execute -> 503 CUSTODY_UNAVAILABLE (no Turnkey creds locally), strict schema 400 UNKNOWN_FIELD. NOT VERIFIED: actual custody creation, account opening, deposit success path, withdraw to the connected wallet via the approvable send (B7 label "your connected wallet" is produced by the UI from `/wallet/me`; the transfer summary still shows the full address).
- Error codes added: `WALLET_SESSION_REQUIRED` 403, `RECIPIENT_REFUSED` 400, `CHAIN_UNAVAILABLE` 503, `CUSTODY_UNAVAILABLE` 503, `TX_NOT_FROM_WALLET` 409, `TX_NOT_A_TRANSFER` 409.
- Resolve by address (C9) type: `RecipientResolution` gains `linkedSuwappuUser?: { displayName: string }` for `kind: 'address'`.
- NOT DONE: wallet-address-bound claim links (needs `ClaimFor.wallet` in BankRemittanceService.claimEligibility + creation schema `recipient: { kind: 'wallet'; address }` + a wallet-session claim route, which also needs B5 custody; today a username-bound link claimed from a web session is already refused `CLAIM_TELEGRAM_REQUIRED`; no wallet-bound link can be created yet); `sync-deposit` equivalent for wallet sessions (deposit latency = existing background deposit sync, not measured); B7 approval-summary label "your connected wallet" in the server summary (not done).
- Python DDL parse + black PASS (`database/bank_ddl/wallet_txs.py`); check:openapi in sync; check:mcp lists pre-existing gaps, exit 0; no new env vars.
