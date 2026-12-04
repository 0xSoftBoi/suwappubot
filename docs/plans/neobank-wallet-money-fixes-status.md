# Neobank wallet money fixes - status

MONEY-PATH. Branch claude/cool-noether-mh0l2k. Not committed. No new tests.

## 1. Web-session claim cash-out gate: DONE (code), NOT VERIFIED LIVE
Allowlist `keep` in three layers; web = authSource/source 'web' (wallet or Telegram web).
- api-ts/src/middleware/bankWebApproval.ts (CLAIM_RE branch): wallet session must send no choice or `keep`; non-JSON/unknown/`cashout` -> 403 MINIAPP_ONLY.
- api-ts/src/routes/bank/remittance.ts (POST /remittance/claim/:token): source 'web' and choice !== 'keep' -> 403 MINIAPP_ONLY.
- api-ts/src/services/bank/BankRemittanceService.ts (claim): live.via wallet|web and choice !== 'keep' -> FORBIDDEN, before the single-use CAS.
Mini App (telegram) path unchanged.

## 2. Duplicate custody wallets: DONE
- walletBank.ts ensureUserCustodyWallet: one DB transaction: `pg_advisory_xact_lock(hashtext('bank-custody-open:'||uid))`, re-check inside the lock, Turnkey createOrgWallet only if none exists, insert, commit. Provider call is inside the tx on purpose (lock released by commit/rollback, nothing to leak; concurrent opener blocks, then sees the row and never calls Turnkey). Cost: one pooled connection held for the Turnkey latency. Residual: crash between Turnkey create and commit leaves an unreferenced, never-funded sub-org. Removed the per-process in-flight map.
- BankLedgerService.resolveCustodyWallet: `.orderBy(wallets.id)` added.

## 3. Deposit credited: DONE (small)
BankTransferService.syncDeposit success result now carries `creditedBasis: 'onchain_balance_delta'`; `creditedMinor` is the whole unaccounted balance delta, not one deposit. Per-tx amount not available (request names no tx hash).

## Verification
- `bunx tsc --noEmit -p tsconfig.json | grep` on touched files: empty.
- api-ts restarted via restart.sh, waited 65s, `bun w.ts A B C C2 E E2`: 55 pass, 4 FAIL of 59. Fails: C2 RPC unreachable (401 WALLET_SIGNATURE_INVALID), E[1271] approve-wallet (429), E replay (429), E execute once (403 APPROVAL_NOT_APPROVED, cascade of the 429). Same set as before; not caused by this change (none touch claim/custody/deposit) but not proven to be run artefacts either.
- Live claim gate (403 cashout / keep works): NOT VERIFIED LIVE. No existing script does a web-session claim; it needs a wallet login plus a wallet-bound claim link.

## R3: DONE (code); tsc on touched files empty
1. Custody open (walletBank.ts ensureUserCustodyWallet): `pg_try_advisory_xact_lock`; not acquired -> 409 `ACCOUNT_OPENING_IN_PROGRESS` ("Your account is already being opened; try again in a few seconds"; new code in errors.ts). 15s Promise.race timeout on createOrgWallet -> CUSTODY_UNAVAILABLE 503 "Account setup timed out; please retry", tx rolls back. `POST /accounts` has `ownerRateLimit('account-open', owner, 5)` (core.ts). If Turnkey succeeded but the tx rolled back: warn log key `bank.custody.orphan_suborg` with uid, subOrgId, walletId (no secrets).
2. sync-deposit optional `txHash` (core.ts validates `^0x[0-9a-fA-F]{64}$`, else 400 VALIDATION; BankTransferService.syncDeposit + depositTxInfo). Crediting unchanged (balance delta under row lock); hash never credits.
3. Claim gate: remittance.ts reads via `readJson` = `c.req.json()`, which Hono serves from the body cache populated by the gate's `c.req.text()`; accountId is NOT lost (code reading; not live-tested).

### For the UI (sync-deposit `tx`)
Request body (optional): `{ "txHash": "0x<64 hex>" }`. Response gains `tx` ONLY when txHash sent:
`tx: { status: 'pending'|'confirmed'|'reverted'|'not_found', toMatchesAccount: boolean, amountMinor?: string }`.
- confirmed: `amountMinor` = sum of registry-token Transfer logs to this account's deposit address in that receipt; `toMatchesAccount` = amountMinor > 0. Display only; credited amount is still `creditedMinor` (+ `creditedBasis`).
- reverted: receipt status 0. pending: tx known but no receipt, non-EVM, or any RPC failure (never 5xx). not_found: no receipt and tx unknown to the node.
- Without txHash the response is unchanged.

### R3 live (local stack, restart.sh, 8123)
- Real mined hash 0x09bd5272...fa0b (bank_transfers) on account A: `tx:{status:'confirmed',toMatchesAccount:false,amountMinor:'0'}` (it is not a deposit to A), creditedMinor 0.
- Random hash: `tx:{status:'not_found',toMatchesAccount:false}`. Malformed: 400 VALIDATION. No txHash: unchanged.
- NOT VERIFIED LIVE: 409 ACCOUNT_OPENING_IN_PROGRESS, Turnkey timeout, orphan log, 5/min limit, a positive toMatchesAccount deposit.
