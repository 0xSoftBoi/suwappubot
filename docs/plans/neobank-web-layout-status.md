# Neobank web layout (WP-C) status

Scope: layout and interaction only. No auth, API, request body, or intent/idempotency changes. Mobile (<900px) stays pixel-identical.

## Plan
1. BankShell: at >=900px top bar (`data-slot="session"` right), left nav rail (Home, Activity, Send, Receive, Get paid, More list), content column, detail-panel slot. <900px unchanged.
2. Sheet: centred dialog >=900px, focus trap, Escape (not while confirm pending), click-outside, focus return. Tx detail uses the right-hand panel.
3. Telegram-chrome independence: audit every useMainButton/usePrimary/BackButton site for an in-page equivalent; `triggerPrimary()` so Enter reaches the primary on web.
4. Home grid, Activity table + toolbar + detail panel + Load more.
5. Amount typing (same `applyKey` as keypad), keypad hidden on desktop pointer.
6. Pay page two columns; a11y (landmarks, titles, skip link, aria-current, reduced motion).
7. Harness web mode, screenshots 1440/1024/390, keyboard run.

## Decisions
- Keypad on desktop pointer devices (>=900px and pointer: fine): HIDDEN (`.bk-keypad` in tokens.css). Touch keeps it.
- Detail: right-hand panel (`DetailPanel` in `ui/layout.tsx`, portals into the shell's `aside[data-slot=detail]`); on mobile it falls back to the bottom Sheet. Only FeedDetail uses it so far.
- Desktop typing uses the same `applyKey` as the keypad; Enter calls `triggerPrimary()` (top registered primary, also registered without Telegram).

## State of items
1. Shell: DONE (top bar, rail with aria-current, main landmark, skip link, detail slot, document.title per route). Verified home at 1440.
2. Sheet to dialog: DONE in code (centred 480px, trap, Escape rule kept, scrim click, focus return). Not yet screenshot-checked.
3. Telegram-chrome audit: PARTLY. `triggerPrimary` + web registration done; per-screen audit of sites with no `!native` fallback (Payments new link/escrow, StreamsPanel new stream, fullscreen overlays MoneyAction/IssueCard/getPaidKit on desktop) NOT done.
4. Home grid / Activity table + panel: NOT started (home is a single column; FeedDetail still a Sheet).
5. Amount typing + recipient Enter: DONE in code (AmountInput, RecipientPicker); keyboard run not yet done.
6. Pay page two columns: NOT started.
7. A11y: PARTLY (landmarks, skip link, titles, aria-current, reduced motion exists). Pay page title and dialog audit pending.

## Remaining
Items 3, 4, 6 above, contact sheets, keyboard-only run, final build/tsc check. Build is green as of last run.
