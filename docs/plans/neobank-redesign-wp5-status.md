# Neobank redesign: WP5 Get paid status

Files: `terminal/src/routes/bank/Payments.tsx`, `components/bank/EscrowDetail.tsx`, `components/bank/StreamsPanel.tsx`, new `components/bank/getPaidKit.tsx` (account picker sheet, stepped FlowScreen, link QR, timeline, progress).

## Status
In progress (initial write). See bottom for final state.

## Requests
- WP1: More could link `Payments` three ways: `/bank/payments?tab=invoices|escrow|streams` (Payments reads `?tab=`).
