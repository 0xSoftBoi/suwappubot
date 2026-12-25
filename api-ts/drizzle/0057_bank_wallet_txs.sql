CREATE TABLE IF NOT EXISTS "bank_wallet_txs" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"owner_id" varchar(64) NOT NULL,
	"wallet" varchar(42) NOT NULL,
	"chain_id" integer NOT NULL,
	"tx_hash" varchar(66) NOT NULL,
	"asset" varchar(16) NOT NULL,
	"to_address" varchar(42) NOT NULL,
	"amount_minor" varchar(80) NOT NULL,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"block_number" varchar(24),
	"checked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ux_bank_wallet_txs_hash" ON "bank_wallet_txs" ("chain_id","tx_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ix_bank_wallet_txs_owner" ON "bank_wallet_txs" ("owner_id","created_at");
