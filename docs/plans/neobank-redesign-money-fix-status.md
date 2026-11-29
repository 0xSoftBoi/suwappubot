# Neobank redesign money fix status (build green, tsc clean in bank files)

| # | Finding | Fix | file:line |
|---|---|---|---|
| 1 | MoneyAction row-derived key | required `intent` prop; all 25 callers pass ids + base-unit fingerprints; Credit/Earn/Convert restored to 0443ebf field sets | components/bank/MoneyAction.tsx:36-48,57; Credit.tsx (LineAction, OpenLine); Earn.tsx:49 |
| 2 | open-line 409 | `conflictIsDefinitive` (409 = key used with different terms, nothing executed) resets key; global hook keeps 409 non-definitive (Send convention) | MoneyAction.tsx (onError); Credit.tsx OpenLine |
| 3 | Back/dismiss while pending | Sheet keeps BackButton entry with no-op while not dismissible | ui/Sheet.tsx:8,12 |
| 4 | exact amounts | AmountDisplay size lg is full precision; `exactMoneyText` for confirm labels; 2-dp truncation removed from payroll/bill/ramp labels | ui/AmountDisplay.tsx, format.ts, Credit/Convert/Send/Earn/Payroll*/BusinessExtra/Ramps |
| 5 | "Room before that limit" | relabelled "Until liquidation risk ... would put your collateral at risk"; no separate safe-borrow figure (API gives only lltv) | Credit.tsx LineBlock |
| 6 | claim token | already replaceState'd at HEAD (ClaimGate); now token held in memory, query key hashed, `/bank/claim` route shows "Open your link again" | routes/bank/index.tsx, Send.tsx Claim, useBankDomains.ts |
| 7 | sweep | see below | |

Item 7 (request bodies diffed against 0443ebf): Payroll run/approve/retry SAME body (no key sent; intent added); Payroll schedule + early pay SAME; Business org transfer SAME; bill schedule SAME (no key); Agents permissions SAME; StreamsPanel create/usage/advance/settle SAME; EscrowDetail SAME (no key); Ramps cash-out SAME (key fp unchanged; still own useIdempotencyKey); Payments pay-invoice DIFFERENT-BY-DESIGN (fromAcct.id = selected account, key now via MoneyAction intent); createInvoice DIFFERENT-BY-DESIGN (optional lineItems, in fp); PayInvoice SAME.
