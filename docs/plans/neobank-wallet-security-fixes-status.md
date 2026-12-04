# Wallet security round: fixes status (API side)

Source: `docs/plans/neobank-wallet-security-review.jsonl`. MONEY-PATH + SECURITY. No tests/commits/deploys. UI contract: top of `neobank-wallet-api-status.md`.

## Design (applies to both stacks)
- `wallets` gains `ownership_proof` (`siwe_eoa` | `siwe_contract` | `signin_legacy` | null), `proof_chain_id` (int, contract proofs only), `proved_at`.
- Sign-in links to an existing user ONLY through a row with `ownership_proof IS NOT NULL`, `wallet_provider IN ('external','ledger')`, matching chain type. `watch`, `turnkey`, `local`, key-imported and unproven rows never authenticate and never block creation of a new wallet-only user.
- EOA proof (pure ecrecover, no RPC, tried first) -> `siwe_eoa`, chain null, resolves on any chain. Contract proof (1271/6492 on the message chain) -> `siwe_contract` + chain; sign-in with a contract proof on another chain -> refused `WALLET_CHAIN_MISMATCH`. A contract proof against an EOA/legacy row (or EOA proof against a contract row) -> refused `WALLET_PROOF_MISMATCH`.

## Findings -> fix -> where -> verified
(filled in at the end of the round; see "Verification" below)

## Backfill decision
Filled below.

## Needs the owner
Filled below.
