CREATE TABLE IF NOT EXISTS "bank_web_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_type" varchar(24),
	"owner_id" varchar(64),
	"kind" varchar(12) NOT NULL,
	"method" varchar(8) NOT NULL,
	"route" varchar(200) NOT NULL,
	"path" varchar(400) NOT NULL,
	"body_hash" varchar(64) NOT NULL,
	"body" jsonb,
	"idempotency_key" varchar(160),
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"code" varchar(8),
	"binding_hash" varchar(64),
	"expires_at" timestamp NOT NULL,
	"decided_at" timestamp,
	"consumed_at" timestamp,
	"requester_ip" varchar(64),
	"requester_ua" varchar(400),
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_web_approvals_owner" ON "bank_web_approvals" ("owner_type","owner_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_web_approvals_expires" ON "bank_web_approvals" ("status","expires_at");
