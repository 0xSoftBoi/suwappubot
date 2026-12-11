ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "code_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "viewer_id" varchar(64);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_web_approvals_created" ON "bank_web_approvals" ("owner_type","owner_id","created_at");
