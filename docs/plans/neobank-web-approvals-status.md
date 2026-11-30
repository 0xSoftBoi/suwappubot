# Neobank web approvals (WP-B) status

Scope: section 2 of `neobank-web-version.md` + browser sign-in approved in Telegram. MONEY-PATH + SECURITY (custody).
State: Part 1 in progress (store, summary builder, migration, DDL written; hook, routes, notifier, bot link next). Nothing below is marked verified until listed under "Verified".

## Design as built

- Table `bank_web_approvals` (drizzle `db/schema/bankWebApprovals.ts`, migration `drizzle/0052_bank_web_approvals.sql`, Python DDL `database/bank_ddl/web_approvals.py`, auto-discovered). Ids `apr_<192-bit base64url>` (login: `wlg_...`). `body` is plain jsonb: no bank encryption-at-rest helper exists (only a privacy-specific one), the body holds only what the user typed.
- Store/transitions: `services/bank/webApprovals.ts`. Every transition is ONE conditional UPDATE; success = exactly one row. Summary builder: `services/bank/approvalSummary.ts` (server side only).
- `requireWebApproval(c)` (async, in `middleware/bankWebApproval.ts`, called from `bankAuth`) for `authSource==='web'`, non-GET, not WEB_SAFE:
  - No `X-Bank-Approval`: validate the body with the route's zod schema when known (POST /transfers, /fx/execute, /accounts), require an idempotency key on keyed routes (400 `IDEMPOTENCY_KEY_REQUIRED`), build summary, insert pending (5 min), notify, answer 202. Handler never runs. Limits: <= 5 pending actions per owner (oldest expired), 20 creations/min/owner (429).
  - `X-Bank-Approval: <id>`: ONE `UPDATE ... SET status='consumed' WHERE id AND owner AND status='approved' AND expires_at>now AND method AND path AND body_hash AND idempotency_key equal`. 1 row -> request goes to the NORMAL handler. 0 rows -> 403 with a specific code.
  - Idempotency key = body `idempotencyKey` else header `Idempotency-Key` (same precedence the routes use).
- Replay after a consumed approval: refused (403 `APPROVAL_USED`) EXCEPT on routes in `REPLAY_GATES` (today only `POST /transfers`). There the request passes only if a `bank_transfers` row already exists for (owner, idempotency key) AND method/path/body_hash/key equal the approval's. `BankTransferService.transfer` looks up (owner, key) before anything else, returns the original row for the same request hash (CONFLICT for different terms) and never debits again. If the first attempt never created a transfer (failed validation), the consumed approval is dead and the user must approve again.
- Decision endpoints are Mini App only (`bankAuth.source==='miniapp'`). A web session gets 403 `APPROVAL_MINIAPP_ONLY` (the hook also blocks it, so a web session can never create an approval to approve an approval). Owner-scoped: another user gets 404.
- Telegram message: api-ts calls Bot API `sendMessage` directly (`TELEGRAM_BOT_TOKEN` via EnvService, 5 s timeout, failure logged, never fails the 202). No notifier/outbox existed in api-ts for this. Text: title + amount + requester UA/masked IP, no addresses. One inline URL button `https://t.me/<bot>?start=approve_<id>`; `bot/handlers/bank.py` answers that with a web_app button to `/bank/approve/<id>` (`weblogin_<id>` -> `/bank/approve/login/<id>`). Bot username: env `TELEGRAM_BOT_USERNAME`, default `suwappubot`.
- Expiry job `bank-web-approvals` (60 s, `registerBankJob`): pending/approved past expiry -> expired; rows 7 days past expiry are deleted. `GET /inbox` for Mini App viewers adds `pendingApprovals`.

## API types (mount `/webapp/bank` and `/bank/app`; public web-login at `/bank/web-login`)

```ts
type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired' | 'cancelled'
interface ApprovalSummary {
  title: string
  lines: { label: string; value: string }[]
  amount?: { minor: string; asset: string; decimals: number }
  risk: 'money' | 'config'
  requestedFrom: { ua: string; ipMasked: string; at: string }
}
// HTTP 202 from any gated web request without X-Bank-Approval
interface ApprovalRequired202 {
  approvalRequired: true; approvalId: string; expiresAt: string; summary: ApprovalSummary
  telegramDeepLink: string; notified: boolean   // notified=false: show "Open Telegram" with the link
}
// Re-submit identical method/path/body/idempotency key with header `X-Bank-Approval: <approvalId>` once status==='approved'.
// 403 { success:false, error: C, error_code: C, message } with C in:
type ApprovalErrorCode = 'APPROVAL_NOT_APPROVED'|'APPROVAL_EXPIRED'|'APPROVAL_MISMATCH'|'APPROVAL_USED'|'APPROVAL_NOT_FOUND'|'APPROVAL_MINIAPP_ONLY'
interface ApprovalView { id: string; kind: 'action'|'login'; status: ApprovalStatus; expiresAt: string; decidedAt?: string; summary: ApprovalSummary; code?: string }
// GET  /approvals/:id            owner-scoped (Mini App, or the owning web session)   -> ApprovalView
// GET  /approvals?status=pending Mini App only                                          -> { approvals: ApprovalView[] }
// POST /approvals/:id/approve|decline  Mini App only  -> { success:true, approval: ApprovalView }; 409 APPROVAL_NOT_PENDING
// POST /approvals/:id/cancel     owning web session or Mini App -> { success:true, approval: ApprovalView }
// GET  /inbox (Mini App)         additionally { pendingApprovals: ApprovalView[] }
```

Part 2 (web login, TO BUILD; shapes fixed now):
```ts
// POST /bank/web-login/start (public, IP limited) -> sets cookie `suwappu_wl` (httponly, secure, SameSite=Lax, Path=/bank/web-login, 10 min)
interface WebLoginStart { loginId: string; code: string /*6 chars*/; deepLink: string; expiresAt: string }
// GET /bank/web-login/:loginId (public; status only; needs the same cookie)
interface WebLoginPoll { status: 'pending'|'approved'|'declined'|'expired'|'consumed'; expiresAt: string }
// POST /bank/web-login/complete { loginId } (cookie required) -> 200 { success:true, sessionExpiresAt: string } + Set-Cookie suwappu_auth (12h)
// 401/403 { error: 'LOGIN_BINDING_MISSING'|'LOGIN_NOT_APPROVED'|'LOGIN_EXPIRED'|'LOGIN_USED' }
// Mini App: GET /approvals/login/:loginId -> ApprovalView & { code, warning: string }; POST /approvals/login/:loginId/approve|decline
```

## Done / remaining
- [x] Drizzle schema + migration 0052 + Python DDL; store (`webApprovals.ts`); summary builder.
- [ ] Hook (create/consume), notifier, decision routes, inbox, bot `approve_` link, SDK types, WEB_SAFE table additions.
- [ ] Verify scenarios 1-6 live. [ ] Part 2 + scenario 7. [ ] Scenario 8, check:openapi, check:mcp, Python parse + black.

## Verified
(nothing yet)
