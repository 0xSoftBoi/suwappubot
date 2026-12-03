# Neobank web UI (WP-D) status

Scope: browser sign-in, session bar, "Approve in Telegram" states for money actions, Mini App approval screens, nginx route. SECURITY + MONEY-PATH (the approval re-submit path). api-ts untouched.
State: items BUILT; alignment pass done (see below); real-stack verification partly done (see Verification).

## Design

- Mode is decided per call from `telegramInitData()`: non-empty = `miniapp` (header `X-Telegram-Init-Data`, exactly as before), empty = `web` (cookie session, `credentials: 'include'`, `X-Suwappu-Web: 1` on every bank request, NEVER an init-data header, only the `/bank/app` mount). The old "localhost sends `X-Dev-User-Id`" shortcut is now opt-in (`VITE_BANK_DEV_BYPASS=1`).
- Approval handling lives in ONE place, the transport `req()` in `lib/bankApi.ts`, so every non-GET call site (MoneyAction, wrapper ConfirmSheet, and the ~50 direct `useMutation` screens) is covered. Web mode only: on `202 {approvalRequired}` it publishes to `lib/bankApproval.ts` (external store), polls `GET /approvals/:id` (1.8-3 s, slower when hidden, immediate on focus), and on `approved` re-sends the SAME method/path/body/`Idempotency-Key` plus `X-Bank-Approval`. Network loss on the re-send retries with the same key + approval id (6x). Declined/expired/cancelled reject with `APPROVAL_DECLINED|EXPIRED|CANCELLED` (key kept, nothing executed). `APPROVAL_USED` text = "already went through, check Activity". The caller's promise stays pending, so MoneyAction key handling and result screens are unchanged.
- UI: the wrapper `components/bank/ConfirmSheet.tsx` swaps its body for `ApprovalBody/ApprovalActions` inside the SAME Sheet (not dismissible while pending; Cancel request is the way out). Screens with no review dialog get `ApprovalHost` (mounted in BankShell). Confirm label on web = "Request approval" (`webSafe` prop keeps the normal label).
- Mini App path: `req` enters the approval branch only when `bankMode()==='web'`; `ConfirmSheet` wrapper changes are all behind `web`; `useBankSession` makes no request in Mini App.
- Session: `lib/bankAuth.ts` memory store + `useBankSession()`. Any 401 in web mode flips to the sign-in screen with "You've been signed out" and clears the React Query cache; revalidated on tab focus and at `sessionExpiresAt`. Checking state is a neutral spinner (no sign-in flash, no data).
- Storage: nothing new. Existing: sessionStorage random idempotency keys (`intentKey.ts`), localStorage balance-hide flag / issuer name / published handle. No tokens or user ids.

## Items
1. Client plumbing: DONE (`lib/bankAuth.ts`, `lib/bankApi.ts`, `lib/bankApproval.ts`, `hooks/bank/useBankSession.ts`).
2. Sign-in screen: DONE (`components/bank/WebAuth.tsx`). Code shown as XXXX-XXXX when 8 chars (security round: typed in Telegram), QR via QRTile, Open Telegram, countdown, poll 1.5-3 s pausing when hidden, states waiting/approved/declined/expired/rate-limited/error, Mini App link secondary. No widget.
3. Session bar: DONE (top-bar slot desktop; card at the top of More on <900px; slim persistent note strip on mobile web).
4. Approve-in-Telegram: DONE as above. humanError maps all listed codes plus `MINIAPP_ONLY`, `LOGIN_CODE_LOCKED`.
5. Web truths: DONE. Claim on web = "Open this link in Telegram to claim" (`OpenInTelegramClaim`, in `ClaimGate`). Primary on web reads Request approval. `MINIAPP_ONLY` = designed "Open this in Telegram" state in `ErrorState`.
6. Mini App screens: DONE (`routes/bank/Approve.tsx`): `/bank/approve/:id` and `/bank/approve/login/:id` (bot path read from `bot/handlers/bank.py`; the brief's `approve-login` is not used). Login screen has a code INPUT (uppercased, spaces/dashes ignored) sent as `{code}`; pending approvals appear in Needs you; "Signed-in browsers" list with revoke / revoke all in Settings (Mini App only; endpoint `GET/DELETE /bank/app/web-sessions[/:id]` assumed, unverified).
7. nginx: DONE. `bank/web-login(?:/|$)` added to the API regex; `/bank/approve/*` does not match `bank/app(?:/|$)` so stays SPA. Access-log exclusion NOT extended: login/approval ids are owner/cookie-bound (not bearer secrets like claim tokens). CSP: nothing new needed (QR is inline SVG, same-origin API).

## Contract assumptions (security round not yet written in the approvals doc when built)
- Login code length: UI accepts 6 or 8 chars. Mini App approve body `{code}`. Wrong-code error shown from the server message when it mentions code/attempts, else a generic line.
- `web-sessions` response shape `{sessions:[{id, browser|ua, ipMasked, signedInAt|createdAt, lastSeenAt}]}`; section hides itself on error.

## Alignment to the final API contract (this pass)
DONE
- Web capability map in ONE place: `terminal/src/lib/bankWebCapabilities.ts` (Telegram-only areas: earn, credit, add, cashout, cards, payroll, business, agents, privacy, developers; Get paid tabs escrow + streams; claim-link creation). Web can: Home, Activity, Account detail, Send (user/address), Receive, Convert, Get paid invoices + pay, Settings, Needs you.
- `components/bank/TelegramOnly.tsx`: designed "Do this in Telegram" state + `WebGate` route guard (`routes/bank/index.tsx`, Payments tabs). The guarded screen never mounts on web, so no form is shown and no data request is made first. In Mini App the guard is transparent.
- Navigation on web: More list shows a small "In Telegram" tag; desktop rail groups those items under an "In Telegram" heading.
- Send on web: "Send as a claim link" row and "Send a claim link" suggestion hidden; one-line hint "Claim links are created in Telegram." (Mini App unchanged).
- Waiting state shows server summary: new `SummaryParties` block (paying account `fromAccount`, `to` display, full address monospace + wrapping, chain), duplicate From/To rows removed; types `to`, `fromAccount`, `binding` added to `ApprovalSummary`.
- humanError: APPROVAL_CHANGED ("Start again"), TOO_MANY_PENDING, APPROVAL_RATE_LIMITED, UNKNOWN_FIELD added.
- Strict bodies: audited the four approvable call sites against `webApprovable.ts` strict schemas (transfer: fromAccountId, toAccountId|toExternal{address}, amountMinor, memo, idempotencyKey; remitSend: recipient kind user|address only on web; fxExecute: fromAccountId,toAccountId,amountMinor,minToMinor; payInvoice: invoiceId|slug,fromAccountId,amountMinor). No extra keys found; `intent`/idempotency-key construction untouched. Runtime check = S12.
REMAINING / unverified: see Verification.

## Verification (real stack: api-ts :8123, vite :5411 proxy, fork :8545, psql :5433; script `scratchpad/design/webflow-final/final.cjs`, network log `w-network.json`)
Build: `bun run build` green and tsc bank filter empty BEFORE the last two edits (ApprovalPanel dedupe, BankShell rail grouping); re-run pending at time of writing.
| Scenario | Result | Evidence |
|---|---|---|
| S1 sign-in code + QR, typed in M, W Home | PASS | code 5HNE-W3FS shown with QR; W Home showed Alice with real balances (414.08, 226.22 ...) |
| S2 wrong code then correct | PASS | M: "4 tries left", then correct code signs in |
| S3 send 1 USDC to @bob_b | PASS | waiting state: Bob (@bob_b), 1 USDC, paying account; 0 transfers while pending; after M approve exactly +1 transfer (+2 ledger entries); Activity lists it |
| S4 address send, M declines | PASS | full address present in summary; W "declined"; transfers delta 0 |
| S5 expire via SQL | PASS (after clearing the local 6/10min approval limit via SQL; before that the UI correctly showed APPROVAL_RATE_LIMITED copy) | W "expired", transfers delta 0 |
| S6 convert 1 USDC -> EURC | PASS | summary shows paying account, "A Euro - EURC on base", rate "set when it runs"; M approve; ledger +2 entries, executed once |
| S7 Telegram-only (Payroll, Cards, Privacy, Escrow tab) | PASS | "Do this in Telegram" shown, 0 inputs; only shell requests (session) made, no area data GETs |
| S8 claim link URL on web | PASS | "Open this link in Telegram to claim" |
| S9 M Settings lists W; revoke | PASS | W back at sign-in within ~22 s |
| S10 log out; direct /bank/app/summary | PASS | sign-in shown; fetch -> 401 |
| S11 M normal 1 USDC send | PASS | no Request approval button, no approvals requests, transfers +1 |
| S12 W network log | PASS (final run) | 161 requests, zero 400/403/5xx; 401s only pre-login/after-logout `/session`, `/summary`. Full log: `scratchpad/design/webflow-final/w-network.json` |
Fix found by S12: Account detail auto-called `POST /accounts/:id/sync-deposit` (403 MINIAPP_ONLY on web); now skipped in web mode.
GET audit: Home, Activity, Account detail, Send, Receive, Convert, Get paid invoices, Settings, Needs you, pay page all returned 200 for W (no denied GET). Pay page signed-in via real invoice not exercised in browser.
Final: `bun run build` green, tsc bank filter empty (after all edits). Screenshots + contact sheets (contact-signin/waiting/tg.png) in scratchpad/design/webflow-final/.

## Requests for the API
- None blocking. Suggest: `GET /accounts` (or a flag) should exclude system accounts (remit:/escrow:/earn:) so Convert "To" picker does not list them (UI should filter too; not done).

## Not verified
- 409 APPROVAL_CHANGED, INITDATA_STALE/REPLAY UI, TOO_MANY_PENDING UI (rate-limit copy seen once), Mini App Settings visual on real Telegram, invoice pay in browser, W-mobile waiting state screenshot.
