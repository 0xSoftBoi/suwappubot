# PR #1159 reviewer findings, pass 2 (terminal UI)

Claims verified against current code (read of the cited lines plus callers). Results of the regression subset are at the bottom.

| id | verdict | severity | fix | file:line | verified how |
|---|---|---|---|---|---|
| C42 | NOT MINE (API/nginx) | P1 | none; see Requests | terminal/nginx.conf:95 | not touched by instruction |
| C11 | CONFIRMED | P2 | `onError` toast on revoke | routes/bank/BankSettings.tsx:118 | code read; build |
| C14 | CONFIRMED | P2 | `loadSession` swallows errors so a failed session fetch after approval left "Signing you in". Now `complete` runs once, then `bankSession.get()` directly inside the retry loop and `markSignedIn`; failure ends in the error phase | components/bank/WebAuth.tsx:56 | code read; R1 re-run |
| C16 | SKIPPED | P2 | MINIAPP_ONLY is by design the secrets/keys state (non-secret areas are gated before any request on web); copy nit | components/bank/ui/States.tsx:69 | code read |
| C20 | CONFIRMED | P2 | `[overflow-wrap:anywhere]` on description cell | components/bank/activity.tsx:119 | code read; build |
| C21 | CONFIRMED | P2 | Account header and cell render only when `accountNames` is passed (AccountDetail passes none) | components/bank/activity.tsx:116,123 | grep: AccountDetail has no accountNames; build |
| C24 | ALREADY-FIXED | P2 | non-approvable flows (payment link accept/cancel, clear profile, escrow, cards, business, agents, ramps) are gated by `TelegramOnlySheet` / TELEGRAM_ONLY_AREAS before their ConfirmSheet on web, so the "Request approval" copy only reaches the four approvable money flows. `webSafe` prop remains unused (harmless) | routes/bank/Payments.tsx:374-376; lib/bankWebCapabilities.ts | code read |
| C25 | SKIPPED | P2 | not reproduced as a trap escape: approval footer swap keeps the dialog's `trapTab` on the root (focus on body then Tab is handled only after a key reaches the dialog); needs real keyboard test, out of scope of budget. Flag for follow-up | components/bank/ui/Sheet.tsx:87 | code read only |
| C44 | CONFIRMED | P2 | Open Telegram uses server `telegramDeepLink` when it is an https://t.me link, else client link | components/bank/ApprovalPanel.tsx (ApprovalActions) | code read; build |
| C12 | SKIPPED | P3 | UX nit, section hidden on error by design (Mini App only list) | routes/bank/BankSettings.tsx:120 | code read |
| C15 | SKIPPED | P3 | a11y nicety; the grouped code text is still read | components/bank/WebAuth.tsx:128 | code read |
| C19 | SKIPPED | P3 | style nit | components/bank/activity.tsx:104 | code read |
| C22 | SKIPPED | P3 | style nit | components/bank/activity.tsx:184 | code read |
| C41 | SKIPPED | P3 | comment wording in nginx.conf (not mine) | terminal/nginx.conf:88 | n/a |
| C43 | SKIPPED | P3 | haptic nit in Mini App screen; Mini App behaviour must stay | routes/bank/Approve.tsx:58 | code read |
| C48 | SKIPPED | P3 | affects Mini App layout at desktop widths; Mini App behaviour must stay | components/bank/BankShell.tsx:49 | code read |
| C49 | SKIPPED | P3 | confirmed dead arm (`!web` implies signedIn) but harmless cleanup | components/bank/BankShell.tsx:79 | code read |

## Leftovers

| # | status | change | file |
|---|---|---|---|
| 1 | done | `RecipientSearch` gets `autoFocus`; Send passes it only in web mode at >= 900px | components/bank/RecipientSearch.tsx, routes/bank/Send.tsx:287 |
| 2 | done | `Sheet` `stickyFooter` prop (approval sheet and global ApprovalHost only): footer pinned to the bottom of the scroll area so "Cancel request" stays reachable | components/bank/ui/Sheet.tsx, ApprovalPanel.tsx |
| 3 | done | `To (chain)` row uses `chainName()` ("Base"); server `lines` text untouched | components/bank/ApprovalPanel.tsx SummaryParties |

## Requests

- C42: none from this side. If the API-side host gate is not enough, nginx would need `proxy_set_header Host terminal.suwappu.bot;` (or `$http_host` from the edge) in the api-ts proxy block.

## Added during run: SESSION_UNAVAILABLE (503)

CONFIRMED gap: `loadSession` sent any non-401 first-load error to sign-in; transport had no handling. Fix: `unavailable` flag in session state, `markSessionUnavailable()` (keeps status and data, retries `loadSession` with 3s doubling to 30s), transport calls it on 503 `SESSION_UNAVAILABLE`, quiet "Can't reach Suwappu Bank right now. Retrying…" banner in BankShell, `humanError` text. Sign-out still only on 401/403. Transport 401 handling already excluded 503. Files: lib/bankAuth.ts, lib/bankApi.ts, components/bank/BankShell.tsx, components/bank/humanError.ts. Verified: build + tsc only (outage not simulated).

## Regression subset (reg.cjs, real local stack, after all fixes)

R1 PASS, R3 PASS (1 transfer after approve, 0 while pending), R13 PASS.
Not verified: leftover 2 at 390x844 (sticky footer) and leftover 1 (autofocus) have no screenshot/Playwright check; leftover 3 seen only as code. The Mini App approval screen's "USDC on base" is server-sent fromAccount text, left as is.
