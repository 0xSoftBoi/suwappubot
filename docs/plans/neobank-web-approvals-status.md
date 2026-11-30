# Neobank web approvals (WP-B) status

Scope: section 2 of `neobank-web-version.md` + browser sign-in approved in Telegram. MONEY-PATH + SECURITY (custody).
State: IN PROGRESS (see "Done / remaining" at the bottom).

## Design as built

- Table `bank_web_approvals` (ids `apr_<192-bit base64url>`; login ids `wlg_...`). One row per approval; `kind` = `action` | `login`.
- `requireWebApproval(c)` (async) runs for `authSource==='web'`, non-GET, not WEB_SAFE (hook in `middleware/bankAuth.ts`):
  - no `X-Bank-Approval`: validate body with the route schema when known (POST /transfers, /fx/execute), store a pending approval (5 min), notify in Telegram, answer `202`. The handler never runs.
  - `X-Bank-Approval: <id>`: ONE conditional `UPDATE ... SET status='consumed' WHERE id AND owner AND status='approved' AND expires_at>now() AND method/path/body_hash/idempotency_key equal`. Exactly one row -> request continues to the NORMAL handler. Otherwise 403 with a specific code.
  - Replay of a `consumed` approval is allowed ONLY on routes with a verified replay gate (`REPLAY_GATES`: currently `POST /transfers`: a `bank_transfers` row must already exist for (owner, idempotency key); the transfer service then returns the original row for the same request hash and can never execute anew). Everywhere else: 403 `APPROVAL_USED`.
  - Idempotency key = body `idempotencyKey` or header `Idempotency-Key` (what the routes accept). Required (400) on routes known to take one (`KEYED_ROUTES`).
  - Limits: <= 5 pending actions per owner (oldest are expired), 20 creations / minute / owner (429).
- Decision endpoints are Mini App only (`bankAuth.source==='miniapp'`); web session gets 403 `APPROVAL_MINIAPP_ONLY` (also blocked in the hook, so a web session can never "approve an approval"). Conditional updates from `pending` only. Web session may `GET /approvals/:id` (status/summary only) and `POST /approvals/:id/cancel` (its own pending approval; status `cancelled`, final).
- Summary is built server side from the stored body + DB lookups (`services/bank/approvalSummary.ts`). Never client text.
- Telegram message: Bot API `sendMessage` from api-ts (`TELEGRAM_BOT_TOKEN` from EnvService, 5 s timeout; failure is logged and does not fail the 202). Button = URL `https://t.me/<bot>?start=approve_<id>`; the bot (`bot/handlers/bank.py`) replies with a web_app button opening `/bank/approve/<id>`. Bot username: env `TELEGRAM_BOT_USERNAME` (default `suwappubot`, same default as the Python settings). Message holds title + amount + masked recipient only.
- Expiry job `bank-web-approvals` (60 s): pending -> expired, prune rows older than 7 days. `GET /inbox` for Mini App viewers gets `pendingApprovals`.
- Part 2 (web login): public `POST /bank/web-login/start|complete`, `GET /bank/web-login/:loginId`; Mini App `GET /approvals/login/:loginId`, `POST .../approve|decline`. See below.

## API (mounted under `/webapp/bank` and `/bank/app`, except the public web-login at `/bank/web-login`)

```ts
type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired' | 'cancelled'
interface ApprovalSummary {
  title: string
  lines: { label: string; value: string }[]
  amount?: { minor: string; asset: string; decimals: number }
  risk: 'money' | 'config'
  requestedFrom: { ua: string; ipMasked: string; at: string /* ISO */ }
}
// 202 from any gated web request (no X-Bank-Approval header)
interface ApprovalRequired202 {
  approvalRequired: true; approvalId: string; expiresAt: string; summary: ApprovalSummary
  telegramDeepLink: string        // https://t.me/<bot>?start=approve_<id>
  notified: boolean               // false if the bot message could not be sent: show "Open Telegram" with the link
}
// 400 { error:'VALIDATION_ERROR'|..., fields } when the body fails the route schema; 429 RATE_LIMITED; 400 IDEMPOTENCY_KEY_REQUIRED
// 403 { success:false, error: code, error_code: code, message } with code in:
type ApprovalErrorCode = 'APPROVAL_NOT_APPROVED' | 'APPROVAL_EXPIRED' | 'APPROVAL_MISMATCH' | 'APPROVAL_USED' | 'APPROVAL_NOT_FOUND' | 'APPROVAL_MINIAPP_ONLY'
// Re-submit: same method/path/body/idempotency key + header `X-Bank-Approval: <approvalId>`.

// GET /approvals/:id   (owner-scoped; Mini App or the owning web session)   -> 200
interface ApprovalView { id: string; kind: 'action'|'login'; status: ApprovalStatus; expiresAt: string; decidedAt?: string; summary: ApprovalSummary }
// GET /approvals?status=pending  (Mini App only) -> { approvals: ApprovalView[] }
// POST /approvals/:id/approve | /decline (Mini App only)  -> { success:true, approval: ApprovalView }  (409 APPROVAL_NOT_PENDING if not pending/expired)
// POST /approvals/:id/cancel (owning web session or Mini App) -> { success:true, approval: ApprovalView }
// GET /inbox (Mini App) additionally returns pendingApprovals: ApprovalView[]
```
Part 2 types are added below once built.

## Done / remaining
- [ ] Part 1 (everything above)
- [ ] Part 2
