# Neobank web auth (WP-A) — status

Scope: section 1 of `neobank-web-version.md` + the approvals hook (`requireWebApproval`, deny-by-default). Approvals themselves are WP-B.
Last updated: 2026-11-30. State: implemented, verified on the local live stack (see "Verification").

## Design as implemented

- `api-ts/src/middleware/bankAuth.ts` replaces `telegramAuth()` on `bankWebappRoutes` (mounted at `/webapp/bank/*` and `/bank/app/*`). The agent mount (`/v1/agent/bank`) is untouched.
- Order of evaluation:
  1. `X-Telegram-Init-Data` present: run the unchanged `telegramAuth()`. Valid: `authSource='miniapp'`, `c.get('telegramUser')` set exactly as before. Invalid: 401 as before (it does NOT fall through to the cookie).
  2. Otherwise the `suwappu_auth` COOKIE only (an `Authorization: Bearer` header is ignored by the bank). The JWT is verified with `verifyAuthJwt` (HS256 pinned, `purpose` tokens rejected), must have `src === 'telegram'` exactly (siwe, passkey, google/oauth, weak, missing: 401 `INVALID_SESSION`), integer `userId`, numeric `iat` and `exp`. The `userId` must resolve to a real `users` row with a `telegram_id` (same `users.id` flexAuth resolves). Then `authSource='web'`.
  3. Neither: JSON 401 `{error:'UNAUTHENTICATED', loginRequired:true}` (falls to the dev bypass inside `telegramAuth()` only when NODE_ENV=development and DEV_AUTH_ENABLED=true, as before).
- Context: `c.get('bankAuth') = {source, userId?, iat?, exp?, sessionExpiresAt?, displayName?, handle?}`; `telegramUser` is set ONLY for miniapp. For web there is no init data anywhere: the inbox claim filter reads `telegramUser?.username` (null for web: no username-bound claim items, no cached-username fallback) and `remittance` claim eligibility now gets viewer `{via:'web'}` which `claimEligibility` refuses for username-bound links with `CLAIM_TELEGRAM_REQUIRED` (previously the web viewer would have been `{via:'telegram', username:null}` = `CLAIM_USERNAME_REQUIRED`; telegram-id-bound links would NOT have been refused by eligibility, hence the explicit viewer). Claim POST is also denied by the approval hook.
- Web hardening (only when `source==='web'`): session age is `now - iat > 12h` -> 401 `SESSION_EXPIRED` (also `iat` in the future by more than 60s -> 401); every non-GET/HEAD/OPTIONS needs `Origin` present and in `ALLOWED_ORIGINS` (same function as CORS, `isCorsOriginAllowed`; localhost only when NODE_ENV != production) AND `X-Suwappu-Web: 1`, else 403 `CSRF`; every response carries `Cache-Control: no-store`. `X-Suwappu-Web` added to CORS `allowHeaders`.
- Approvals hook: `api-ts/src/middleware/bankWebApproval.ts` exports `WEB_SAFE` and `requireWebApproval(c)`. Called from `bankAuth` after the CSRF checks for web + non-GET. Not in `WEB_SAFE`: 403 `{error:'WEB_APPROVAL_REQUIRED', message:'Approve this in Telegram'}`. Matching is exact method + exact mount-relative path (no params in any safe entry). WP-B replaces the body of `requireWebApproval`.
- `GET /session` -> `{source, user:{displayName, handle?}, approvalsRequired: source==='web', sessionExpiresAt?}`; unauthenticated -> 401 as above. `POST /session/logout` (both sources) clears `suwappu_auth` and `suwappu_refresh` with Path=/, HttpOnly, Secure, SameSite=Lax, once with `Domain=$SESSION_COOKIE_DOMAIN` (if set) and once host-only. Logout does NOT revoke the JWT (stateless, same as Python `/auth/logout`): a copied cookie stays valid until the 12h cap.
- Rate limits: `/auth/telegram` and `/auth/telegram/widget` had none. Added at the api-ts gateway (`app.ts`, `ipRateLimit`, spoof-resistant client IP) because both endpoints are reached through the api-ts proxy (`routes/pythonProxy.ts`) and Python only sees the proxy IP. Python was not changed. Direct hits on the python-api railway.app host are not covered.

## Route classification (mount-relative; both `/webapp/bank` and `/bank/app`). Default for anything not listed: DENIED

Safe (9): POST /fx/quote, /ramps/quote, /remittance/quote (quotes; move nothing), POST /chains/fee-model (pure fee computation), POST /ramps/qr/parse and /ramps/qr/generate (pure codecs), POST /network/resolve (recipient resolve), POST /payments/invoices (creates a receivable for the user; no obligation on their funds), POST /session/logout.
Denied (109): everything below. "Why" is the reason a Telegram approval is needed (or that safety was not proven).

| Method | Path | Safe | Why |
|---|---|---|---|
| POST | /session/logout | yes | clears cookie |
| POST | /fx/quote | yes | quote only |
| POST | /ramps/quote | yes | quote only |
| POST | /remittance/quote | yes | quote only |
| POST | /chains/fee-model | yes | read-only fee model |
| POST | /ramps/qr/parse | yes | pure codec |
| POST | /ramps/qr/generate | yes | pure codec |
| POST | /network/resolve | yes | recipient resolve |
| POST | /payments/invoices | yes | creates invoice (payee side) |
| POST | /accounts | no | creates account |
| POST | /accounts/:id/sync-deposit | no | credits ledger from chain |
| POST | /transfers | no | MONEY: send |
| PUT | /accounts/:id/segment | no | changes feature gating; not a pure UI pref (WP-B may reclassify) |
| POST | /fx/execute | no | MONEY: convert |
| POST | /payments/invoices/pay | no | MONEY |
| POST | /payments/invoices/:id/publish | no | sends invoice to a third party (WP-B may reclassify) |
| POST | /payments/invoices/:id/accept | no | accepts obligation |
| POST | /payments/invoices/:id/void | no | changes obligation state |
| POST | /escrows | no | MONEY: locks funds |
| POST | /escrows/:id/milestones/:seq/deliver | no | escrow state |
| POST | /escrows/:id/milestones/:seq/confirm | no | MONEY: releases |
| POST | /escrows/:id/milestones/:seq/dispute | no | escrow state |
| POST | /escrows/:id/milestones/:seq/resolve | no | MONEY: release split |
| POST | /escrows/:id/milestones/:seq/refund | no | MONEY |
| POST | /streams | no | MONEY: opens stream |
| POST | /streams/:id/pause, /resume, /cancel, /settle (4) | no | stream state / settles funds |
| POST | /streams/:id/usage | no | meters usage -> charges |
| POST | /remittance/send | no | MONEY |
| POST | /remittance/claim/:token | no | MONEY: claim (Telegram-only) |
| POST | /remittance/:id/cancel | no | MONEY: refund of claim |
| POST | /ramps/kyc | no | identity data |
| POST | /ramps/external-accounts | no | adds payout destination |
| POST | /ramps/virtual-accounts | no | provisions deposit rail |
| POST | /ramps/offramp | no | MONEY: cash-out |
| POST | /cards | no | issues card |
| POST | /cards/:id/freeze, /unfreeze, /cancel (3) | no | card control |
| PUT | /cards/:id/rules | no | spend rules |
| POST | /cards/:id/simulate | no | creates authorization (can hold funds) |
| POST | /cards/:id/reveal-key | no | secret material |
| POST | /cards/authorizations/:authId/receipts | no | card admin |
| PATCH | /cards/authorizations/:authId | no | card admin |
| POST | /cards/settlements/retry | no | settlement |
| POST | /earn/deposit | no | MONEY |
| POST | /earn/withdraw | no | MONEY |
| PUT | /earn/settings | no | may enable auto-deposit |
| POST | /credit/lines | no | opens credit |
| POST | /credit/draw | no | MONEY: borrow |
| POST | /credit/repay | no | MONEY |
| POST | /credit/withdraw-collateral | no | MONEY |
| POST | /credit/unsecured | no | credit |
| POST | /credit/receivables/accept | no | credit |
| POST | /credit/receivables/finance | no | credit |
| POST | /payroll/payees | no | payee data |
| POST | /payroll/payees/:id/archive | no | payee data |
| POST | /payroll/runs | no | payroll |
| POST | /payroll/runs/:id/approve | no | approval |
| POST | /payroll/runs/:id/execute | no | MONEY |
| POST | /payroll/runs/:id/retry | no | MONEY |
| POST | /payroll/schedules | no | recurring payouts |
| POST | /payroll/schedules/:id/status | no | recurring payouts |
| POST | /payroll/ewa/schedules/:id/:payeeId/advance | no | MONEY |
| POST | /payroll/ewa/streams/:id/advance | no | MONEY |
| POST | /payroll/pools | no | payroll pool |
| POST | /payroll/pools/:id/limits | no | payroll pool |
| POST | /agents/accounts | no | agent funding account |
| DELETE | /agents/mandates/:id | no | agent mandate |
| POST | /agents/pay | no | MONEY |
| POST | /agents/resources | no | agent resource |
| POST | /agents/resources/:id/:action | no | agent resource |
| ALL | /agents/pay/:slug (non-GET) | no | paywall payment |
| POST | /agents/streams | no | MONEY |
| POST | /agents/streams/usage | no | MONEY |
| POST | /privacy/meta-address, /payout-address, /announced, /scan (4) | no | privacy keys/state |
| PUT | /network/address | no | publishes receiving address |
| PUT | /platform/config | no | platform |
| POST | /platform/customers | no | platform |
| POST | /platform/customers/:cid/accounts | no | platform |
| POST | /platform/transfers | no | MONEY |
| POST | /platform/fx | no | MONEY |
| POST | /platform/connector/convert | no | platform (not proven pure) |
| POST | /platform/connector/pain001 | no | platform batch |
| POST | /platform/stablecoin/mint, /redeem, /yield-share (3) | no | MONEY |
| POST | /orgs | no | business |
| POST | /org-invites/accept | no | business |
| PATCH | /orgs/:orgId | no | business |
| PATCH | /orgs/:orgId/members/:userId | no | roles |
| DELETE | /orgs/:orgId/members/:userId | no | roles |
| POST | /orgs/:orgId/invites | no | roles |
| DELETE | /orgs/:orgId/invites/:inviteId | no | roles |
| POST | /orgs/:orgId/accounts | no | business |
| POST | /orgs/:orgId/approval-policies | no | controls |
| DELETE | /orgs/:orgId/approval-policies/:policyId | no | controls |
| POST | /orgs/:orgId/approval-requests | no | business |
| POST | /approval-requests/:id/approve | no | approval |
| POST | /approval-requests/:id/reject | no | approval |
| POST | /approval-requests/:id/token | no | token |
| POST | /approval-requests/:id/cancel | no | approval |
| PUT | /orgs/:orgId/treasury/policies | no | treasury |
| POST | /orgs/:orgId/treasury/sweep | no | MONEY |
| POST | /orgs/:orgId/vendors | no | payee data |
| POST | /orgs/:orgId/bills | no | payables |
| POST | /orgs/:orgId/bills/:billId/schedule | no | MONEY |
| POST | /orgs/:orgId/bills/:billId/cancel | no | payables |
| POST | /orgs/:orgId/collections/dunning/run | no | sends messages |
| POST | /orgs/:orgId/books/categories | no | books |
| PATCH | /orgs/:orgId/books/entries/:entryId | no | books |
| POST | /orgs/:orgId/books/close | no | books |
| PUT | /orgs/:orgId/card-budgets | no | controls |

(Rows with "(n)" stand for n routes. Counting each: 9 safe + 109 denied = 118 non-GET routes. Also denied by default: any non-GET route added later.) No "payment link" route exists in the bank API today other than invoice creation.

## Login domain (resolved from code; one item needs the owner)

- Showcase calls `${AUTH_BASE_URL}/auth/telegram/widget` with `credentials:'include'`; the widget is OPT-IN (`NEXT_PUBLIC_TELEGRAM_LOGIN_ENABLED`) because the registered domain is not known from code. No doc/env in the repo records which domain is registered with @BotFather: **owner must confirm**.
- BotFather `/setdomain` allows ONE domain per bot. A widget on `terminal.suwappu.bot` works only if that exact domain is registered. If `suwappu.bot` is registered today, the terminal widget shows "Bot domain invalid".
- `terminal/nginx.conf` proxies `/auth/*` (except `/auth/callback`) to api-ts, which proxies `POST /auth/telegram/widget` to Python (`pythonProxy.ts` allowlist). So the widget on terminal.suwappu.bot POSTs same-origin, and the cookie comes back on that host (host-only if `SESSION_COOKIE_DOMAIN` is unset on Python, parent domain if set). No cross-origin or CORS involved. This is the recommended setup.
- No redirect-login exists: there is no GET `/auth/telegram/widget` (`data-auth-url`) and no `?return=` parameter anywhere, so there is no open redirect today. If a redirect flow through the registered domain is built later, the return URL must be checked against `ALLOWED_ORIGINS` (exact origin match, https only, no userinfo).
- Owner actions: (1) in BotFather `/setdomain` for the bot -> `terminal.suwappu.bot` (this unregisters any previous domain, so showcase's widget stops working unless it is also served from there; decide); (2) the terminal web UI (WP-D) renders the widget with the bot username; (3) api-ts env `SESSION_COOKIE_DOMAIN` should equal Python's value (only needed for logout to clear a parent-domain cookie; host-only logout is always sent too).
- Terminal Bearer: `terminal/src/lib/api.ts:105` sends `Authorization: Bearer` when a token is stored (passkey/SIWE/Google). The bank ignores Bearer entirely, so a terminal tab holding a stored token still authenticates only through the cookie. Terminal's `/auth/telegram` (Mini App) stores a token for its own use; the bank does not need it.

## Verification

Progress (2026-11-30): DONE and `bun run check` green: `middleware/bankAuth.ts`, `middleware/bankWebApproval.ts` (WEB_SAFE + `requireWebApproval`), `/session` + `/session/logout` in `routes/bank.ts`, CORS `X-Suwappu-Web`, `ClaimViewer.via='web'`, gateway rate limits in `app.ts`, `SESSION_COOKIE_DOMAIN` env. Also run: `check.ts` for Mini App (174 PASS; the only non-rate-limit FAIL, "inbox A invoice due x2", is stale seed state: the second invoice was paid by earlier tests; inbox types are identical for cookie and init data; the `resolve` checks fail with 429 if run within a minute of another run, and pass alone: `bun check.ts fixes` clean), `check:openapi` green, `bun run check` green. `check:mcp` FAILS on `near_resolve_asset` and `perps_markets` (no Zod schema): unrelated to this WP (no MCP tool touched), needs its own owner. Python was not changed.

Live run on the local stack (JWT minted with the stack's JWT_SECRET, HS256, claims userId/walletAddress/src/iat/exp like Python):
- cookie `src:telegram` user 1: GET /summary 200, identical to the init-data response apart from `*AsOf` timestamps (both mounts); GET /session -> `{source:'web', user:{displayName:'Alice',handle:'alice_a'}, approvalsRequired:true, sessionExpiresAt}`.
- `src:siwe`, no src, `src:weak`: 401 INVALID_SESSION. iat 13h old: 401 SESSION_EXPIRED. Bearer-only: 401 UNAUTHENTICATED. No credentials: 401 `{loginRequired:true}`. Init data + cookie: miniapp wins.
- POST without Origin / foreign Origin / without X-Suwappu-Web: 403 CSRF.
- POST /transfers, /remittance/send, unknown route, claim POST as web: 403 WEB_APPROVAL_REQUIRED; ledger entry count 126 before and after.
- Safe route as web reaches its handler (qr/parse -> 400 QR_INVALID from the handler on junk input; ramps/quote -> 503 PROVIDER_NOT_CONFIGURED locally). Bank 200 on a safe POST: see final result.
- Claim preview as web: `eligible:false`; inbox as web returns no username-bound claim items.
- Logout: Set-Cookie `suwappu_auth=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax` (+ refresh cookie), `Cache-Control: no-store`.
