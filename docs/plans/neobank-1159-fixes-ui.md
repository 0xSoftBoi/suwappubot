# PR #1159 reviewer findings: terminal (UI) fixes

| Item | Verdict | Fix | Where | Verified |
|---|---|---|---|---|
| A | CONFIRMED | single predicate `isTelegramMiniApp()` (non-empty initData); `telegramWebApp()` returns the SDK object only then; telegram.ts `tg()`, share.ts, telegramHaptics.ts and `bankMode()` use it | src/lib/bankAuth.ts, ui/telegram.ts, share.ts, lib/telegramHaptics.ts | pending |
| B | CONFIRMED | `min-[900px]:overflow-y-hidden` only when shell has chrome (signed in, non-bare) | BankShell.tsx:53 | pending |
| C-H | in progress | | | |
