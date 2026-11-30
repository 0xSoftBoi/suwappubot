# Neobank truth checks: status

## Design
1. Unit = (wallet address lowercased, chain, asset). Ledger side = SUM(balance_minor) of all non-closed bank_accounts with that address+chain+asset (read in the same pass as the chain read).
2. Chain side = ERC-20 `balanceOf` at ONE pinned block per chain per run (block read first, `eth_call`s use that block tag, batched JSON-RPC, concurrency-bounded, timeout + retry) + ERC-4626 `convertToAssets(shares+pledged)` for earn positions in the group + Morpho collateral posted (same as `reconcileAccount`).
3. `delta = onchain - unrealizedYield - ledger`; unrealizedYield = max(0, vaultValue - savings principal): reported, never alarmed.
4. In-flight: `in_flight_out` = pending/submitted transfers debiting a group account (ledger already debited at submit, chain not yet); `in_flight_in` = pending/submitted transfers crediting a group account from outside the group.
5. Status: `in_sync` delta=0; `settling` delta != 0 and -in_flight_in <= delta <= in_flight_out + in_flight_in; `drift` otherwise; `unknown` on RPC failure/unsupported chain (Solana, Tempo: marked unknown with reason; no existing batched reader).
6. Drift is confirmed (alert) only after 2 consecutive drift runs (`consecutive_drift_count >= 2`); settling/unknown never alert, but a wallet unknown > 1h is a warning.
7. Invariants (job `ledger-invariants`): transfer entries net zero per asset; account balance = sum of entries; no negative balance on kinds that forbid it; holds <= balance (via registered hold providers); stuck non-terminal transfers beyond SLA; duplicate idempotency key with differing request hash; orphan entries. Each result stored with count + sample ids.
8. Alerts: table `bank_integrity_alerts` (dedupe by key, auto-resolve when clean, structured log on raise/resolve). Stale job (no success in 3x interval) raises `job_stale:<name>` from the `integrity-watchdog` job and live in `/ops/integrity`.
9. Read-only: nothing here writes ledger tables or moves funds. Writes only to bank_reconcile_state/runs, bank_invariant_results, bank_integrity_alerts.
10. API: `GET /integrity` owner-scoped (per-account status + age, caller's own figures only). `GET /ops/integrity` gated by `X-Admin-Key` (the existing `/ops/alerts` is owner-scoped only and unsuitable for global totals).
11. Export `syncStatusForAccounts(accountIds)` from `services/bank/integrity.ts`.

## Done
- (updating below)

## Remaining
- everything
