CREATE TABLE IF NOT EXISTS "bank_reconcile_state" (
	"address" varchar(128) NOT NULL,
	"chain" varchar(32) NOT NULL,
	"asset" varchar(16) NOT NULL,
	"ledger_sum_minor" numeric(78,0) DEFAULT '0' NOT NULL,
	"onchain_minor" numeric(78,0),
	"in_flight_out_minor" numeric(78,0) DEFAULT '0' NOT NULL,
	"in_flight_in_minor" numeric(78,0) DEFAULT '0' NOT NULL,
	"delta_minor" numeric(78,0),
	"unrealized_yield_minor" numeric(78,0) DEFAULT '0' NOT NULL,
	"status" varchar(12) DEFAULT 'unknown' NOT NULL,
	"block_number" numeric(78,0),
	"checked_at" timestamp,
	"first_drift_at" timestamp,
	"consecutive_drift_count" integer DEFAULT 0 NOT NULL,
	"last_error" text
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ux_bank_reconcile_state" ON "bank_reconcile_state" ("address","chain","asset");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_reconcile_state_status" ON "bank_reconcile_state" ("status");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bank_reconcile_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"job" varchar(32) NOT NULL,
	"started_at" timestamp NOT NULL,
	"finished_at" timestamp,
	"outcome" varchar(12) DEFAULT 'running' NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_reconcile_runs_job" ON "bank_reconcile_runs" ("job","started_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bank_invariant_results" (
	"check_name" varchar(48) PRIMARY KEY NOT NULL,
	"violations" integer DEFAULT 0 NOT NULL,
	"sample_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp NOT NULL,
	"error" text
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bank_integrity_alerts" (
	"alert_key" varchar(200) PRIMARY KEY NOT NULL,
	"severity" varchar(12) NOT NULL,
	"title" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_raised_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"resolved_at" timestamp
);
