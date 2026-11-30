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

Status at this checkpoint: Postgres up, migrations applied, api-ts booted (:8123), Hardhat fork + signer stand-in up. Nothing seeded yet; no endpoint called yet; no failures so far other than api-ts needing PG `ssl=on` (fixed by restarting PG with `-c ssl=on`, env issue, not a code bug).
Code read so far (BankOverviewService, BankFeedService); candidate suspects to verify live: feed `cur()` cursor compare uses `::timestamp` with 6-digit text; `resolveRecipient` rate limit is per owner (20/min) plus ipRateLimit(30); inbox claim match.
Next: seed script (scratchpad live/seed.ts), check script (live/check.ts), then fix-and-rerun loop.

(appended below)
