CREATE INDEX IF NOT EXISTS "ix_bank_transfers_from_created" ON "bank_transfers" ("from_account","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_transfers_to_created" ON "bank_transfers" ("to_account","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_earn_ops_owner_created" ON "bank_earn_ops" ("owner_type","owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_earn_snap_acct_taken" ON "bank_earn_snapshots" ("savings_account_id","taken_at");--> statement-breakpoint
-- Fee enrichment lookup (BankFeedService.enrich): partial expression index, only rows that are fee transfers.
CREATE INDEX IF NOT EXISTS "ix_bank_transfers_fee_of" ON "bank_transfers" ((metadata->>'feeOfTransferId')) WHERE metadata->>'feeOfTransferId' IS NOT NULL;
-- NOTE (CONCURRENTLY): drizzle-kit runs a migration file in ONE transaction and database/bank_ddl/__init__.py runs each module inside
-- db_engine.begin(); CREATE INDEX CONCURRENTLY cannot run in a transaction, so no bank_ddl/migration index can be concurrent today.
-- These are plain IF NOT EXISTS builds (SHARE lock: writes to bank_transfers wait for the build). Assumption: bank_transfers is still
-- small (well under ~1M rows, build < a few seconds). If it grows, build the indexes by hand with CONCURRENTLY before deploying.
