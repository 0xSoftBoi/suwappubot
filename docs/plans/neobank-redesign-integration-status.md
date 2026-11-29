# Neobank redesign: integration pass status

## Done
- 1a Receive imported directly; ReceivePlaceholder.tsx deleted.
- 1b PublicInvoice widened in lib/bankApi.ts; local type removed from PayInvoice.tsx.
- 1c More links Payments as three entries (?tab=invoices|escrow|streams).

## In progress
- 1d native selects (BusinessExtra, PayrollExtra), 2 duplication, 3 Needs you, 4 escrow payee, 5 sweep, 6 build and renders.
