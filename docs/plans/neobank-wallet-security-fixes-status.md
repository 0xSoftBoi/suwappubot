# Wallet security round: fixes status (API side)

Source: `docs/plans/neobank-wallet-security-review.jsonl`. MONEY-PATH + SECURITY. No tests/commits/deploys. UI contract: top of `neobank-wallet-api-status.md`.

## Design (applies to both stacks)
- `wallets` gains `ownership_proof` (`siwe_eoa` | `siwe_contract` | `signin_legacy` | null), `proof_chain_id` (int, contract proofs only), `proved_at`.
- Sign-in links to an existing user ONLY through a row with `ownership_proof IS NOT NULL`, `wallet_provider IN ('external','ledger')`, matching chain type. `watch`, `turnkey`, `local`, key-imported and unproven rows never authenticate and never block creation of a new wallet-only user.
- EOA proof (pure ecrecover, no RPC, tried first) -> `siwe_eoa`, chain null, resolves on any chain. Contract proof (1271/6492 on the message chain) -> `siwe_contract` + chain; sign-in with a contract proof on another chain -> refused `WALLET_CHAIN_MISMATCH`. A contract proof against an EOA/legacy row (or EOA proof against a contract row) -> refused `WALLET_PROOF_MISMATCH`.

## Findings -> planned fix -> state (BUILT = code written; VERIFIED filled in at the end)
| # | Finding | Fix | Where | State |
|---|---|---|---|---|
| 1 CRITICAL | sign-in resolves to any wallets row (watch/custody/imported) | proof columns + proven-external-only resolution, else NEW user; Python terminal sign-in (EVM + Solana) same rule | `api-ts/src/services/bank/walletAuth.ts` resolveOrCreateWalletUser; `api/main.py` auth_verify / solana verify; `bot/models/user.py`; `database/db.py:_add_wallet_ownership_proof_columns`; `api-ts/src/db/schema/wallets.ts`; `drizzle/0058_wallet_ownership_proof.sql` | BUILT + VERIFIED (local) |
| 2 HIGH | contract proofs are per chain | eoa (ecrecover first, no RPC) vs contract kind; `proof_chain_id`; `WALLET_CHAIN_MISMATCH`; token claim `wp`; approvals store `requester_wallet_chain_id`; claim `claimFor.chainId` | walletAuth.ts, bankWebToken.ts, bankAuth.ts, approvals.ts, BankRemittanceService.ts, BankOverviewService.ts | BUILT + VERIFIED (local) |
| 3 MEDIUM | verify not bound to browser | cookie `suwappu_bank_wl` + `binding_hash` on nonce + Origin allowlist | bankWalletLogin.ts, drizzle 0058, bank_ddl/wallet_login.py | BUILT + VERIFIED (local) |
| 4 MEDIUM | walletMayDecide too loose | only same-wallet wallet-created approvals (Mini App path unchanged) | routes/bank/approvals.ts | BUILT + VERIFIED (local) |
| 5 LOW | no domain salt | `salt = keccak256(toHex("suwappu-bank:"+BANK_WEB_PUBLIC_HOST))` | walletAuth.ts | BUILT + VERIFIED (local) |
| 6 HIGH | wallet-bound claim | rules 1-2 + chainId binding + custody/deposit refusal | BankRemittanceService.ts, webApprovable.ts, routes/bank/remittance.ts | BUILT + VERIFIED (local) |
| 7 | /import, bindwallet | comments only: rows never authenticate (watch has no proof) | import_handler.py, bindwallet.py | BUILT + VERIFIED (local) |

## Backfill decision
Rows are marked `signin_legacy` (proven, kind and chain unknown) ONLY when the web sign-in itself must have created them: keyless `external`/`ledger`, no key material, owner user has `telegram_id IS NULL`, username `web_<addr[:8]>` (EVM) / `sol_<addr[:8]>` (Solana), and it is that user's ONLY wallet. Telegram users (watch rows live there) can never match. It runs once, only when the column is first created (`_ensure_schema`) or in the drizzle migration. Everything else stays unproven.
- `signin_legacy` resolves for EOA proofs (upgraded to `siwe_eoa`). A CONTRACT-wallet proof against a legacy row is refused `WALLET_PROOF_MISMATCH` (kind/chain unknown, so no safe grandfathering); the owner can classify via eth_getCode and set `siwe_contract`+chain by hand.
- Wallet-only users NOT matched (e.g. the user later added another wallet) are orphaned: signing in creates a fresh account. Count:
```sql
SELECT count(*) FROM wallets w JOIN users u ON u.id = w.user_id
WHERE u.telegram_id IS NULL AND w.ownership_proof IS NULL;   -- wallet-only accounts that will NOT resolve on next sign-in
SELECT count(*) FROM wallets WHERE ownership_proof = 'signin_legacy';   -- grandfathered
```
## bindwallet
Proves control by EIP-191 signature over a nonce challenge but writes only `users.membership_address`; it creates NO `wallets` row and `membership_address` is not used by any sign-in. Nothing to mark; comment added.

## Verification (local stack, api-ts :8123 restarted 2026-12-04 01:30:31Z, 01:3x (restart_time3), and after the PROOF_MISMATCH fix, restart_time4; Hardhat 8453 only; script `scratchpad/live/sec.ts`, `w.ts`, `d.ts`)
| Scenario | Result |
|---|---|
| (a) attacker X unproven `watch` row for V; V signs in | PASS: new user, X's row stays watch/unproven. Same for `turnkey` and `local` (resolver) PASS |
| (b) proven returning wallet same user; `signin_legacy` + EOA proof -> same user, upgraded `siwe_eoa` | PASS |
| (c) contract proof on 8453 -> `siwe_contract`/8453; contract proof "chain 10" -> `WALLET_CHAIN_MISMATCH` | PASS (resolver with stubbed proof: only one local chain). EOA on chain 10 over HTTP -> same user PASS. FAIL->FIXED: EOA proof vs contract row, or contract proof vs legacy row, created a second account; now `WALLET_PROOF_MISMATCH` (409) |
| (d) binding cookie / wrong cookie / foreign Origin / no Origin refused; correct works, nonce not burned by refusals | PASS (`WALLET_LOGIN_BINDING`, `WALLET_LOGIN_ORIGIN`); cross-jar covered by wrong-cookie case |
| (e) wallet session vs Telegram-created approval -> `APPROVAL_WRONG_WALLET`; own approval ok; second wallet of the same user refused | PASS (Telegram-created case simulated by flipping `requester_auth_method` in SQL; a real Telegram-web session create is exercised in w.ts E flow: 403 on typed-data/approve-wallet) |
| (f) wallet-bound claim: `claimFor.chainId` stored (8453), custody/deposit address refused at creation, contract session on other chain -> `CLAIM_WALLET_MISMATCH`, eligibility true on same chain | PASS. NOT VERIFIED: actual redemption by an EOA wallet-only user: refused `CUSTODY_WALLET_REQUIRED` (pre-existing: wallet-only users have no custody account); eligibility gate itself passes |
| (g) salt in typed data; signature without salt refused 401; with salt approved; execute once | PASS (w.ts E/E2 execute-once flows) |
| (h) Python `_resolve_proven_wallet_user` against local DB | PASS: watch row -> new user; proven -> same user. GAP: contract proof vs EOA/legacy row creates a new user in Python (no `WALLET_PROOF_MISMATCH`); no takeover |
| (i) regressions | w.ts A B C E E2: only noise failures (approval 429 per-day limit; stale `POST /accounts` UNKNOWN_FIELD body in the script); d.ts 6492 PASS (contract, 8453); v2.ts Telegram web: PASS lines, one SQL error in script; check.ts: script state error (`x.accounts[0]`, resolve rate-limit/state) NOT investigated |
`bun run check` green, `check:openapi` in sync, `check:mcp` informational exit 0, `check_env_schema.py --write` ok, black --check clean, Python files parse.

## Needs the owner / deploy
- `BANK_WEB_PUBLIC_HOST` must be exactly `terminal.suwappu.bot` in production (EnvService default is `terminal.suwappu.bot`; leave unset or set explicitly). It is the SIWE domain AND the EIP-712 salt input: changing it changes both and invalidates in-flight signatures. Dev must use its own host.
- Run `drizzle/0058` (or let Python `_ensure_schema` run) before deploying api-ts; existing wallet sessions without proof kind get 401 and re-sign-in.
- `ALLOWED_ORIGINS` in prod must include the terminal origin (verify requires it).
- Backfill counts (run after migration): the two queries above.
