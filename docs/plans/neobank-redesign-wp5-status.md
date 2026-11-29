# Neobank redesign: WP5 Get paid status

Files: `terminal/src/routes/bank/Payments.tsx`, `components/bank/EscrowDetail.tsx`, `components/bank/StreamsPanel.tsx`, new `components/bank/getPaidKit.tsx` (account picker sheet, stepped FlowScreen, link QR, timeline, progress).

## Done (code-complete, `bun run build` green)
- Payments.tsx: "Get paid" with Segmented Invoices / Escrow / Streams (`?tab=` deep link). Invoices grouped by state with outstanding total; stepped create (who/what, amount or line items, review, share link + QR); detail sheet with share, progress, publish, void behind a confirm sheet; pay flow with account picker; accept invoice. Escrow list and stepped create (ends in MoneyAction).
- EscrowDetail.tsx: timeline of who holds the money, role-aware actions, input sheets then MoneyAction (refund is destructive).
- StreamsPanel.tsx: rows with rate and streamed-so-far, detail with progress, pause/resume, stop (confirm), pay out now, usage, advance; stepped create.

## Remaining
- Visual review of screenshots (harness `scratchpad/design/harness/wp5.cjs`, shots in `scratchpad/design/wp5/`): invoice list and detail looked right at 390; escrow, streams, create flows and 360x640 still to be inspected. Some harness steps failed on a selector and need a re-run.

## Requests
- WP1: More could link Payments three ways: `/bank/payments?tab=invoices|escrow|streams`.

## Deviations
- Create invoice sends `lineItems` when the user itemises (API already accepts it); otherwise request bodies unchanged.
- Escrow create keeps raw payee user ID / account ID fields (no directory exists).
