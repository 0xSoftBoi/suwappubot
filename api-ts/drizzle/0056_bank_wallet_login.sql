CREATE TABLE IF NOT EXISTS "bank_wallet_login_nonces" (
	"nonce" varchar(64) PRIMARY KEY NOT NULL,
	"address" varchar(42) NOT NULL,
	"chain_id" integer NOT NULL,
	"message_hash" varchar(64) NOT NULL,
	"expires_at" timestamp NOT NULL,
	"consumed_at" timestamp,
	"ip_masked" varchar(64),
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_wallet_login_nonces_address" ON "bank_wallet_login_nonces" ("address","consumed_at","expires_at");--> statement-breakpoint
ALTER TABLE "bank_web_sessions" ADD COLUMN IF NOT EXISTS "auth_method" varchar(12) DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_web_sessions" ADD COLUMN IF NOT EXISTS "wallet_address" varchar(42);--> statement-breakpoint
ALTER TABLE "bank_web_sessions" ADD COLUMN IF NOT EXISTS "wallet_chain_id" integer;--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "requester_auth_method" varchar(12);--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "requester_wallet" varchar(42);
