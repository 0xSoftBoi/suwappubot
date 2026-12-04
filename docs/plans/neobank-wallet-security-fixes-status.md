# Wallet security round: fixes status (API side)

Source: `docs/plans/neobank-wallet-security-review.jsonl`. MONEY-PATH + SECURITY. No tests/commits/deploys. UI contract: top of `neobank-wallet-api-status.md`.

## Design (applies to both stacks)
- `wallets` gains `ownership_proof` (`siwe_eoa` | `siwe_contract` | `signin_legacy` | null), `proof_chain_id` (int, contract proofs only), `proved_at`.
- Sign-in links to an existing user ONLY through a row with `ownership_proof IS NOT NULL`, `wallet_provider IN ('external','ledger')`, matching chain type. `watch`, `turnkey`, `local`, key-imported and unproven rows never authenticate and never block creation of a new wallet-only user.
- EOA proof (pure ecrecover, no RPC, tried first) -> `siwe_eoa`, chain null, resolves on any chain. Contract proof (1271/6492 on the message chain) -> `siwe_contract` + chain; sign-in with a contract proof on another chain -> refused `WALLET_CHAIN_MISMATCH`. A contract proof against an EOA/legacy row (or EOA proof against a contract row) -> refused `WALLET_PROOF_MISMATCH`.

## Findings -> planned fix -> state (BUILT = code written; VERIFIED filled in at the end)
| # | Finding | Fix | Where | State |
|---|---|---|---|---|
| 1 CRITICAL | sign-in resolves to any wallets row (watch/custody/imported) | proof columns + proven-external-only resolution, else NEW user; Python terminal sign-in (EVM + Solana) same rule | `api-ts/src/services/bank/walletAuth.ts` resolveOrCreateWalletUser; `api/main.py` auth_verify / solana verify; `bot/models/user.py`; `database/db.py:_add_wallet_ownership_proof_columns`; `api-ts/src/db/schema/wallets.ts`; `drizzle/0058_wallet_ownership_proof.sql` | in progress |
| 2 HIGH | contract proofs are per chain | eoa (ecrecover first, no RPC) vs contract kind; `proof_chain_id`; `WALLET_CHAIN_MISMATCH`; token claim `wp`; approvals store `requester_wallet_chain_id`; claim `claimFor.chainId` | walletAuth.ts, bankWebToken.ts, bankAuth.ts, approvals.ts, BankRemittanceService.ts, BankOverviewService.ts | in progress |
| 3 MEDIUM | verify not bound to browser | cookie `suwappu_bank_wl` + `binding_hash` on nonce + Origin allowlist | bankWalletLogin.ts, drizzle 0058, bank_ddl/wallet_login.py | pending |
| 4 MEDIUM | walletMayDecide too loose | only same-wallet wallet-created approvals (Mini App path unchanged) | routes/bank/approvals.ts | pending |
| 5 LOW | no domain salt | `salt = keccak256(toHex("suwappu-bank:"+BANK_WEB_PUBLIC_HOST))` | walletAuth.ts | pending |
| 6 HIGH | wallet-bound claim | rules 1-2 + chainId binding + custody/deposit refusal | BankRemittanceService.ts, webApprovable.ts, routes/bank/remittance.ts | in progress |
| 7 | /import, bindwallet | comments only: rows never authenticate (watch has no proof) | import_handler.py, bindwallet.py | pending |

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

## Needs the owner
Filled at the end.
