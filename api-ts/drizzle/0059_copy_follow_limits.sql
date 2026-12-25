-- Copy trading: lifetime spend cap, loss limit and pause state per follow.
-- Mirrors database/db.py:_add_copy_trading_columns (idempotent, ADR 0003).
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "total_limit_usd" double precision;--> statement-breakpoint
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "stop_loss_usd" double precision;--> statement-breakpoint
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "copy_started_at" timestamp;--> statement-breakpoint
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "paused_at" timestamp;--> statement-breakpoint
ALTER TABLE "copy_follows" ADD COLUMN IF NOT EXISTS "pause_reason" varchar(20);
