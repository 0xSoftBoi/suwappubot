# Neobank core flows 2 and 3: send money, get paid (status)

State at this write: analysis done, real stack and a temp vite proxy running, only two additive type edits landed. No UI behaviour has changed yet. Everything below marked REMAINING is not built.

Real stack: api-ts :8123 via a temp vite config in the scratchpad (`core-run/vite.live.config.ts`, port 5231, nothing committed).

## Findings that change the plan
- `POST /remittance/quote` returns `{ quote: {...} }`. The old UI read fields off the wrapper, so Fee / They get never rendered against a real server.
- Without a `rail`, the quote is always fee `0`, receive = send, `eta: 'immediate'`. `BankRemittanceService.send` has no fee leg, so no fee is taken from the source asset for user, address or claim sends. Max = `availableMinor` exactly.
- `GET /accounts` has no `availableMinor`; only `/summary` does. Send must read it from `/summary`.
- Claim expiry is only known after creation (`remittance.claimExpiresAt`); the quote does not return it.
- Address-send network gas is not quoted by the server.

## Teardown items (Flow 2)
- REMOVE 1 duplicate claim CTA: REMAINING
- REMOVE 2 Network row on user sends: REMAINING
- REMOVE 3 Arrives row on claim: REMAINING
- REMOVE 4 Between your accounts: REMAINING
- REMOVE 5 Share receipt on pending: REMAINING
- REMOVE 6 duplicate "you can close this": REMAINING
- REMOVE 7 separate claim-setup screen: REMAINING
- FIX 1 failure state: REMAINING
- FIX 2 claim result primary Share: REMAINING
- FIX 3 quote guard: REMAINING
- FIX 4 who pays fee: SKIPPED (product decision, MONEY-PATH)
- FIX 5 bound prefill: REMAINING
- FIX 6 recipient name: REMAINING
- FIX 7 Available label: REMAINING
- FIX 8 View details: REMAINING
- FIX 9 claim review expiry: SKIPPED (server gives no expiry before creation, see Requests)

## Teardown items (Flow 3)
- REMOVE 1-6 and FIX 1-10: all REMAINING.

## Specific-work bullets
- Done: `recipientRef` added to `RecipientResolution` and `RecentRecipient` types in `lib/bankApi.ts` (additive).
- Everything else: REMAINING.

## Numbers (screen figure -> API field -> matches)
Not yet run.

## Requests (api-ts)
- Quote should return the claim TTL / expiry so the claim review can show "Expires {date}" before creation.
- No fee quote exists for address sends (network gas). Max = available with an honest note.
- Resolve and recents responses should be confirmed to carry `recipientRef` (types assume it).

## Not verified on the real stack
All scenarios.
