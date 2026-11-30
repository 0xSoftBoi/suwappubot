# Neobank web UI (WP-D) status

Scope: browser sign-in, session bar, "Approve in Telegram" states for money actions, Mini App approval screens, nginx route. SECURITY + MONEY-PATH (the approval re-submit path). api-ts untouched.
State: IN PROGRESS (updated as built).

## Design

- Mode is decided once per call from `telegramInitData()`: non-empty = `miniapp` (header `X-Telegram-Init-Data`, exactly as before), empty = `web` (cookie session, `credentials: 'include'`, `X-Suwappu-Web: 1` on every bank request, NEVER an init-data header). The old "localhost gets `X-Dev-User-Id`" shortcut is now opt-in (`VITE_BANK_DEV_BYPASS=1`); otherwise localhost is a normal web browser.
- Approval handling lives in ONE place, the transport `req()` in `lib/bankApi.ts`, so every one of the ~60 non-GET call sites (MoneyAction and the direct `useMutation` screens) gets it. On a `202 {approvalRequired}` (web mode only) `req` publishes the approval to `lib/bankApproval.ts` (tiny external store), polls `GET /approvals/:id` and, on `approved`, re-sends the SAME method/path/body/`Idempotency-Key` plus `X-Bank-Approval`. The caller's promise just stays pending until the result, so MoneyAction/ConfirmSheet logic (key settle/reset, result screens) is unchanged.
- UI: `ApprovalPanel` renders inside MoneyAction's review dialog (same Sheet). Screens without MoneyAction get `ApprovalHost` (mounted in BankShell) which shows the same panel as a dialog.
- Mini App code path: `req` only enters the approval branch when `bankMode()==='web'`; in Mini App mode a 202 is returned as before.
- Session: `useBankSession()` (React Query, key `['bank-session']`, `GET /session`). A 401 on any bank call in web mode flips the store to signed-out (with "You've been signed out" note) and clears the query cache.
- Storage: no tokens/ids in web storage by this work. Existing: sessionStorage idempotency keys (random intent keys, `intentKey.ts`), localStorage balance-hide flag, issuer name, published payment address (public handle).

## Items
(see "Verification" when filled)
