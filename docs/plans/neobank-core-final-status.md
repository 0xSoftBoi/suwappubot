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

## Final state: ALL items done; build green; tsc filter empty
Added after review: `boundRecipient` (claim result: "Locked to {name}" / "Anyone holding @handle on Telegram can claim this", optional, defensive; NOT seen live, server field not present yet), `issuerVerified` (name shown with " · name provided by the requester" unless true; not seen live).
User-controlled text audit (grep over components/bank, routes/bank, hooks/bank, lib/bank*): no dangerouslySetInnerHTML on user text (only `ui/Flow.tsx:87`, a QR SVG produced by the `qrcode` lib from a link). `href` uses only: server `explorerUrl` (guarded by `^https://`), `TELEGRAM_BOT_URL`, BankShell `href` prop (code constants). displayName, names, memos, issuerName, handles render only as React text children. Nothing user-controlled in src.
Fix from LOOK: paid pay page showed "Acceptance: Waiting for the payer"; hidden when paid.

## Real-stack run (shots: scratchpad design/core/final/, sheet0/sheet1/sheet360.png, run.json run2.json run3.json)
Mining: hardhat_mine 0x10 then 1 block / 3s x8 (+2): blocks 64326219 -> 64326247 and again after the second send. Note: run 1 hit an api-ts that predated round 4 (quote had no `gas`: review correctly fell back to "Couldn't check the network fee"); the gas items were re-run (r390/r360) after the API restart.
- Confirmed seen: A send 1.5 -> B tx sheet "Complete" with tx hash + explorer; B's feed "From @alice_a +$1.50" Complete; invoice 2KNN... paid via pay page: public page "Paid in full · Paid Nov 30, 2026, 5:33 PM" + Payments received +$40.00 (no explorer link: bank-transfer payment has no txHash); A account "Matches the network"; A home total $481.03 -> $440.01 after $40 pay + escrow $1 + sends.
- Zero-ETH: user C wallet 0x66BA...Ff6C ETH set 0x0, restored to 0xde08deef34138f5 (value before and after identical, both sizes). Home row "Needs ETH to send", amount-step hint, review BLOCKED ("Not enough ETH...", has 0 ETH, needs about 0.00020332 ETH more, address + Copy, "Send as a claim link instead", no Send button).
- Failed item: real C -> @bob_b send with 0 ETH returned remittance failed; feed item failureReason INSUFFICIENT_GAS; sheet shows "Not enough ETH in this wallet to pay the network fee. Nothing was sent."
- First-time recipient: C -> @bob_b (resolve firstTime true; A/B recipients are all false): warning shown in review.
- Escrow via picker: @bob_b picked, payeeRef sent, "Funded", escrow_fund confirmed in feed.
- Not seen: non-empty holds, non-zero in-flight, fx item, sub-cent yield row on live data (code paths only), boundRecipient, issuerVerified, partially-paid pay page, explorer link on a payment.

## Numbers (screen -> API)
| Screen | API field |
|---|---|
| Review fee "about 0.00013555 ETH" | quote.gas.estimatedWei 135542500542170 (ceil 8dp, BigInt) |
| Block "needs about 0.00020332 ETH more", "has 0 ETH" | gas.shortfallWei 203313750813255 (ceil 8dp), balanceWei 0 |
| Claim review "Expires Dec 7" | quote.claimExpiresAt |
| Review $1.50 / tx sheet $1.50 | quote.sendAmountMinor / feed amountMinor 1500000 |
| Pay "Paid Nov 30 5:33 PM", +$40.00 | invoice.paidAt, payments[0].confirmedAt/amountMinor 40000000 |
| Home totals | summary.total.totalMinor (C $67.97 = 6797 pre-restore) |
| C row "Needs ETH to send" | summary account.gas.lowForSend |

## Requests (api-ts)
1. The confirmed tx sheet shows NO network fee row: feed `feeMinor` is absent for transfers and the ETH gas actually paid is not exposed. So "review fee == transaction-sheet fee" cannot hold today. Need feed item `networkFee { asset, amountWei }` (actual) for the sheet.
2. Three "Claim link sent $0.01" feed rows appeared for A during the run (5:33 PM, no txHash): not created by this UI; please check source.
3. Earn-op failures still lack failureReason.
