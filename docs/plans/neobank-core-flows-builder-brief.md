# Core flows — builder brief (depth pass)

Goal: make Suwappu Bank's three core jobs trustworthy and excellent, verified against a REAL
backend (no fixtures): (1) see what I have, (2) send money, (3) get paid. Everything else stays as is.

## Read first
1. `docs/plans/neobank-core-flows-teardown.md` — sections for YOUR flow (side by side, REMOVE,
   FIX, KEEP), section 4 (trust inventory: every number) and section 5 (ordered work list).
2. API contracts — read the "CHANGED" section at the top of each:
   `docs/plans/neobank-data-overview-status.md` (`/summary` now has `total` = spendable only,
   a separate `held` block with `releaseCondition`, exact floor-to-cents rounding, real on-chain
   sync status per account; `/inbox`), `docs/plans/neobank-data-feed-status.md` (`/feed` — a
   failing source is now a retryable 503 `SOURCE_UNAVAILABLE`; `/recipients/resolve` accepts only
   handles and addresses and returns `{kind, displayName, handle?, address?, firstTime, accounts,
   recipientRef}`; escrow create accepts `payeeRef`), `docs/plans/neobank-truth-checks-status.md`
   (`GET /integrity`), `docs/plans/neobank-data-fixes-status.md` (errors are now
   `INTERNAL` + `correlation_id`, new `RATE_LIMITED` 429).
3. `docs/plans/neobank-data-wiring-status.md` — the previous wiring pass; its checklist is stale.
   Verify in code what is really done for your flow before building.
4. `docs/plans/neobank-design-direction.md` only where you need a token/primitive rule.

## Rules
- Apply every REMOVE and FIX item for your flow, and keep every KEEP item intact.
- Every number in your flow must satisfy the trust inventory: correct source (server value, not
  client arithmetic, wherever the server provides it), stated age when older than 5 minutes,
  a pending/unknown STATE instead of a number we cannot stand behind, exact amounts on anything
  being moved. Any client arithmetic is BigInt on base-unit strings. No parseFloat on money.
- Do not change which API calls a money action makes, existing request-body fields, or any
  `intent={...}` / idempotency code — except where this brief or the teardown explicitly says so
  for your flow; say so in your status file and tag it MONEY-PATH.
- Errors: map `RATE_LIMITED`, `SOURCE_UNAVAILABLE`, `INTERNAL` (show the correlation id in small
  type so support can find it) through `humanError`.
- `bun` only. No tests, commits or deploys. Do not edit `api-ts/`; write API needs under
  "Requests" in your status file.

## Verify against the REAL local stack (required — fixtures do not count for this pass)
A real stack is running; read `/tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/live/README.md`:
api-ts on :8123 with real routes and Telegram-signed auth, PostgreSQL, a fork of Base, seeded
users A/B/C, an org, invoices, claims. Do not reseed, wipe or restart it (a proof run is using
it; it has deliberately left a 1-unit drift on one wallet — expect one "drift"/"settling" wallet).
- Run the terminal dev server through a TEMPORARY Vite wrapper config (do not commit it) that proxies `/bank/app` to `http://localhost:8123`. `terminal/vite.config.ts` has no `/bank/app` proxy and hard-codes `VITE_API_URL` to an empty string, so an env override does not work.
- Sign in as a real seeded user: `mint.ts` prints a signed init-data string (valid ~5 minutes —
  mint a fresh one per run); inject it with Playwright `addInitScript` as
  `window.Telegram.WebApp.initData` plus the minimal WebApp stub the app needs (see how
  `lib/bankAuth.ts` reads it). No response interception or mocking of `/bank/app/*` at all.
- Drive your whole flow end to end with real requests — including real money actions on the
  fork (send A→B, claim link, create + publish + pay an invoice) — at 390×844 (deviceScaleFactor 2)
  and 360×640. Capture every step into `…/scratchpad/design/core/<your-flow>/`, record the
  network log (method, path, status), and for every NUMBER on screen record the API value it
  came from. Build contact sheets (`…/scratchpad/design/harness/mont.py`) and LOOK at them.
- `cd terminal && bun run build` green;
  `bunx tsc --noEmit -p tsconfig.json 2>&1 | grep -E 'src/(routes|components|hooks|lib)/bank'` empty.

## Status file
Write `docs/plans/neobank-core-<your-flow>-status.md` FIRST and keep it current: teardown item →
done / skipped (why); numbers table (screen figure → API field → matches?); requests; what was
NOT verified on the real stack. Final reply ≤250 words. If turns run short, stop with the build
green and the status file exact.
