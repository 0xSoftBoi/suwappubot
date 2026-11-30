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
