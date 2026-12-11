# Neobank gas preflight (round 4)

## Plan
1. New `api-ts/src/services/bank/gasPreflight.ts`: read-only RPC helpers (balance, gasPrice, tip, estimateGas, block) with 5s timeout; mirrors the executor's own gas requirement (`evmBuildCall`: gas*1.2 x (gasPrice*1.5+tip)) times a named drift multiplier.
2. `/remittance/quote` returns `gas` + `networkFeePaidFrom`; `networkFee` stays (deprecated).
3. Same-wallet / claim-link funding: `gas.required=false`. Solana: `sufficient:null` + reason. Tempo is not a bank chain (no BankAsset) so n/a.
4. `classifyFailure` (BankFeedService): new stable code `INSUFFICIENT_GAS` for the executor's "lacks native gas" failure.
5. `/summary` accounts get `gas` (60s per-wallet cache, null on RPC failure).
6. SDK types, "CHANGED (round 4: gas)" in neobank-data-feed-status.md.
7. Verify via script against local fork (no api-ts restart), check/check:openapi/check:mcp.
8. NO synchronous pre-broadcast check added (executor already checks inside the wallet lock, before signing, see below).

## Status
Done: 1-7. check, check:openapi, check:mcp green (mcp warning list is pre-existing). Verified live on the fork (script in scratchpad live/gas_verify.ts): ETH wallet sufficient:true; zero-ETH agent wallet sufficient:false + shortfall; claim required:false. classifyFailure maps the executor's "lacks native gas" text to INSUFFICIENT_GAS.

Actions that leave the wallet (need gas): remittance send (user/address/payout rails), payout/offramp, invoice pay to external, payroll payouts, escrow release to external, FX/convert (LI.FI route, wallet-signed), earn deposit/withdraw (approve+vault tx), credit draw/repay/collateral. Ledger-only: same-wallet moves, claim-link funding.
Remaining: gas fields only on /remittance/quote; FX, earn, credit, invoice quotes do not yet carry `gas` (FX has `estimatedGasUsd` already). Not added: sync 422 INSUFFICIENT_GAS pre-check: send() already runs advance() and the executor's own pre-sign check (inside the wallet lock, before signing, no broadcast) reverses cleanly; adding another check would risk reordering/idempotency semantics for no safety gain. Returned transfer shows status failed; feed shows INSUFFICIENT_GAS.
