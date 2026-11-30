# Neobank web security fixes, round 2 (status)

Principle: a web session may request approval ONLY for routes with a dedicated, reviewed summary builder fed by a STRICT parse of the body. Everything else is Telegram-only (403 `MINIAPP_ONLY`, no approval row).
State: IN PROGRESS (this file is updated as items land; see "Verified" at the bottom for what was actually run).

## Findings -> fix -> where -> verified

| R2 finding | Fix | Where | Verified |
|---|---|---|---|
| HIGH WYSIWYS break (decoy top-level `username` etc.) | strict (`z.strictObject` at every level) parse BEFORE hashing; unknown key anywhere -> 400 `UNKNOWN_FIELD`, nothing stored; hash = sha256(canonical(parsed)); re-submit re-parsed strictly | `services/bank/webApprovable.ts` (schemas), `middleware/bankWebApproval.ts` | (a) |
| HIGH summary omits destination / default-allow of every non-GET | `WEB_APPROVABLE` allow-list (4 routes); every other mutating route -> 403 `MINIAPP_ONLY` before any row exists | `middleware/bankWebPolicy.ts` (classifyForWeb), `bankWebApproval.ts` | (d) |
| MEDIUM amount/asset from client | amount + asset + decimals only from parsed `amountMinor`/`amount` and the server asset table of the verified-owned paying account; no max/all flags exist on approvable routes | `webApprovable.ts` | (b)(g) |
| MEDIUM prompt fatigue | DB-backed: <=3 pending (4th -> 429 `TOO_MANY_PENDING`, nothing auto-expired), <=6 / 10 min, <=30 / day (429 `APPROVAL_RATE_LIMITED`), identical pending (same method/path/hash/key) returns the existing approval | `services/bank/webApprovals.ts` `createOrReuseApproval` | (e) |
| LOW login code plaintext + any Mini App user can read/decline | `code_hash` = HMAC-SHA256(server key, code), constant-time compare, `code` column no longer written; `viewer_id` bound on first Mini App GET, another user -> 404 on GET/approve/decline | `routes/bankWebLogin.ts`, `routes/bank/approvals.ts`, schema + migration `0054` + `database/bank_ddl/web_approvals_r2.py` | (f) |
| LOW login works on api host | `BANK_WEB_HOSTS` allow-list (default `terminal.suwappu.bot`) on `/bank/web-login/*` (404 elsewhere) and on the web cookie branch (ignored elsewhere) | `lib/bankWebHost.ts`, `bankWebLogin.ts`, `middleware/bankAuth.ts`, `config/EnvService.ts` | (f) |
| stale "check the code matches" copy | bot + `LOGIN_WARN_*` copy rewritten (user TYPES the code) | `bot/handlers/bank.py`, `routes/bank/approvals.ts` | parse |
| new: sign-in notice | after successful login the bot messages "A browser just signed in ..." (failure never blocks) | `bankWebLogin.ts`, `approvalNotify.ts` | (f) |
| LOW `POST /payments/invoices` WEB_SAFE | stays allowed (creates a request to be PAID INTO the user's own account); now verifies `payeeAccountId` belongs to the owner and is rate limited (10/min/owner, in-memory per instance) | `bankWebApproval.ts` | (g) |
| R2 note: GET content (statements, ramps accounts, payroll payees, CSV) | per-route table below | `bankWebPolicy.ts` | see table |

## Web-approvable routes and per-field table

(filled in below as built)
