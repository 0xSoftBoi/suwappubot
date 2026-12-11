# Core flow 1: See what I have - status

Files: `terminal/src/routes/bank/{BankHome,AccountDetail,Activity}.tsx`, `components/bank/{overview,activity,BankUI,humanError}.ts*`, `components/bank/ui/States.tsx`, `lib/bankApi.ts` (owner). No money-path code touched; nothing tagged MONEY-PATH. One call-behaviour change: account detail now calls the existing `syncDeposit` automatically (on open, every 45 s, on foreground) instead of via a button (teardown REMOVE 3).
Shots/logs: `scratchpad/design/core/see/` (`sheet1.png`, `sheet2.png`, `sheet360.png`, `network.log`, `rel-*.txt`). Run via a wrapper vite config (proxy `/bank/app` to :8123); repo config unchanged.

## Teardown items
| Item | State |
|---|---|
| REMOVE exact-amount row in tx sheet | done |
| REMOVE Activity quick action on account | done (replaced by "All activity" link at list header) |
| REMOVE "Check for a new deposit" | done: auto polling + "Last checked" line |
| REMOVE Network row on card tx | done |
| Needs you demoted | done: only an urgent top item sits above Accounts; otherwise below, 1 row + "See all N" |
| FIX failed tx: reason, where money is, Try again | partial: Try again + honest "reason isn't available yet"; no `failureReason` in feed (Request 1) |
| FIX card hold wording | done (no "3-4 days" claim; unverified) |
| FIX available as hero on account | done in code; NOT seen on real data (no seeded hold) |
| FIX home row currency on available/hold | done |
| FIX recent activity on home | done (3 rows + "All activity") |
| FIX conversion both legs | skipped: feed has one amount (Request 2) |
| FIX one fee rule | done: exact server fee; hidden on failed; Send review must show the same exact figure |
| FIX share receipt / send again | skipped (needs Send prefill owned by other builder) |
| FIX chip row fade | done |
| Held section, spendable-only total, valued 1:1, accrued-yield label, sync states, calc sheet | done |
| Errors: SOURCE_UNAVAILABLE / RATE_LIMITED / INTERNAL (+ correlation id) | done (humanError, ErrorState, ErrorBox); retry row keeps loaded pages. Not triggered on real stack |
| Reliability: focus refetch, keep data, age >5 min | verified: moved 1 USDC A to B in another process, refocused: hero $516.97 to $515.97, account $330.25 to $329.25, feed gained the row |

## Numbers (real stack, user A)
| Screen | API field | Match |
|---|---|---|
| Home total $517.96 | summary.total.totalMinor 51796 | yes |
| Calc sheet A USD main $331.12 / 331.25 | reporting.valueMinor / balanceMinor | yes (floor) |
| Held subtotal $39.97, items $14.99 / $4.99 / $19.99 | held.totalMinor, items[].reporting | yes |
| Rate 1 USDC = $0.999635, "as of" | reporting.rate / rateAsOf | yes |
| Account "Matches the network, checked just now" | freshness.reconcile[].onchain | yes |
| User B home $151.69, row "Settling" | summary B, onchain.status settling | yes; B settling banner "$2.00 in flight (2 transfers)" from `/accounts/:id/reconcile` deltaMinor / inFlightTransfers |
| Tx detail fee | feed feeMinor | no fee row on real rows (none returned) |
User B's screens contained none of A's accounts, feed rows or totals.

## Requests (api-ts)
1. Feed: `failureReason` and whether funds returned for failed items.
2. Feed: second leg (to-amount) on `fx` items.
3. Summary onchain: in-flight amount for `settling` (today only via reconcile endpoint).
4. Holds: breakdown (why held) per account.

## Not verified on real stack
Hold UI (no account has a hold), drift and unknown states (only settling/in_sync exist; drift code path unexercised), SOURCE_UNAVAILABLE/RATE_LIMITED/INTERNAL screens, failed/reversed/card tx sheets, assumed-peg label, yield label (month yield was 0), stale banner. Sub-cent yield rows show "+$0.00" (shared AmountDisplay, not changed).
