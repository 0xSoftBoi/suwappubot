## CHANGED (PR #1159 api fixes) - see neobank-1159-fixes-api.md
- `/bank/web-login/*`: separate limits. start 10/min per real IP + 120/min GLOBAL -> 429 `LOGIN_BUSY` (or `RATE_LIMITED`); status poll 120/min per loginId+binding cookie; complete 30/min per loginId+binding cookie. UI: on 429 from poll/complete keep retrying (Retry in a few seconds); do not treat as final.
- Invoice pay: the approval binds the exact amount due at approval; if the invoice's amount due / state differs at execution -> 409 `APPROVAL_CHANGED` (request a new approval). Execution debits exactly the approved amount.
- `POST /payments/invoices/:id/publish` is now allowed from a web session for the user's OWN invoice (draft/open); other user's invoice -> 403 `FORBIDDEN`. accept/void stay Telegram-only.
- `POST /fx/execute` and `POST /transfers` reject escrow/pool/`remit:`/`escrow:`/`earn:` destination accounts server-side (400 `VALIDATION`); the web approval builders refuse them too (404).
- Telegram proof replay fingerprint is canonical (hash+auth_date+user): the same init data re-encoded -> 409 `INITDATA_REPLAY`.

## CHANGED (security round 2) - UI contract (verified on the local live stack; see neobank-web-security-fixes2-status.md)

```ts
// Web sessions may request approval ONLY for these 4 routes (everything else is Telegram-only):
//   POST /transfers (toAccountId own|user-owned, or toExternal.address)    POST /remittance/send (recipient.kind 'user'|'address' only)
//   POST /fx/execute                                                        POST /payments/invoices/pay
// Any other non-GET route that is not WEB_SAFE (incl. remittance/send kind 'claim'|'payout', payroll, org, escrow, streams, agents, credit, cards, ramps cash-out...):
//   403 { error:'MINIAPP_ONLY', message:'Open this in Telegram' }  (no approval row is created)
// Body is parsed STRICTLY (no unknown keys at any depth): 400 { error:'UNKNOWN_FIELD', error_code:'UNKNOWN_FIELD', fields: Record<string,string> }; nothing stored.
// Rate / fatigue limits per owner: 429 { error_code:'TOO_MANY_PENDING' } (>3 pending, nothing auto-expired) | 429 { error_code:'APPROVAL_RATE_LIMITED' } (>6 / 10 min, >30 / day).
// Identical pending request (same method+path+body hash+idempotency key) returns the EXISTING approval: 202 { ..., reused: true }.
// Re-check at execution: 409 { error_code:'APPROVAL_CHANGED' } if a resolved recipient / invoice changed since the approval was created.
interface ApprovalSummary {            // shape change: three OPTIONAL fields added; `lines` keep label/value strings
  title: string; lines: { label: string; value: string }[]
  amount?: { minor: string; asset: string; decimals: number }
  risk: 'money' | 'config'
  to?: { kind: 'user'|'address'|'own_account'|'account'|'invoice'; display: string; telegram: string; chain?: string }
  fromAccount?: string                 // server-side name of the paying account
  binding?: string                     // opaque
  requestedFrom: { ua: string; ipMasked: string; at: string }
}
// Mini App view shows the FULL address in `lines` ('To address'); the Telegram message shows first6...last6.
// Web login: /bank/web-login/* answers 404 when the request Host is not in BANK_WEB_HOSTS (default terminal.suwappu.bot); the web cookie is ignored off-host.
// Memo line label changes to 'Memo (written in the browser, shown as typed)'.
```

---

## CHANGED (security round) - UI contract (supersedes the Part 2 text below where they differ)

Status: decided; server implementation in progress (see neobank-web-security-fixes-status.md). Build against these types.

```ts
// Web session credential: cookie `suwappu_bank_web` (HttpOnly, Secure, SameSite=Strict, host-only, Path=/bank, 12h). `suwappu_auth` is NO LONGER used
// or set by the bank; a generic Telegram-widget login does NOT open the bank. Only same-origin /bank/app/* + /bank/web-login/* (cookie is not sent to /webapp/bank).
// Any bank web request without a live session: 401 { error: 'UNAUTHENTICATED'|'INVALID_SESSION'|'SESSION_EXPIRED'|'SESSION_REVOKED', loginRequired: true }.

// POST /bank/web-login/start: code is now 8 chars, shown XXXX-XXXX (alphabet has no 0/O/1/I/L). Binding cookie `suwappu_wl` is now SameSite=Strict.
interface WebLoginStart { loginId: string; code: string /* 'XXXX-XXXX' */; deepLink: string; expiresAt: string }
interface WebLoginPoll { status: 'pending'|'approved'|'declined'|'expired'|'consumed'; expiresAt: string; locked?: true /* declined because 5 wrong codes */ }
// POST /bank/web-login/complete -> { success:true, sessionExpiresAt } + Set-Cookie suwappu_bank_web. Extra error: 403 LOGIN_CODE_LOCKED.

// Mini App. The code is NEVER returned. The approver TYPES the code shown in the browser (spaces/dash/case ignored).
type ApprovalWarningKey = 'LOGIN_WARN_TYPE_CODE'|'LOGIN_WARN_ONLY_IF_STARTED'|'LOGIN_WARN_READ_ACCESS'|'LOGIN_WARN_MONEY_NEEDS_APPROVAL'|'LOGIN_WARN_NEVER_SHARE'
// GET /approvals/login/:loginId -> ApprovalView & { attemptsLeft: number; warnings: { key: ApprovalWarningKey; text: string }[]; warning: string } (no `code`; summary has no Code line)
// POST /approvals/login/:loginId/approve  body { code: string }   -> { success:true, approval: ApprovalView }
//   400 LOGIN_CODE_INVALID { attemptsLeft: number }   403 LOGIN_CODE_LOCKED (5 wrong: login dead, status 'declined')   429 RATE_LIMITED   409 APPROVAL_NOT_PENDING
// POST /approvals/login/:loginId/decline  (no body needed)
// ApprovalView.code is REMOVED; login views carry attemptsLeft?: number.

// Fresh proof for BOTH kinds (login and action) approve/decline: Telegram init data auth_date must be <= 60 s old, and one init data can decide only ONE approval.
//   403 INITDATA_STALE  (re-open the Mini App from the deep link / bot button)      409 INITDATA_REPLAY
// Approval requests no longer store the request body (hash + summary only). Resubmit flow (X-Bank-Approval) is unchanged: the client resends the same body.
// 400 REQUEST_TOO_LONG for path+query > 400 chars or idempotency key > 160 chars (instead of a silent truncation).

// New: 403 { error: 'MINIAPP_ONLY', message: 'Open this in Telegram' } for a web session on any route it must not reach, any method
// (compliance export, card reveal, /platform/*, claim-link routes, KYC, /web-sessions, and any GET not on the reviewed list). Show an "Open in Telegram" state.
// Mini App only (web gets 403 MINIAPP_ONLY):
interface WebSessionView { id: string; createdAt: string; lastSeenAt: string; expiresAt: string; ua: string | null; ipMasked: string | null }
// GET  /web-sessions                 -> { success:true, sessions: WebSessionView[] }   (active only; max 5 per user, oldest auto-revoked)
// POST /web-sessions/:id/revoke      -> { success:true, revoked: boolean }
// POST /web-sessions/revoke-all      -> { success:true, revoked: number }
// POST /session/logout now revokes the server-side session (then the cookie is useless); revocation is immediate on the same instance, <= 15 s elsewhere.
// GET /session (web) additionally returns sessionId: string.
```

---

# Neobank web approvals (WP-B) status

Scope: section 2 of `neobank-web-version.md` + browser sign-in approved in Telegram. MONEY-PATH + SECURITY (custody).
State: Parts 1 and 2 built and verified on the local live stack (see Verified). `bun run check`, `check:openapi` green; `check:mcp` prints its informational list (near_resolve_asset, perps_markets), unrelated.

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

Part 2 (web login, built):
```ts
// POST /bank/web-login/start (public, IP limited) -> sets cookie `suwappu_wl` (httponly, secure, SameSite=Lax, Path=/bank/web-login, 10 min)
interface WebLoginStart { loginId: string; code: string /*6 chars*/; deepLink: string; expiresAt: string }
// GET /bank/web-login/:loginId (public; status only; needs the same cookie)
interface WebLoginPoll { status: 'pending'|'approved'|'declined'|'expired'|'consumed'; expiresAt: string }
// POST /bank/web-login/complete { loginId } (cookie required) -> 200 { success:true, sessionExpiresAt: string } + Set-Cookie suwappu_auth (12h)
// 401/403 { error: 'LOGIN_BINDING_MISSING'|'LOGIN_NOT_APPROVED'|'LOGIN_EXPIRED'|'LOGIN_USED' }
// Mini App: GET /approvals/login/:loginId -> ApprovalView & { code, warning: string }; POST /approvals/login/:loginId/approve|decline
```

Public routes (unauthenticated, outside bankAuth, listed in `PUBLIC_UNAUTHENTICATED` in `middleware/bankWebApproval.ts`): POST /bank/web-login/start (IP limit 30/min + 10 pending/IP; grants nothing until approved), GET /bank/web-login/:loginId (status only, binding cookie required else 404), POST /bank/web-login/complete (binding cookie + approved + unexpired + unconsumed in one atomic UPDATE). Session minted = Python's claims (address, walletAddress, user_id, userId, src:'telegram', iat, exp) + `amr:'bot_approval'`, HS256 JWT_SECRET, cookie `suwappu_auth` HttpOnly Secure SameSite=Lax Path=/ (+SESSION_COOKIE_DOMAIN), 12h. Browser-binding cookie `suwappu_wl` (Path=/bank/web-login, 5 min, only its sha256 stored). The Mini App login view carries a `warning` string (check the code; approving signs a browser in with read access; money still needs per-action approval). The edge (terminal nginx / CF worker) must route `/bank/web-login/*` to api-ts.

SDK types: `packages/sdk/src/types.ts` (BankApproval*, BankWebLogin*).

## Done / remaining
- [x] Part 1 and Part 2 as described; bot deep links `approve_` / `weblogin_` in `bot/handlers/bank.py` (parse + black clean); migration 0052 + Python DDL `web_approvals.py`; expiry job.
- Remaining / limits: replay of a consumed approval works only for POST /transfers (other routes: 403 APPROVAL_USED; their idempotency layers were not audited for gate use). Route schema pre-validation only for /transfers, /fx/execute, /accounts. Summary builder is generic + account/recipient lookups (no per-family fee quotes). Telegram message not exercised against the real Bot API (local token is a throwaway: `notified:false` locally). Mini App UI routes `/bank/approve/<id>` and `/bank/approve/login/<id>` are for the UI agent. `/inbox` approvals overlay is only for Mini App viewers.

## Verified (local live stack, scripts s1.ts / s2.ts in the scratchpad live dir)
1 web POST /transfers 1 USDC A->B: 202 + approval, ledger entries 140 -> 140. 2 re-submit while pending: 403 APPROVAL_NOT_APPROVED, unchanged. 3 A approves with Mini App init data, re-submit: 200, transfer returned, entries +2. 4 replay same key: same transfer, entries unchanged; same approval with different amount: 403 APPROVAL_MISMATCH; consumed approval + new key: 403; different amount: 403. 5 B approve/GET A's approval: 404; web session approve: 403 APPROVAL_MINIAPP_ONLY. 6 decline then re-submit: 403, approve-after-decline 409; expiry (SQL) -> 403 APPROVAL_EXPIRED. Garbage body 400, missing key 400, cancel 200, inbox `pendingApprovals`, Mini App transfer unchanged. 7 web-login start/poll/approve/complete: session cookie works on GET /bank/app/summary and /session; no/wrong/other cookie refused; second complete LOGIN_USED; declined and expired refused. 8 check.ts summary/inbox/feed 113 PASS 0 FAIL; resolve 18 PASS 0 FAIL (run separately).
