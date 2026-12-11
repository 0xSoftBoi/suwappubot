"""Bank wallet sign-in: single-use SIWE nonces + wallet columns on web sessions/approvals (mirrors api-ts drizzle 0056)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        """CREATE TABLE IF NOT EXISTS bank_wallet_login_nonces (
            nonce VARCHAR(64) PRIMARY KEY,
            address VARCHAR(42) NOT NULL,
            chain_id INTEGER NOT NULL,
            message_hash VARCHAR(64) NOT NULL,
            expires_at TIMESTAMP NOT NULL,
            consumed_at TIMESTAMP,
            ip_masked VARCHAR(64),
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_bank_wallet_login_nonces_address ON bank_wallet_login_nonces (address, consumed_at, expires_at)",
        "ALTER TABLE bank_web_sessions ADD COLUMN IF NOT EXISTS auth_method VARCHAR(12) NOT NULL DEFAULT 'telegram'",
        "ALTER TABLE bank_web_sessions ADD COLUMN IF NOT EXISTS wallet_address VARCHAR(42)",
        "ALTER TABLE bank_web_sessions ADD COLUMN IF NOT EXISTS wallet_chain_id INTEGER",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS requester_auth_method VARCHAR(12)",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS requester_wallet VARCHAR(42)",
        # Security round (drizzle 0058): browser-binding hash on the nonce, creating session's chain on the approval.
        # (wallets.ownership_proof / proof_chain_id / proved_at are added + backfilled once in database/db.py:_ensure_schema.)
        "ALTER TABLE bank_wallet_login_nonces ADD COLUMN IF NOT EXISTS binding_hash VARCHAR(64)",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS requester_wallet_chain_id INTEGER",
    ]
