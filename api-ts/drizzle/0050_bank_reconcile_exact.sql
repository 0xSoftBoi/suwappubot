ALTER TABLE "bank_reconcile_state" ALTER COLUMN "status" TYPE varchar(24);--> statement-breakpoint
ALTER TABLE "bank_reconcile_state" ADD COLUMN IF NOT EXISTS "explained_minor" numeric(78,0);--> statement-breakpoint
ALTER TABLE "bank_reconcile_state" ADD COLUMN IF NOT EXISTS "unexplained_minor" numeric(78,0);--> statement-breakpoint
ALTER TABLE "bank_reconcile_state" ADD COLUMN IF NOT EXISTS "explained_transfer_ids" jsonb;
