# Sign-in visibility + deposit verification — status

## Part A: code complete, build green, NOT seen live
Files: terminal/src/lib/bankApi.ts (bankSession.sessions/revoke/revokeOthers, SignedInBrowser), terminal/src/lib/bankAuth.ts (otherActiveSessions, lastSignIn on BankSessionInfo),
terminal/src/components/bank/SignInVisibility.tsx (new: SignInNotice, SignedInBrowsersHost sheet panel, browserLabel, ago), BankShell.tsx (mounts notice + host), WebAuth.tsx (SessionBar "Signed-in browsers" entry, top + card).
Notice shows on web sessions only when otherActiveSessions>0 or lastSignIn <24h and a different browser label; dismissal keyed `lastSignIn.at|count` in sessionStorage (try/catch). 401 on revoke -> markSignedOut.
Checks: `bun run build` green; tsc grep for src/(routes|components|hooks|lib)/bank empty.

## Part B: partially done
- Picker screenshots captured (1280, 390): r2/picker-1280.png (viewed, looks right), r2/picker-390.png (not viewed).
- Deposit run NOT completed. The harness could not sign in: client refuses the server SIWE challenge ("This sign-in request doesn't look right, so your wallet was not asked to sign") because the temp Vite proxy forces Host terminal.suwappu.bot while the page is on localhost. Retried with vite2.cfg.mjs (port 5417, no Host override): still no sign-in (challenge 200, no verify, Amount field never appeared). Cause not yet diagnosed. Also the sign-in screen now offers "Continue with Test Wallet" (single detected wallet), which the old w5 helper did not handle (patched in r2.mjs).
- No sync-deposit responses, no credit observed, sync handler not read. Notice/panel not screenshotted.
Scripts: scratchpad/design/wallet-ui/r2/r2.mjs, dbg.mjs, run.log.
