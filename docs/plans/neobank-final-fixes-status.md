# Neobank final money-review fixes: status

Source: `docs/plans/neobank-final-money-review.jsonl`. Updated as work lands.

| # | Finding | Fix | Where | Verified |
|---|---|---|---|---|
| 1 | MONEY-PATH stale-username claim binding | Bind telegram id only if exactly 1 row AND `users.username_verified_at` within 30 days (`USERNAME_FRESH_DAYS`). Else username-only link. 2+ rows still 409. Create response returns `boundRecipient` (display only). Column added (nullable), set wherever Python writes a Telegram username. | `BankRemittanceService.ts` (create path), `db/schema/users.ts`, `drizzle/0051_*.sql`, `database/db.py:_ensure_schema`, `bot/models/user.py`, `bot/handlers/start.py`, `api/main.py` | PENDING |
| 2 | Raw `failure_reason` to client | Inbox uses `classifyFailure`; bank-wide response scrubber + error-message call sites classified | `BankOverviewService.ts`, `routes/bank.ts`, services | PENDING |
| 3 | "No funds were lost" copy on REVERTED/EXPIRED/GAS | Truthful wording | `BankFeedService.ts` FAILURE_TEXT | PENDING |
| 4 | integrity route bypasses `run()` | Use `run` | `routes/bank/integrity.ts` | PENDING |
| 5 | `issuerName` impersonation | `issuerVerified` on public invoice | payments service/SDK/doc | PENDING |
