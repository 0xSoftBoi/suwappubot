> Superseded note: the `userId` request below conflicts with the privacy-preserving recipient contract. The picker should send `recipientRef` as `payeeRef`; do not reintroduce internal `userId`.

# Neobank UI data wiring (terminal) - status

Wires `terminal/src/*/bank` to `GET /summary`, `/inbox`, `/feed`, `/recipients/resolve`, `/recipients/recent`, card `last4/brand/exp`, credit `health.suggestedMaxBorrowMinor/bufferBps/asOf`. Contracts: `neobank-data-overview-status.md`, `neobank-data-feed-status.md`. Request bodies, intent fingerprints, auth untouched. No tests, commits, deploys.

## Checklist (priority order)
1. [x] bankApi.ts clients + types + hooks (summary, inbox, feed, resolve, recent; Card + credit health fields)
2. [x] Home from /summary (hero, accounts, earnings, freshness, excluded, holds, exact-amount sheet)
3. [x] Needs you from /inbox (home + See all), old stitching removed
4. [x] Activity from /feed (infinite scroll, filters, detail sheet, partial)
5. [ ] Recipients: Send + Escrow create pickers
6. [ ] Cards face + Credit safe-borrow
7. [ ] Reliability (focus refetch, invalidate after money actions, keepPreviousData, error vs empty, age >5 min)
8. [ ] ListRow pill height, Claim gutter
- [ ] Fixtures/screens in scratchpad/design/wire, build green, tsc filter empty

## Notes
(kept current below)

- 1-4 coded: bankApi.ts types+clients, hooks/bank/useBankData.ts (summary/inbox/feed infinite/resolve/recent), components/bank/overview.tsx (freshness, stale banner, exact sheet, inbox rows), activity.tsx (FeedList/FeedDetail), routes NeedsYou (/bank/needs-you), Activity, AccountDetail, BankHome. useBankQuery now refetches on focus/reconnect by default.

## Status (updated after contract change)
- Done: 1 (clients/types/hooks), 2 (home from /summary), 3 (inbox: home + /bank/needs-you), 4 (feed: Activity, home preview, AccountDetail; old describeTransfer removed).
- In progress: 5 recipients (Send who-step, Escrow create). Remaining: 6 cards/credit, 7 reliability sweep (focus refetch default is in useBankQuery; invalidation of ['bank'] covers summary/inbox/feed), 8 ListRow pill height + Claim gutter, fixtures + screenshots, final build/tsc.
- Contract change coded against: `/recipients/resolve` accepts only @handle / handle / address (numeric Telegram ids rejected). UI never sends a numeric id to resolve; digits-only input is treated as "not a handle" and not looked up. Only displayName, handle, kind, firstTime, accounts[{id,asset,chain}] are used for display.

## Requests (for the api-ts owner)
- Escrow create body is `payee: { ownerType: 'user', ownerId }` + `payeeAccountId`. `ownerId` is the internal Suwappu user id, so the escrow picker needs `userId` on a resolved user (kind 'user') in the trimmed response, or the escrow create endpoint must accept a handle. Until then the picker reads `userId` only for escrow, and falls back to the manual Advanced fields when it is absent.
