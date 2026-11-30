# Neobank data endpoints: security-review fixes (status)

Source: `docs/plans/neobank-data-security-review.jsonl` + "design calls" in `neobank-data-live-run.md`. Paths relative to `api-ts/`.
State legend: DONE (code edited, not yet type-checked/live-verified unless stated), REMAINING.

## Claim-route answer (item 3, MONEY-PATH)

Before the fix: YES, a new holder of a recycled username could take funds bound to the old holder.
- `src/services/bank/BankRemittanceService.ts` claim, old L263: `ok = (claimFor.telegramId matches) || (claimFor.username matches current users.username)`. The OR meant a link that stored a telegram id AND a username was still redeemable by anyone who now holds that username.
- Create, old L213: a `@username`-only claim link stored only the username (no id captured), so it was bound to the mutable handle.
- Inbox, old `BankOverviewService.ts` L434, listed links by the same username OR.

After the fix (DONE): create resolves the username to the immutable telegram id and stores both (ambiguous username -> 409); claim (~L273) lets ONLY the stored telegram id redeem when one exists; inbox lists only telegram-id matches. Residual (not loosened): a link whose username had no Suwappu user at creation has no id to capture and keeps the username rule; links created before this fix that stored only a username stay username-claimable.

## Items

| # | Finding | Fix | Where | State |
|---|---|---|---|---|
| 3 MONEY-PATH | recycled-username claim | see above | `BankRemittanceService.ts` (~L213-221, ~L273); `BankOverviewService.ts` `claimsIncoming` | DONE (check pending) |
| 8 | DB errors leak SQL | `bankDb` logs detail with correlation id and returns `BankError('DB','Internal error',{correlationId})`; route `run` renders `INTERNAL` + `correlation_id`; new `RATE_LIMITED` (429) code | `services/bank/db.ts`, `errors.ts`, `routes/bank.ts` (run) | DONE (check pending); `/summary` reason text REMAINING |
| 1 | resolve: numeric telegram-id lookup, leaks internal id | REMAINING | `BankFeedService.ts` resolveRecipient | REMAINING |
| 5 | summary total counted escrow/claim accounts | REMAINING | `BankOverviewService.ts` | REMAINING |
| 4 | summary N+1 holds, no rate limit, rounding | REMAINING | `BankOverviewService.ts`, `ownerRateLimit.ts` (new) | REMAINING |
| 7 | feed cursor skips failed sources, unindexed fee lookup, unbounded yield | REMAINING | `BankFeedService.ts`, `drizzle/0048` | REMAINING |
| 2 | MCP resolve shares one IP bucket | REMAINING | `routes/mcp.ts` | REMAINING |
| 6 | payroll "ready to execute" while draft | REMAINING | `BankOverviewService.ts` payrollFunding | REMAINING |
| 9 | non-concurrent index build | REMAINING | `drizzle/0048_bank_feed_idx.sql`, `database/bank_ddl/feed_idx.py` | REMAINING |
| extra | `/summary` freshness real on-chain status via `syncStatusForAccounts` (integrity.ts) | REMAINING (do last) | `BankOverviewService.ts` | REMAINING |

Shared-store limiter note: `RedisService` has only get/set/del (no atomic INCR, no-op when Redis is unset), so the owner limiter stays in-memory per instance (documented).
