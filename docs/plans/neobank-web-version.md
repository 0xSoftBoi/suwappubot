# Suwappu Bank — web version (design)

Decisions (owner, 2026-11-30): sign-in = **Log in with Telegram**; money on web = **Approve in Telegram**.

Goal: the bank at `terminal.suwappu.bot/bank/*` works in a normal browser (desktop and mobile),
on the same user and the same accounts as the Mini App. A browser session can see everything and
prepare any action, but cannot move money by itself: every money action is approved inside
Telegram, where the user is authenticated by Telegram-signed init data.

## 1. Sign-in (WP-A)
- Existing: Python `POST /auth/telegram/widget` verifies the Telegram Login Widget payload, mints a
  JWT with `src="telegram"` and sets the httponly, secure, SameSite=lax `suwappu_auth` cookie on
  the parent domain. api-ts `flexAuth` accepts that cookie and resolves the same `users.id`.
  Showcase's dashboard already uses the widget.
- Bank routes (`/webapp/bank/*`, `/bank/app/*`) today accept only `telegramAuth()` (init data).
  Change: accept init data (source `miniapp`) OR a `src="telegram"` session cookie (source `web`).
  No other session source (Google, SIWE, passkey, `weak`) is accepted for the bank.
- Every bank request carries its auth source in context: `authSource: 'miniapp' | 'web'`.
- Web sessions for the bank: maximum age 12 hours since login (`iat`), then re-login.
- Cookie-authenticated requests: `Origin` must be in the production allowlist on every non-GET,
  and a custom header `X-Suwappu-Web: 1` is required (cannot be sent cross-site without a CORS
  preflight). GETs that return balances must not be cacheable (`Cache-Control: no-store`).
- `GET /bank/app/session` → `{ source, user: {displayName, handle?}, approvalsRequired: boolean,
  sessionExpiresAt? }`. `POST /bank/app/session/logout` clears the cookie.
- Rate limits on the login endpoints.
- Open question to resolve in WP-A: the Telegram Login Widget only works on the domain registered
  for the bot with BotFather. Find what domain showcase uses and whether `terminal.suwappu.bot`
  can host the widget; if not, use a redirect login through the registered domain and return.

## 2. Approve in Telegram (WP-B)
- Rule: for `authSource === 'web'`, **every non-GET bank route is denied by default** unless the
  route is explicitly marked `webSafe` (quotes, previews, preferences, creating an invoice /
  payment link, logout). Everything else (sends, claims-cancel, convert, earn, credit, cards,
  escrow, streams, payroll, business, agents, ramps cash-out, void, etc.) needs an approval.
- Flow:
  1. Web submits the normal request (same body, same `Idempotency-Key`). Server does NOT execute.
     It stores `bank_web_approvals {id, owner, method, path, body_hash, body (encrypted at rest),
     idempotency_key, summary (server-built), status pending, expires_at now+5min, created_ip/ua}`
     and answers `202 {approvalRequired: true, approvalId, expiresAt, summary}`.
  2. Server sends the user a Telegram message from the bot: plain summary + one button that opens
     the Mini App at `/bank/approve/<id>`.
  3. In the Mini App (init-data auth ONLY) the user sees the server-built summary (who, how much,
     from which account, fee, where the request came from: browser + approximate location/IP and
     time) and taps Approve or Decline → `POST /bank/app/approvals/:id/approve|decline`.
  4. Web polls `GET /bank/app/approvals/:id`. When `approved`, web re-submits the original
     request with header `X-Bank-Approval: <id>`. Server checks: same owner, status approved, not
     expired, not consumed, method+path+body_hash+idempotency key identical → marks it consumed in
     the same transaction scope as the normal idempotency handling and executes through the
     NORMAL code path. A consumed approval can never authorise a second execution; a retry with
     the same idempotency key returns the original result as today.
- The summary is built by the server from the stored request (per route family), never from
  client-supplied text. Unknown route → generic summary with method, path and amount fields found.
- Approvals expire after 5 minutes; at most N pending per owner; declining is final.
- Claim links on web: claiming requires Telegram-signed init data → web shows "Open in Telegram
  to claim". Not routed through approvals.
- Mini App requests (`authSource === 'miniapp'`) behave exactly as today.

## 3. Web UI (WP-C, WP-D)
- WP-C layout: the bank must be good on desktop, not a stretched phone column. ≥ 900px: left
  navigation rail (Home, Activity, Send, Receive, Get paid, More…), content column max ~720px,
  detail/side panel where sheets were; sheets become centred dialogs; keyboard focus, Escape,
  visible focus rings, hover states; tables for activity on wide screens. < 900px: current
  mobile layout. No Telegram chrome assumed (in-page buttons already exist as fallbacks).
- WP-D sign-in + approvals: signed-out web shows "Log in with Telegram" (and "Open in Telegram"
  as the alternative); session bar with name + Log out; every money action's confirm step on web
  becomes "Approve in Telegram": waiting state with the summary, countdown, "Open Telegram",
  cancel; then the normal result screen. New Mini App screen `/bank/approve/:id`.
  Bot: `approve_<id>` start parameter opens that screen (same pattern as `claim_`/`pay_`).

## 4. Verification
Real local stack (signed widget payloads minted with the local bot token; Mini App init data for
the approval step), then production: log in on the web, see real balances, prepare a send,
approve in Telegram.
