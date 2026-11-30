# Neobank web security fixes, round 2 (status)

Principle: a web session may request approval ONLY for routes with a dedicated, reviewed summary builder fed by a STRICT parse of the body. Everything else is Telegram-only (403 `MINIAPP_ONLY`, no approval row).

STATE (honest, nothing below is verified on the live stack yet; no restart of api-ts has been done this round):

| Item | State | What exists in the tree right now |
|---|---|---|
| 1 WEB_APPROVABLE allow-list | NOT STARTED in code | design fixed (below) |
| 2 strict parse before hashing | NOT STARTED in code | design fixed |
| 3 faithful summary builders | PARTLY | `services/bank/approvalSummary.ts`: generic builder REMOVED, `ApprovalSummary` extended (`to`, `fromAccount`, `binding`), `shortAddress` (first6...last6), `notificationText` uses them. `bun run check` is RED until `bankWebApproval.ts` stops importing the removed builder (next step) |
| 4 prompt-fatigue limits | NOT STARTED (index `ix_bank_web_approvals_created` + migration exist) | |
| 5 web-login hardening | PARTLY | done: `BANK_WEB_HOSTS` env (default `terminal.suwappu.bot`), `lib/bankWebHost.ts` (Host header only), web cookie ignored off-host in `middleware/bankAuth.ts`; columns `code_hash`, `viewer_id` in schema + `drizzle/0054_bank_web_approvals_r2.sql` + journal + `database/bank_ddl/web_approvals_r2.py`. NOT done: `/bank/web-login/*` 404 off-host, HMAC code hash + constant-time compare, viewer binding, bot "signed in" message, copy fixes |
| 6 invoices create | NOT STARTED | |
| 7 GET content masking | NOT STARTED | |

## Design decisions (to be implemented in this order)

- `WEB_APPROVABLE` (in `middleware/bankWebPolicy.ts`, classified BEFORE CSRF/approval so no row is created): `POST /transfers`, `POST /remittance/send` (recipient kind `user`|`address` only), `POST /fx/execute`, `POST /payments/invoices/pay`. Every other non-GET not in `WEB_SAFE` -> 403 `MINIAPP_ONLY`.
- Strict schemas (`z.strictObject` at every level) live in `services/bank/webApprovable.ts`; unknown key anywhere -> 400 `UNKNOWN_FIELD`; hash = sha256(canonicalJson(PARSED object)); re-submit is strictly re-parsed.
- Recipient resolution at approval time is stored as `summary.binding` and re-checked at execution (409 `APPROVAL_CHANGED`).

## Telegram-only (Mini App only) mutating routes for web sessions

Everything not listed as approvable or WEB_SAFE, notably: payroll (all), org/business (all), escrows, streams, agents/pay, agents/*, credit/*, cards/*, ramps offramp/external-accounts/virtual accounts, `remittance/send` with `recipient.kind` `claim` or `payout`, remittance cancel/claim, earn deposit/withdraw/settings (not built), accounts open/change, platform/*, privacy/*, developers, `/web-sessions*`, KYC, any DELETE/PUT/PATCH.

## Per-route field table

Not built yet (will be filled when `webApprovable.ts` lands).
