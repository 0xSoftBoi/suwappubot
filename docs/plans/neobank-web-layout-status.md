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

## State of items (final)
1. Shell: DONE. Top bar with empty `data-slot="session"`, rail (Home, Activity, Send, Receive, Get paid + More list of every other route), main landmark, skip link, detail slot, document.title per route, aria-current.
2. Sheet to dialog: DONE (centred 480px, focus trap, Escape rule kept, scrim click, focus return). Verified at 1440 (review dialog).
3. Telegram-chrome audit: DONE. Every useMainButton/usePrimary site already has an in-page fallback (`!native` / StickyAction / footer); `triggerPrimary()` adds Enter. Full-screen overlays (MoneyAction, IssueCard, getPaidKit) get `.bk-overlay` on desktop. Share uses openTelegramLink / navigator.share / copy with "Copied" toast (unchanged).
4. Home two-column grid (container query) and Activity table with toolbar, row click to right panel, "Show older": DONE.
5. Amount typing (digits, . and ,, Backspace, Delete, paste, Enter) via `applyKey`; Enter in recipient field picks the resolved match: DONE.
6. Pay page two columns (summary left, pay + QR right; stacked on mobile): DONE.
7. A11y: DONE for landmarks, titles, skip link, aria-current, labelled dialogs, reduced motion (existing). Not audited: per-screen contrast beyond tokens (unchanged).

## Verification
- Build green; tsc filtered to bank paths empty.
- Mobile 390x844 before/after (Telegram stub): home/activity/account differ only by time-relative text (same diff vs a second after-run); convert, link, more, pay, receive pixel-identical; send visually identical.
- Keyboard-only (1440): all PASS (skip link, tab to Send, Enter nav, recipient Enter, typed 25,5, Backspace, Enter to review, dialog centred 480px, focus trapped, Escape closes).
- Shots: scratchpad/design/web/contact-{1440,1024,390}.png
