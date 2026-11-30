# Neobank redesign: WP3 status (Bank rails + public pay)

Files: `terminal/src/routes/bank/PayInvoice.tsx`, `terminal/src/routes/bank/Ramps.tsx`.

## Finding: partially paid invoices (api-ts, read-only)
`BankPaymentsService.getPublicInvoice` sets `paymentRequest = null` whenever `paidMinor > 0` (deliberate MONEY-PATH guard: the EVM scanner only matches the original amount+tag total, so a wallet payer would overpay). It returns `walletCheckout: 'unavailable_after_partial'` and `amountDueMinor` = remaining. So a partly paid invoice does NOT get a payable wallet request, by design (this matches the production reports). The only way to pay the rest is from a Suwappu account (`payInvoice` with the remaining amount). Void/paid: `paymentRequest null`, `walletCheckout 'unavailable'`, `amountDueMinor '0'`. The page therefore shows a "Wallet payment is paused" band plus "Pay the rest with Suwappu" for partial invoices. If the owner wants wallet payment of the remainder, api-ts needs a remaining-balance tag the scanner can match.

## Done
- PayInvoice: always renders the invoice. Designed states: open, partly paid (still due, paid so far, progress bar), overdue, paid (receipt feel), void (struck amount, "Nothing is due"), not found, load error, skeleton. No `paymentRequest` dereference without a null guard; pay options driven by `walletCheckout !== 'unavailable'` and amount due. "Send exactly" amount (full precision, copy) then QR then copy actions are the focus for signed-out payers. Signed-in: MainButton "Pay X" with in-page fallback, confirm sheet, same payInvoice call and intent key.
- Ramps: Add money / Cash out segmented; bank details as copyable rows; KYC banner; provider-not-configured is a designed "not available yet" state; cash out is amount keypad, bank rows, Review (quote) then confirm sheet then ResultView; bank settings rows (verification, linked banks, supported currencies, QR). API calls, bodies, idempotency key handling unchanged.

## Remaining
- Look at the final Ramps shots again after the last PayInvoice edits.

## Requests
- `lib/bankApi.ts` `PublicInvoice`: make `paymentRequest: PaymentRequest | null`, add `amountDueMinor: string` and `walletCheckout`. The page widens the type locally until then.
- `PublicInvoice` has no issuer name, so the page shows the Suwappu mark and "Payment request" instead of "<issuer> requests".
- `AccountSelect` (WP2) is still a native select, used in PayFromAccount.

## Deviations
- No footer claim about custody (not verifiable from code); footer reads "Payment page by Suwappu Bank".
- Cash out: the quote is fetched when tapping Review (same single quote call as before), not shown as a separate card first.
- Ramps sub-screens (verification, banks, currencies, QR) are in-page views with Telegram back returning to the main screen.
