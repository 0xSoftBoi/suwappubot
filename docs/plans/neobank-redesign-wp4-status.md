# Neobank redesign: WP4 Grow + spend status

Files under `terminal/src`: `routes/bank/{Earn,Credit,Cards}.tsx`, `components/bank/{CreditExtra,IssueCard,RevealCard}.tsx`, new `components/bank/GrowSpend.tsx` (shared: AmountSheet, AccountField, Switch, Gauge, TokenField, QState).

## Status per file (all six rewritten, code-complete)
- Earn.tsx: done (vault rows with APY as hero, vault detail sheet, deposit/withdraw via AmountSheet + MoneyAction, positions, auto-sweep switch, earned-to-date).
- Credit.tsx: done (line block with plain-language gauge and liquidation sentence, borrow/repay/collateral via shared flow, open line stepper, markets, score, events).
- CreditExtra.tsx: done (unsecured line request, receivables list with detail sheet).
- Cards.tsx: done (card carousel visual, freeze/unfreeze with confirm, controls as readable rules + focused sheets, test purchase, activity, not-available state).
- IssueCard.tsx: done (stepped full-screen flow).
- RevealCard.tsx: done (sheet, designed unavailable state).

## Verified
- Shots in scratchpad/design/wp4 (390x844 and 360x640: data, empty, loading, error, vault sheet, deposit keypad, where-it-works sheet, issue step 1) reviewed; harness script design/harness/wp4.cjs.
- `bun run build` passes; `bun x tsc --noEmit` shows no errors in these files.

## Remaining
- Nothing blocking. Not exercised: Telegram MainButton on a device, Stripe reveal frames (harness has no Stripe), real card-provider-off response.

## Requests
- None.

## Deviations
- Pending card refunds appear in Cards > Activity (where the data lives), not on Credit.
- MoneyAction derives its idempotency key from the review rows, so the key follows the displayed intent rather than the old explicit JSON fingerprint.
- Card rule saves also invalidate `['bank','card']` so the readable rules refresh.
- Credit "room before the limit" is derived from LTV and max LTV (API data only), labelled "about".
- Card has no last4 in the API, so the face shows masked dots.
