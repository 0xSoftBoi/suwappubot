# Neobank data endpoints: live run (local PG + Hardhat Base fork)

Local only. DB `suwappu_data_live` on PG16 :5433 (data dir `/var/lib/pgbank/data`, started with `-c ssl=on` because api-ts forces `ssl: 'require'`), api-ts from source on :8123, Hardhat fork of Base on :8545, signer stand-in on :8099. Scripts in the scratchpad `live/` dir (see its README.md).

## Setup

| Step | Result | Evidence |
|---|---|---|
| Postgres 16 data dir survived container restart | PASS | restarted with pg_ctl on :5433 |
| `drizzle-kit migrate` on fresh DB `suwappu_data_live` | PASS | 46 journal entries applied (journal tops out at 0048 file; `ix_bank_transfers_from_created`, `ix_bank_earn_snap_acct_taken` present) |
| api-ts boot from working tree :8123 | PASS | `/health` db connected |
| Hardhat Base fork :8545 | PASS | chainId 0x2105 reachable via proxy |

## Checks

Status at this checkpoint (UPDATED): stack up (PG :5433, api-ts :8123, Hardhat fork :8545, signer :8099). SEEDED (scripts seed1..seed5.ts in scratchpad live/, state.json holds ids): users A alice_a (tg 2001), B bob_b (2002), C carol_c (2003); agent key; USDC/base accounts for A,B,C,agent; EURC/base for A (non-USD); funded via fork storage + real sync-deposit; 5 internal transfers with memos (A<->B, B->C, A->C); claim link A->carol_c (bound, metadata.claimFor.username) and an unbound one; B->A invoices (open 40 USDC; overdue 9 USDC); escrow A->B 20 USDC; org "Bob Studio" (B owner, A approver, payroll_run policy) with a pending payroll_run approval request; earn deposit A 100 USDC into Gauntlet USDC Prime on the fork (confirmed). NO endpoint checks have been run yet (PENDING: summary, inbox, feed walk, resolve, recent, credit).

Environment notes (not code bugs): (1) api-ts forces `ssl: 'require'`, PG restarted with `-c ssl=on`. (2) Fresh `drizzle-kit migrate` alone lacks python-owned columns on `users` (404 User not found), so DB was cloned schema-only from `suwappu_drizzle_first` + its migrations table, then `drizzle-kit migrate` applied through 0048 (journal idx 45, 46 entries).

HAND-INSERTED/EDITED rows: users, wallets (Turnkey unavailable), `agents.metadata` internal wallet ids; one `bank_accounts` org checking row (org custody provisioning needs Turnkey; reuses B's wallet); `bank_invoices.due_at` backdated 20 days for the overdue invoice (API rejects past dueAt); `bank_payroll_runs` reassigned to the org (HTTP cannot create org-owned runs), earlier malformed `bank_approval_requests` row deleted and recreated via API. Everything else went through the real API.
Code read so far (BankOverviewService, BankFeedService); candidate suspects to verify live: feed `cur()` cursor compare uses `::timestamp` with 6-digit text; `resolveRecipient` rate limit is per owner (20/min) plus ipRateLimit(30); inbox claim match.
Next: seed script (scratchpad live/seed.ts), check script (live/check.ts), then fix-and-rerun loop.

(appended below)

## Results (final)

Scripts: scratchpad `live/check.ts` (`bun check.ts [summary|inbox|feed|resolve]`), seed1..5.ts, cr2.ts. README in `live/README.md`. Routes are `/webapp/bank/{summary,inbox,feed,recipients/resolve,recipients/recent}` (no `/app/` segment).

| Check | Result | Evidence |
|---|---|---|
| summary A/B/C/agent: HTTP 200, per-account ledger sum == balance_minor (BigInt, SQL) | PASS | all accounts in_sync, no drift |
| summary: available = balance - holds | PASS | holds 0 everywhere; formula path executed for every account (no active holds seeded; not exercised with nonzero holds) |
| summary: total == sum of reporting values; each value within 1 cent of independent BigInt (bal*rate) | PASS | rate 0.999611 USDC (live price feed `prices.ts:usd`, not a peg), EURC 1.087; A total 56102 cents. Note the total sums per-account rounded values (up to 1 cent off vs rounding the grand total) |
| summary: excluded assets listed | NOT EXERCISED | every seeded asset had a live rate, `excluded=[]`; no asset without a rate could be funded on the fork |
| inbox A: approval, 2 invoice_due (overdue critical first), payroll_funding | PASS | counts match seed |
| inbox B: 1 overdue receivable, no approval for requester | PASS | |
| inbox C: only the bound claim (15 USDC), not the unbound one | PASS | |
| inbox agent: empty, no failures | PASS | |
| feed walk limit=5 as A/B/C/agent: no duplicates, no gaps vs limit=100, stable desc order | PASS | A 10 items/2 pages, B 6, C 3, agent 1 |
| feed: insert transfer mid-walk | PASS | no dups, all baseline items still present, new row not injected into old pages |
| feed: counterparty/item key sets | PASS | counterparty keys only kind,name,handle(user); no address on user counterparties; item keys fixed set |
| feed: B cannot see A->C transfer or claim; C cannot see A<->B | PASS | |
| feed: B passes A's accountId | PASS | 404 NOT_FOUND |
| feed: types filter, bad cursor | PASS | 200 / 400 |
| resolve: exact, other case, @handle, unknown, prefix `bob`, `%`, `_`, `bob_%`, quotes, SQLi strings | PASS | only exact (case-insens) matches; wildcards never match |
| resolve rate limit | PASS | 429 after 30/min per IP (`ipRateLimit(30)`); the in-service 20/min owner limiter is behind it |
| recent A/B/C/agent | PASS | A: Bob (3), Carol (1); C and agent empty |
| credit: open WETH-collateral line (0.5 WETH on fork), `suggestedMaxBorrowMinor` | PASS | collateral value 820299746 = 0.5e18 * oracle 1.6406e27/1e36; max 705457781 = 86% LLTV; suggested 634912002 = 90% of max (floor) |

### Bugs found

1. FIXED `api-ts/src/services/bank/BankFeedService.ts` (~L361 and the `case 'transfer'` title in `enrich`, ~L505): on-chain deposit syncs (`type='onchain'`, `from_account` null, `metadata.deposit=true`) rendered as "From Unknown" with counterparty `Unknown`. Now counterparty `{kind:'address', name:'On-chain deposit'}` and title "On-chain deposit".
2. Observations NOT changed (design calls): (a) summary total includes the user's claim-escrow and escrow sub-accounts (money in flight is counted as theirs); (b) inbox `payroll_funding` says "ready to execute" for a draft run whose approval is still pending; (c) an assertion of mine (claim_expiring) was wrong: that source only lists <48h.
3. Environment (not code): fresh migrate DB lacks python-owned `users` columns; PG needed `ssl=on`; `audit_logs` write fails in this DB (`entry_hash`; non-fatal, logged).

SQL in these services passed first time against real PG16 (no wrong columns/casts/cursor-precision bugs found). `cd api-ts && bun run check` green. Not touched per instruction: resolve numeric Telegram-id path.
