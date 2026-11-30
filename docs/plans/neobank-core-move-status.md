# Neobank core flows 2 and 3: send money, get paid (status)

State: both flows built; `bun run build` green; tsc filter on `src/(routes|components|hooks|lib)/bank` empty. All four scenarios ran on the real stack at 390x844 and the pay/send/fail ones again at 360x640 (shots in scratchpad `design/core/{send,getpaid}`, API logs `design/core/run-*.json`). The fork does not mine, so every transfer stays pending/`submitted`; the pending result state is what was judged, and 'paid' was NOT reached.

Real stack: api-ts :8123 via a temp vite config in the scratchpad (`core-run/vite.live.config.ts`, port 5231, proxies only `/bank/app` and `/public`; nothing committed). The Telegram SDK script is blocked in the harness so the injected initData is not overwritten. No `/bank/app/*` response is intercepted or mocked.

## Findings that changed the plan
- `POST /remittance/quote` returns `{ quote }`; old UI read the wrapper, so Fee/They get never rendered against a real server. Fixed.
- Without a `rail` the quote is fee `0`, receive = send, `eta:'immediate'`. `BankRemittanceService.send` has no fee leg, so nothing but the amount leaves the source asset. Max = `availableMinor`. Review shows Fee / They get only when the server's receive + fee equals the amount exactly and differs from it; so today they are omitted for user/address/claim sends (fee 0). If the transaction sheet shows a nonzero fee for a send, the review would show the same quote fee; no client fee arithmetic.
- `GET /accounts` has no `availableMinor`; Send / escrow / pay page read it from `/summary`.
- Real bug found and fixed: `/recipients/resolve` wraps the result as `{ recipient }`; the client read the wrapper so every handle showed 'couldn't find'. `bankApi.resolveRecipient` now unwraps (additive).
- `firstTime` is false for B and C (A has sent to both), so the first-time warning could not be seen on a seeded user; an unknown handle returns found:false.
- Pay-from on the pay page and Send read `/summary` `availableMinor`; held funds are excluded.

## Teardown items (Flow 2)
- REMOVE 1 duplicate claim CTA: DONE (RecipientSearch hides the generic row while a not-found message shows)
- REMOVE 2 Network row on user sends: DONE (address sends only)
- REMOVE 3 Arrives row: DONE (removed everywhere; server eta is free text)
- REMOVE 4 Between your accounts: DONE
- REMOVE 5 Share receipt on pending: DONE (only on done)
- REMOVE 6 duplicate "close this": DONE
- REMOVE 7 claim-setup screen: PARTIAL (not-found handoff skips it and binds to the searched handle; generic claim row still uses the setup screen)
- FIX 1 failure state: DONE and seen live (422 INSUFFICIENT_AVAILABLE: error above the button, button 'Try again', Edit beneath, same idempotency intent)
- FIX 2 claim Share primary: DONE in code (Share primary, Done text, QR behind Show QR)
- FIX 3 quote guard: DONE
- FIX 4 who pays fee: SKIPPED (product decision, MONEY-PATH)
- FIX 5 bound prefill: DONE
- FIX 6 recipient name: DONE
- FIX 7 Available label + exact Use max: DONE (`ui/AmountInput.tsx`, shared by every caller; Max is now full precision, not floored to cents)
- FIX 8 View details: SKIPPED
- FIX 9 claim review expiry: SKIPPED (server returns the expiry only after creation; result shows "Expires {date}" from `claimExpiresAt`)

## Teardown items (Flow 3)
- Create link 3 -> 2 steps, amount first, account preselected: DONE. Result: amount, issuer/memo, due date, truthful networks (from response), Share primary, Done secondary, QR behind Show QR: DONE
- Escrow/Streams/"I owe" removed from the default Get paid entry (shown only with `?tab=`, as More links it): DONE
- Receive leads with @handle (Share/Copy) then address+QR under "From another wallet": DONE
- Pay page: reconciliation (items subtotal, adjustment, total, already paid, amount due), Suwappu first, wallet collapsed behind "Pay from another wallet instead" for a funded signed-in payer, serif label removed, partial units unified, no truncated item list, pay-from uses server availableMinor with "Not enough available" guard: DONE in code, not yet seen live
- Paid {date} and tx hash: SKIPPED (public invoice has no such fields; see Requests)
- Terminal status in hand trusted by MoneyAction: DONE (MONEY-PATH display only)
- Escrow `payeeRef` from `recipientRef` sent instead of `payee`, added to the intent fingerprint (MONEY-PATH); manual entry stays under Advanced: DONE in code, not run

## Numbers (screen figure -> API field -> matches)
| Screen | API | Match |
|---|---|---|
| Send "Available $329.25" | /summary A USD main availableMinor 329250000 | yes |
| Review/result "$1.50" | quote sendAmountMinor 1500000, send remittance.amountMinor 1500000 | yes |
| Fee / They get | quote feeMinor 0, receive 1500000 = amount; both omitted by design | yes |
| Available after send $327.75 | summary 327750000 (pending debit counted) | yes |
| Claim "$2.00", "$3.00", "Expires Dec 7" | remittance.amountMinor 2000000 / 3000000, claimExpiresAt 2026-12-07T17:08Z | yes |
| C claim preview "$3.00", C balance $65.00 | claim preview amountMinor 3000000 | yes |
| Failed send "$9,999,999.00", error | send 422 INSUFFICIENT_AVAILABLE (320750000 < 9999999000000); UI shows plain-language text, no raw numbers | yes |
| Payment link "$12.50" | invoice.amountMinor 12500000 | yes |
| Pay page "Amount due $12.50", wallet "12.500944 USDC" | amountDueMinor/amountMinor 12500000, paymentRequest.payAmountMinor 12500944 | yes |
| Pay-from "$308.25 / Available $308.25" | summary availableMinor | yes |
| Pay result "On its way $12.50" | pay response transferStatus 'submitted' | yes (pending, not paid) |
| B's feed | /feed shows 'Invoice ... from @alice_a 12500000 pending in', 'From @alice_a 1500000 pending in' | yes |

Fee consistency: Send review shows the quote's exact `feeMinor` only when nonzero and reconciled (receive + fee = amount); no client fee math. The quote fee is 0 for every non-rail send, as the transaction sheet shows no fee for these transfers.

## Requests (api-ts)
- Quote should return the claim expiry/TTL so the claim review can show "Expires {date}" before creation.
- No fee quote for address sends (network gas); Max = available.
- Public invoice should return `paidAt` and the payment tx hash for the paid state.
- Confirm `/recipients/resolve` returns `found:true` for seeded `@bob_b` (see finding above).

## Not verified on the real stack
- Confirmed/paid states (fork does not mine): pay page 'paid' wording, paid page after payment, Share receipt on done.
- First-time warning on a real first-time recipient; escrow create with `payeeRef` (not run); Receive on a user with Telegram username was checked via the injected username only.
- Claim by C worked (claim 200, 'Claimed. $3.00 is in C USD main').
- Real Telegram MainButton chrome (harness uses the in-page buttons); Share opens t.me share (not exercised).
- Unknown-handle claim link was created but, being bound to @nobody_zz, was not opened.
