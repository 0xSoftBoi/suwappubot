# Neobank redesign: WP2 Move money status

Files: `terminal/src/routes/bank/{Send,Convert,Receive,ReceivePlaceholder}.tsx`, `components/bank/{AccountSelect,CheapestChainHint}.tsx`, new helpers `components/bank/{share.ts,moneyText.ts}`.

## Done
- Send: one recipient field (handle, phone, address detected) + recents + "Send as a claim link" -> claim setup (one person / anyone) -> keypad amount step (account chip + picker sheet, optional note, cheapest-network hint) -> review sheet (fee, they get, arrives, first-time recipient warning, open-link warning) -> result with Share receipt, or claim link result (QR, Copy, Share to chat, expiry, who can claim).
- Claim: real preview shape is `{ claim: { status, amountMinor, asset, chain, currency, memo, expiresAt, autoEarn } }`. The old `["bank","claim",...] data is undefined` was the harness fixture returning `{}`; react-query then errors on an undefined result. Now any non-5xx/non-network preview failure is the designed "This link isn't valid" state. Designed states: loading skeleton, valid (keep / cash out, review sheet, result), already claimed, expired, cancelled/refunded, processing, wrong account (FORBIDDEN on claim), too late (CONFLICT), own link, invalid, server error with retry.
- Receive: account chip + picker, QR, copy, share, network warning, handle row (from Telegram username when available), "Request an amount" -> /bank/payments, "Receiving from a bank?" -> /bank/add.
- Convert: From and To account rows with swap, keypad amount, "Review" (calls the quote, then opens the review sheet), result.
- AccountSelect is now a tap row + picker sheet with balances (same props, so every other screen that uses it picks up the new look). New exports `AccountPickerSheet`, `accountName`.

## Money path (MONEY-PATH)
- Same endpoints and bodies. Idempotency unchanged in effect: Send keeps `intentKey(fp)` with the same fingerprint, cleared on success or definitive failure (MoneyAction's own key is ignored for send); Convert keeps `useIdempotencyKey` with the same fingerprint, reset on success, settled on failure. Claim has no key (as before).
- Defaults added (presentation): From account preselects the first account with a balance; Claim preselects the first matching account.

## Deviations / notes
- Phone: the API has no phone recipient. A phone number routes to the claim-link flow with an explanation.
- "Sent and received" history section removed from Send (spec); recents appear in the picker. The Activity screen (WP1) lists the transfers.
- Claim preview has no sender name or claimed date, so the screen says "Money waiting for you" and "Already claimed" without a date.
- Receive "Your Suwappu handle" only shows when Telegram exposes a username (no identity endpoint wrapper in bankApi).
- Convert does not auto-quote (would add API calls); "You get about" appears after Review.

## Requests
- `routes/bank/index.tsx` (WP1): import `Receive` from `./Receive` instead of `ReceivePlaceholder` (the placeholder file now re-exports it, so nothing breaks meanwhile).
- `bankApi.ts`: expose `/remittance/identity` if a verified handle is wanted on Receive.

## Verification
`cd terminal && bun run build` passes. `tsc --noEmit` shows no errors in WP2 files. Rendered at 390x844 and 360x640 (fixtures, stubbed MainButton): Send (handle, address, phone, claim setup, open link, amount, review, result, claim result, user-not-found, empty, loading, error), Claim (valid, claimed, expired, cancelled, processing, invalid, wrong account, too late, cash-out picker, loading, error, review, result), Receive (data, picker, empty, loading, error), Convert (picker, keyed, review, result, empty, loading, error). Shots: scratchpad/design/wp2/.

## Remaining
- Not exercised on a real Telegram device (MainButton, share sheet, openTelegramLink).
- Claim "cash out" result and `cashout.error` note only checked with fixtures.
