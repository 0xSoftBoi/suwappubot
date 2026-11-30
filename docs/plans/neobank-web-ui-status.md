# Neobank web UI (WP-D) status

Scope: browser sign-in, session bar, "Approve in Telegram" states for money actions, Mini App approval screens, nginx route. SECURITY + MONEY-PATH (the approval re-submit path). api-ts untouched.
State: all 7 items BUILT, `bun run build` green, `tsc` filtered to bank paths empty. Real-stack run in progress (see Verification).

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

## Verification
(filled after the real-stack run)
