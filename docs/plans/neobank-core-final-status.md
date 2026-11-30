# Neobank core flows: final pass (status)

## To-do (updated after each item)
| # | Item | State |
|---|---|---|
| 1 | Types/clients in lib/bankApi.ts for round 3/4 fields | DONE (SummaryAccount displayName/holds/gas, onchain inFlight*, FeedItem failureReason/fx/subCent, GasPreflight, TransferQuote, typed remitQuote incl. recipientKind, PublicInvoice paidAt/payments) |
| 3 | Send review gas gating (MONEY-PATH), fee line, claim expiry, Needs-ETH hint | code DONE (Send.tsx GasBlockSheet/feeRows; BankHome row + AccountDetail + Send hint); not yet seen live |
| 2 | See items | code DONE (displayName on home/calc sheet/detail title; HoldBreakdown in Why sheet; SyncNote in-flight in/out; subCent full precision; failureReason text; fx legs in tx sheet); not yet seen live |
| 4 | Get paid | code DONE (PayInvoice Hero Paid {date}, PaymentsList for paid+partial; pay result Share receipt with link; Send done Share receipt text only (no public receipt URL exists)) |
| 6 | Real-stack run incl. hardhat_mine confirmed states | todo |
| 5 | Funnel tracking | DONE (track.ts, MoneyAction `onOutcome`, docs/plans/neobank-funnel-events.md) |

Build green; tsc filter empty (after items 1-5).

## MONEY-PATH
- Send review is BLOCKED (no Send button) when quote `gas.required && sufficient === false`. `sufficient === null`/missing gas: allowed with a note.
- Quote request now sends `recipientKind` (read-only quote; the send request body, intent and idempotency code are unchanged).
- MoneyAction gained an optional `onOutcome` callback (analytics only).
