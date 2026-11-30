# PR #1159 reviewer findings: terminal (UI) fixes

Status key: CONFIRMED / FALSE-POSITIVE / not yet verified. Updated as work lands.

| Item | Verdict | Fix | Where | Verified |
|---|---|---|---|---|
| A | CONFIRMED | Single predicate `isTelegramMiniApp()` (non-empty initData); `telegramWebApp()` returns SDK object only then. | src/lib/bankAuth.ts; ui/telegram.ts `tg()`; share.ts; lib/telegramHaptics.ts | code edited; build + Playwright pending |
| B | CONFIRMED (by code read) | Desktop `overflow-y-hidden` only when shell has chrome (signed in, non-bare). | BankShell.tsx:53 | edited; viewport check pending |
| C | not yet verified | pending | WebAuth.tsx | pending |
| D | not yet verified | pending | NeedsYou.tsx / overview.tsx | pending |
| E | CONFIRMED (by code read): web-blocked mutations still offered: openAccount (BankHome), setSegment (BankSettings), syncDeposit (AccountDetail), cancelRemit (Send), publish/void invoice (Payments), acceptInvoice (PayInvoice). createInvoice + payInvoice are allowed. | pending | | pending |
| F | not yet verified | pending | AccountSelect usages | pending |
| G | CONFIRMED | `parsePastedAmount` in lib/bankValidate.ts: both separators -> last is decimal; single sep + exactly 3 digits (head 1-3 digits, not 0) rejected with "Type the amount"; applied in ui/AmountInput.tsx onPaste, Amount.tsx, Payments.tsx price field | edited; build pending |
| H | not yet verified | pending | WebAuth.tsx:~175 | pending |

## A detail

Detection before the fix: `ui/telegram.ts` `tg()` returned `window.Telegram?.WebApp` and `hasTelegramChrome()` / `useMainButton` keyed on `!!tg()?.MainButton`. `index.html:8` loads telegram-web-app.js unconditionally, so the object (with MainButton/BackButton) exists in ordinary browsers with `initData: ''`.
Call sites found: ui/telegram.ts (tg, hasTelegramChrome, useTelegramCanvas, useBackButton, useMainButton, useClosingConfirmation, warningHaptic); BankShell.tsx (inTelegram, useBackButton); getPaidKit.tsx, StreamsPanel.tsx (hasTelegramChrome); Rows.tsx usePrimary, Sheet.tsx, Flow.tsx, GrowSpend, CreditExtra, RevealCard, EscrowDetail, IssueCard (useMainButton/useBackButton, all via telegram.ts); share.ts (openTelegramLink); lib/telegramHaptics.ts (HapticFeedback); contexts/AuthContext.tsx:163 (already initData-gated for ready/expand); lib/bankAuth.ts (`bankMode()` already initData-based, now uses the shared predicate).
