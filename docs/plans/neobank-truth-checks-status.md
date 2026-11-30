# Neobank truth checks: status

## Design
1. Unit = (wallet address lowercased, chain, asset). Ledger side = SUM(balance_minor) of all non-closed bank_accounts with that address+chain+asset (read in the same pass as the chain read).
2. Chain side = ERC-20 `balanceOf` at ONE pinned block per chain per run (block read first, `eth_call`s use that block tag, batched JSON-RPC, concurrency-bounded, timeout + retry) + ERC-4626 `convertToAssets(shares+pledged)` for earn positions in the group + Morpho collateral posted (same as `reconcileAccount`).
3. `delta = onchain - unrealizedYield - ledger`; unrealizedYield = max(0, vaultValue - savings principal): reported, never alarmed.
4. In-flight: `in_flight_out` = pending/submitted transfers debiting a group account (ledger already debited at submit, chain not yet); `in_flight_in` = pending/submitted transfers crediting a group account from outside the group.
5. Status: `in_sync` delta=0; `settling` delta != 0 and -in_flight_in <= delta <= in_flight_out + in_flight_in; `drift` otherwise; `unknown` on RPC failure/unsupported chain (Solana, Tempo: marked unknown with reason; no existing batched reader).
6. Drift is confirmed (alert) only after 2 consecutive drift runs (`consecutive_drift_count >= 2`); settling/unknown never alert (unknown keeps the drift counter and any open alert; it is visible in `/ops/integrity` totals).
7. Invariants (job `ledger-invariants`): transfer entries net zero per asset; account balance = sum of entries; no negative balance on kinds that forbid it; holds <= balance (via registered hold providers); stuck non-terminal transfers beyond SLA; duplicate idempotency key with differing request hash; orphan entries. Each result stored with count + sample ids.
8. Alerts: table `bank_integrity_alerts` (dedupe by key, auto-resolve when clean, structured log on raise/resolve). Stale job (no success in 3x interval) raises `job_stale:<name>` from the `integrity-watchdog` job and live in `/ops/integrity`.
9. Read-only: nothing here writes ledger tables or moves funds. Writes only to bank_reconcile_state/runs, bank_invariant_results, bank_integrity_alerts.
10. API: `GET /integrity` owner-scoped (per-account status + age, caller's own figures only). `GET /ops/integrity` gated by `X-Admin-Key` (the existing `/ops/alerts` is owner-scoped only and unsuitable for global totals).
11. Export `syncStatusForAccounts(accountIds)` from `services/bank/integrity.ts`.

## Done
- Schema `db/schema/bankIntegrity.ts`, `drizzle/0049_bank_integrity.sql` (+ journal), `database/bank_ddl/integrity.py` (parses, black clean). Extra table `bank_integrity_alerts` for dedupe/auto-resolve; run history holds both jobs (`job` column), pruned to 500/job.
- `services/bank/integrity.ts`: jobs `reconcile-chain` (120s), `ledger-invariants` (300s), `integrity-watchdog` (300s); `syncStatusForAccounts`; read fns. Registered via one import in `reconciler.ts`.
- Routes `routes/bank/integrity.ts` (`GET /integrity`, `GET /ops/integrity` with X-Admin-Key), registered in `routes/bank/index.ts`. SDK: `bank.ops.integrity()` + types in `packages/sdk/src/bank.ts`.
- `bun run check` green; `check:openapi` green; `check:mcp` fails on pre-existing unrelated tools (near_*, perps_markets).
- Live: migration applied to suwappu_data_live; both jobs run (2x reconcile, 1x invariants): 5 wallets, 4 in_sync, 1 settling (delta 1 USDC, block 64326126), 0 drift; 7/7 invariants 0 violations; one wallet shows 19 minor units unrealized vault yield (reported, not alarmed).

## Remaining / caveats
- Solana and Tempo wallets are marked `unknown` with reason (no batched reader).
- Watchdog uses default intervals (ignores BANK_JOB_INTERVALS overrides); never-run jobs are not flagged stale.
- `/ops/integrity` reads ADMIN_API_KEY from process.env (not EnvService) and sits under the bank app's owner auth, so callers need both; confirm mount before relying on it.
- Entries/balance invariants scan full tables: add indexes/sampling if the ledger grows large. Holds check scans max 2000 accounts per run.
- Summary endpoint integration (`syncStatusForAccounts`) left to the other agent.

## CHANGED: exact settling (replaces the amount band)
- `classify()` no longer uses `-inn <= delta <= out+inn`. Per in-flight transfer, receipts are fetched (batched `eth_getTransactionReceipt`, mined only if at/below the pinned block) and each transfer's effect on `delta = onchain - ledger` is computed: inbound mined+success = +amount (ledger credit deferred); outbound with submit-phase ledger debit and not yet mined = +amount (ledger ahead of chain), mined = 0; no hash / not mined / reverted (anomaly, noted in `last_error`) = 0. `settling` iff `delta == Σ explained` exactly and Σ != 0; delta == Σ == 0 is `in_sync`; anything else `drift` (2-run rule for the alert unchanged).
- Any explaining row past the `stuck_transfers` SLA gives `settling_overdue` (warn alert `overdue:<wallet>|chain|asset`). Receipt RPC failure => `unknown` + last_error.
- `bank_reconcile_state` gains `explained_minor`, `unexplained_minor`, `explained_transfer_ids` and `status` widened to varchar(24): drizzle `0050_bank_reconcile_exact.sql` (+journal), `database/bank_ddl/integrity.py` (additive/idempotent), applied to `suwappu_data_live`.
- Live: Bob's wallet 0x73c7... `settling_overdue`, delta 3,000,000 == explained 3,000,000 (the two seeded mined-but-unconfirmed transfers + a third mined internal transfer created later by UI driving), unexplained 0; wallet C `drift` delta -1, explained 0, unexplained -1 (alert still open). A's wallet in_sync (its outbound is mined).
- `bun run check`, `check:openapi` green.
