CREATE TABLE IF NOT EXISTS "agent_session_delegations" (
	"id" serial PRIMARY KEY NOT NULL,
	"agent_id" integer NOT NULL,
	"chain_id" integer NOT NULL,
	"owner_address" varchar(64) NOT NULL,
	"session_wallet_id" integer NOT NULL,
	"session_address" varchar(64) NOT NULL,
	"delegator_impl" varchar(64) NOT NULL,
	"swap_delegation" text NOT NULL,
	"gas_delegation" text,
	"per_tx_cap_wei" varchar(78) NOT NULL,
	"daily_cap_wei" varchar(78) NOT NULL,
	"period_start" timestamp NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"setup_tx_hash" varchar(255),
	"revoke_tx_hash" varchar(255),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"revoked_at" timestamp
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_agent_session_delegations_agent_chain" ON "agent_session_delegations" USING btree ("agent_id","chain_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_agent_session_delegations_active" ON "agent_session_delegations" USING btree ("agent_id","chain_id") WHERE status IN ('active', 'pending');
