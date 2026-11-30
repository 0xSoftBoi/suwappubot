# Claim links to @username: live-init-data rule (MONEY-PATH, R3 fix)

## Rule (10 lines)
1. CREATE to `@U`: never bind a Telegram id from the cached `users.username`. Store normalised `U` (lowercase, no `@`) as `metadata.claimFor.username`.
2. `boundRecipient = { bound: true, basis: 'telegram_username', handle: '@u', displayName?, displayNameIsHint?: true }`; displayName only if exactly one cached row matches and is fresh (<= 7 days).
3. An explicit immutable `telegramId` in the recipient (picker) still binds to that id (`basis: 'telegram_id'`).
4. CLAIM, username-bound (new or legacy username-only): the `user.username` inside THIS request's verified init data, normalised, must equal the link username. Never the cache.
5. No username in init data -> `CLAIM_USERNAME_REQUIRED`; different username -> `CLAIM_USERNAME_MISMATCH`; id-bound mismatch -> `FORBIDDEN` (unchanged).
6. Agent/API-key callers (no init data) cannot claim username-bound links -> `CLAIM_TELEGRAM_REQUIRED`.
7. Inbox lists a username-bound link only when the live init-data username matches (plus id-bound as before).
8. Claim preview returns `eligible` + `reason` for the viewer; bound username is not added to the preview.
9. Cache hygiene (api-ts + Python): verified login with username U clears U (case-insensitive) from every other row in one transaction; verified login without username clears the caller's own username + stamp.
10. `USERNAME_FRESH_DAYS` 30 -> 7 (display hint only). Init-data max age: 300 s (TelegramAuthService).

## Status
Done: api-ts service/route/inbox/errors (BankRemittanceService.ts, routes/bank/remittance.ts, routes/bank/overview.ts, BankOverviewService.ts, errors.ts); UserService hygiene; Python hygiene (bot/handlers/start.py, api/main.py); SDK types; bun run check + check:openapi OK; black OK.
Live (local stack): (a) C claims @carol_c link 200; (b) T cached carol_c but init username mallory/none/agent key -> 403 CLAIM_USERNAME_MISMATCH / CLAIM_USERNAME_REQUIRED / CLAIM_TELEGRAM_REQUIRED, ledger entries 108 -> 108; (c) @Carol_C/CAROL_C/carol_c variants all claim 200; (d) login clears username from throwaway row, no-username login clears own; (e) cancel refunds (balance restored).
Remaining: check:mcp reports near_resolve_asset/perps_markets missing Zod schemas (unrelated to this change); terminal UI to code against the new basis/codes.
