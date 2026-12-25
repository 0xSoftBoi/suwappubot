-- Copy trading: failure breaker state per follow.
-- Mirrors database/db.py:_add_copy_trading_columns (idempotent, ADR 0003).
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "consecutive_failures" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "auto_paused_at" timestamp;
