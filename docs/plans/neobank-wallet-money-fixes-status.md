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

## R3 (in progress)
1. walletBank custody open: pg_try_advisory_xact_lock -> 409 ACCOUNT_OPENING_IN_PROGRESS; 15s timeout on createOrgWallet (retryable, rolls back); per-owner rate limit 5/min on account opening; warn log `bank.custody.orphan_suborg` if rollback after Turnkey success.
2. sync-deposit optional `txHash` -> info-only `tx` block (never credits from hash).
3. Claim gate body read check.
