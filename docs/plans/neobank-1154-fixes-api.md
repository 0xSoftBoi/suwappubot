# PR #1154 reviewer findings - api-ts / database / bot (verify-then-fix)

Status as of last edit: code fixes landed and `bun run check`, `check:openapi`, `check:mcp` are green. Live verification is partly done (see end).
Paths are under /home/user/suwappubot/api-ts/src unless noted.

| id | verdict | sev | state | fix | file | verified how |
|---|---|---|---|---|---|---|
| C04 / D4743153233 | CONFIRMED | CORRECTNESS | FIXED | added `bank_feed`, `bank_resolve_recipient`, `bank_recent_recipients` cases to the dispatch switch | routes/mcp.ts:1968-1972 | script: all 25 BANK_TOOL_SPECS names have a case (none missing/extra); live /mcp tools/call on the local stack returned data for all three (agent key) |
| C06 | CONFIRMED | MONEY | FIXED | collateral lines now selected by loan-account wallet address + chain (join bank_accounts), not by the collateral group's account ids | services/bank/integrity.ts vaultAndCollateral | type-check; live reconcile run NOT yet completed (see below) |
| C07 | CONFIRMED | MONEY | FIXED | `select distinct` + `seen` set keyed (market_id, wallet): Morpho position read once | integrity.ts vaultAndCollateral | type-check; live run pending |
| C11 / D4743154223 | CONFIRMED | SECURITY | FIXED | `reason` for unknown state goes through `safeSyncReason` (fixed classified strings); raw last_error stays in DB | integrity.ts syncStatusForAccounts | type-check |
| C13 | CONFIRMED | MONEY | FIXED | `getOrCreateUser` takes `usernameVerified`; webapp login (HMAC-verified initData) passes true. New user: stamps `usernameVerifiedAt` when username non-empty. Existing user + non-empty username: updates username and stamp together. No username in init data: both untouched. This is identical to Python (bot/handlers/start.py:250-260, api/main.py:1747-1757), so no Python change | services/UserService.ts, routes/webapp.ts:~90 | type-check; live login not yet shown |
| C17 | CONFIRMED | SECURITY | FIXED | BankError `UPSTREAM` returns a fixed message; raw text is logged server-side only | routes/bank.ts run() | type-check |
| C08 | CONFIRMED | CORRECTNESS | FIXED | ledger snapshot is now read BEFORE pinning the block, so a settled ledger posting is always at/below the pinned block and later settlements are explained as flights | integrity.ts reconcileChain | reasoning + type-check |
| C09 | CONFIRMED | CORRECTNESS | FIXED | failed chains collected and the job throws after the loop, so `tracked` records outcome=error | integrity.ts runReconcileChainOnce | type-check |
| C10 | CONFIRMED | CORRECTNESS | FIXED | job throws when any invariant check errored (per-check error still recorded) | integrity.ts runLedgerInvariantsOnce | type-check |
| C30 | CONFIRMED | SECURITY | FIXED | claim recipient that is empty after stripping `@` and has no telegramId is rejected (VALIDATION) | services/bank/BankRemittanceService.ts ~line 243 | type-check |
| C34 | CONFIRMED | CORRECTNESS | FIXED | `big` is strict (throws on missing/malformed quantity), so the existing outer catch returns `sufficient: null` | services/bank/gasPreflight.ts | type-check |
| C35 | PARTLY CONFIRMED | MINOR | FIXED (heuristic) | revert text that mentions estimate/simulate/preflight/not-broadcast now classifies REJECTED (no fee claim); real on-chain "Transaction reverted on-chain" stays REVERTED. Exact wording of the wrapped estimateGas error was not found in api-ts, so the match is a heuristic | services/bank/failureText.ts:16 | type-check |
| C37 | CONFIRMED | SECURITY | FIXED | inline admin-key compare removed from the bank router; endpoint now uses `adminAuth` (see C38) | routes/bank/integrity.ts | type-check |
| C38 | CONFIRMED | SECURITY | FIXED | global report moved to `GET /admin/bank/integrity`, covered by `adminAuth` (lockout + audit) | routes/admin.ts | type-check |
| C39 | CONFIRMED | CORRECTNESS | FIXED | same move: no longer behind owner auth. Old `/ops/integrity` path removed (only docs referenced it) | routes/admin.ts, routes/bank/integrity.ts | type-check |
| C44 / D4743153836 | CONFIRMED | CORRECTNESS | FIXED | each source's rows sorted newest-first before the BATCH slice | services/bank/BankFeedService.ts ~341 | type-check |
| D4743154007 | FALSE-POSITIVE | n/a | no change | name is verified only when it equals the org's own stored name (case-insensitive); a different self-chosen name returns verified=false | services/bank/BankPaymentsService.ts:213-219 | code read |
| D4743153575 | NOT MINE | n/a | no change | terminal/ file owned by the UI agent | terminal/src/routes/bank/Send.tsx | not examined |

## Live verification
- Restarted api-ts once via restart.sh; health ok.
- MCP tools through the real /mcp endpoint with the seeded agent key: bank_feed (items returned), bank_resolve_recipient (@bob_b found), bank_recent_recipients (success, empty list: agent has no counterparties).
- Reconcile job run once on the live DB: 5 wallets, all in_sync, drift 0, unknown 0; states identical to before (EURC/USDC rows unchanged).
- WETH collateral line (cl_c56208e0...): the fork has no WETH-asset wallet group (only EURC/USDC groups), so collateral is added to no group's chain value, hence not counted twice. The count-exactly-once path (WETH group present) was NOT exercised live; covered only by code reading and type-check.
- Telegram login: POST /webapp/telegram/auth with signed initData including username alice_a set users.id=1 `username_verified_at` = 2026-11-30 18:11:25 (was NULL). initData without a username leaves it untouched (as in Python).
- `scripts/check_env_schema.py`: see final reply. No Python files changed, so parse/black not applicable.
- Note: I ran `git stash`/`git stash pop` once to compare check:mcp against base; it briefly touched the UI agent's terminal/ working files and restored them cleanly.
