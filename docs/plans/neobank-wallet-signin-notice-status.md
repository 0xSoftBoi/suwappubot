# Sign-in visibility + deposit verification — status

## Part A (code written, build pending)
- terminal/src/lib/bankApi.ts: bankSession.sessions/revoke/revokeOthers + SignedInBrowser type
- terminal/src/lib/bankAuth.ts: BankSessionInfo gets otherActiveSessions, lastSignIn
- terminal/src/components/bank/SignInVisibility.tsx (new): SignInNotice, SignedInBrowsersHost (panel in a Sheet), browserLabel, ago
- BankShell.tsx mounts notice + host; WebAuth.tsx SessionBar gets "Signed-in browsers" entry (top + card)
## Part B: not yet run
## Not verified: everything live
