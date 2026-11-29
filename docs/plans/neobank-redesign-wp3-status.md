# Neobank redesign: WP3 status (Bank rails + public pay)

Files: `terminal/src/routes/bank/PayInvoice.tsx`, `terminal/src/routes/bank/Ramps.tsx`.

## Finding: partially paid invoices (api-ts, read-only)
`BankPaymentsService.getPublicInvoice` sets `paymentRequest = null` whenever `paidMinor > 0` (deliberate MONEY-PATH guard: the EVM scanner only matches the original amount+tag total, so a wallet payer would overpay). It returns `walletCheckout: 'unavailable_after_partial'` and `amountDueMinor` = remaining. So a partly paid invoice gets NO payable wallet request, by design; the only way to pay the rest is from a Suwappu account (`payInvoice` with the remaining amount). Void/paid: `paymentRequest null`, `walletCheckout 'unavailable'`, `amountDueMinor '0'`. The shared type `PublicInvoice.paymentRequest` in `lib/bankApi.ts` is still non-null (read-only for me, see Requests).

## Status
In progress.

## Requests
- `lib/bankApi.ts` `PublicInvoice`: make `paymentRequest: PaymentRequest | null`, add `amountDueMinor: string` and `walletCheckout?: 'available' | 'unavailable_after_partial' | 'unavailable'`. The page reads them through a local widened type until then.
- `PublicInvoice` has no issuer name, so the page cannot show "<issuer> requests". It shows the Suwappu mark + "Payment request".
