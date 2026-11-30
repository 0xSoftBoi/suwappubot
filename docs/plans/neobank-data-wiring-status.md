# Neobank UI data wiring (terminal) - status

Wires `terminal/src/*/bank` to `GET /summary`, `/inbox`, `/feed`, `/recipients/resolve`, `/recipients/recent`, card `last4/brand/exp`, credit `health.suggestedMaxBorrowMinor/bufferBps/asOf`. Contracts: `neobank-data-overview-status.md`, `neobank-data-feed-status.md`. Request bodies, intent fingerprints, auth untouched. No tests, commits, deploys.

## Checklist (priority order)
1. [ ] bankApi.ts clients + types + hooks (summary, inbox, feed, resolve, recent; Card + credit health fields)
2. [ ] Home from /summary (hero, accounts, earnings, freshness, excluded, holds, exact-amount sheet)
3. [ ] Needs you from /inbox (home + See all), old stitching removed
4. [ ] Activity from /feed (infinite scroll, filters, detail sheet, partial)
5. [ ] Recipients: Send + Escrow create pickers
6. [ ] Cards face + Credit safe-borrow
7. [ ] Reliability (focus refetch, invalidate after money actions, keepPreviousData, error vs empty, age >5 min)
8. [ ] ListRow pill height, Claim gutter
- [ ] Fixtures/screens in scratchpad/design/wire, build green, tsc filter empty

## Notes
(kept current below)
