# Neobank web layout (WP-C) status

Scope: layout and interaction only. No auth, API, request body, or intent/idempotency changes. Mobile (<900px) stays pixel-identical.

## Plan
1. BankShell: at >=900px add top bar (`data-slot="session"` right), left nav rail (Home, Activity, Send, Receive, Get paid, More group), content column, detail-panel slot. <900px unchanged.
2. Sheet: centred dialog >=900px, focus trap, Escape (not while confirm pending), click-outside, focus return. Tx detail uses the right-hand panel.
3. Telegram-chrome independence: audit every useMainButton/usePrimary/BackButton site for an in-page equivalent; `triggerPrimary()` so Enter reaches the primary on web.
4. Home grid, Activity table + toolbar + detail panel + Load more.
5. Amount typing (same `applyKey` as keypad), keypad hidden on desktop pointer.
6. Pay page two columns; a11y (landmarks, titles, skip link, aria-current, reduced motion).
7. Harness web mode (no Telegram stub), screenshots 1440/1024/390, keyboard run.

## Done
(nothing yet)

## Remaining
everything above
