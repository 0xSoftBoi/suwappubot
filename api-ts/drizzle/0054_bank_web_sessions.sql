CREATE TABLE IF NOT EXISTS "bank_web_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" varchar(64) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp,
	"ua" varchar(400),
	"ip_masked" varchar(64),
	"login_approval_id" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_web_sessions_owner" ON "bank_web_sessions" ("owner_id","revoked_at","expires_at");--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "code_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "init_data_hash" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ux_bank_web_approvals_init_data" ON "bank_web_approvals" ("init_data_hash") WHERE "init_data_hash" IS NOT NULL;
