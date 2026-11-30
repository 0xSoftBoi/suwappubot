# Neobank data endpoints: security-review fixes (status)

Source: `docs/plans/neobank-data-security-review.jsonl` + "design calls" in `neobank-data-live-run.md`. Paths relative to `api-ts/`.
Verification column is filled in as each item lands (see bottom for the live-run result).

| # | Finding | Fix | Where | Verified |
|---|---|---|---|---|
| 3 MONEY-PATH | Inbox claim links matched on mutable username; claim route accepted `telegramId OR username` | Inbox lists only `claimFor.telegramId == caller tg id`. At link creation a `@username` is resolved to the immutable telegram id and stored (ambiguous username -> 409). Claim: if the link has a telegram id, ONLY that id redeems (username is a display hint). Username-only links (recipient unregistered at creation, nothing to capture) keep the old username rule (not loosened) | `src/services/bank/BankRemittanceService.ts` (create ~L213, claim ~L273); `BankOverviewService.ts` `claimsIncoming` | pending |
| 1 | resolve: numeric telegram-id reverse lookup, leaks internal id / first name | pending | `BankFeedService.ts` resolveRecipient | pending |
| 5 | summary total counted escrow/claim sub-accounts | pending | `BankOverviewService.ts` | pending |
| 4 | summary N+1 holds, no rate limit, rounding | pending | | pending |
| 8 | DB errors leak SQL | pending | | pending |
| 7 | feed cursor skips failed sources, unindexed fee lookup, unbounded yield | pending | | pending |
| 2 | MCP resolve shares one IP bucket | pending | | pending |
| 6 | payroll "ready to execute" while draft | pending | | pending |
| 9 | non-concurrent index build | pending | | pending |
