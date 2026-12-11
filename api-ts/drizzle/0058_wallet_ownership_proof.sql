DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'wallets' AND column_name = 'ownership_proof') THEN
	ALTER TABLE "wallets" ADD COLUMN "ownership_proof" varchar(24);
	ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "proof_chain_id" integer;
	ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "proved_at" timestamptz;
	-- One-time, conservative backfill (see docs/plans/neobank-wallet-security-fixes-status.md): ONLY rows the sign-in itself created.
	UPDATE wallets w SET ownership_proof = 'signin_legacy', proved_at = w.created_at
	FROM users u
	WHERE u.id = w.user_id AND u.telegram_id IS NULL AND w.ownership_proof IS NULL
		AND w.wallet_provider IN ('external', 'ledger') AND w.encrypted_private_key IS NULL AND w.turnkey_sub_org_id IS NULL AND w.turnkey_wallet_id IS NULL
		AND ((w.chain_type = 'evm' AND u.username = 'web_' || left(lower(w.address), 8)) OR (w.chain_type = 'solana' AND u.username = 'sol_' || left(w.address, 8)))
		AND (SELECT count(*) FROM wallets x WHERE x.user_id = w.user_id) = 1;
END IF;
END $$;--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "proof_chain_id" integer;--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "proved_at" timestamptz;--> statement-breakpoint
ALTER TABLE "bank_wallet_login_nonces" ADD COLUMN IF NOT EXISTS "binding_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "bank_web_approvals" ADD COLUMN IF NOT EXISTS "requester_wallet_chain_id" integer;
