"""Bank web sessions (one row per signed-in browser) + login-approval hardening columns (mirrors api-ts drizzle 0054)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        """CREATE TABLE IF NOT EXISTS bank_web_sessions (
            id TEXT PRIMARY KEY,
            owner_id VARCHAR(64) NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMP NOT NULL,
            last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMP,
            ua VARCHAR(400),
            ip_masked VARCHAR(64),
            login_approval_id TEXT
        )""",
        "CREATE INDEX IF NOT EXISTS ix_bank_web_sessions_owner ON bank_web_sessions (owner_id, revoked_at, expires_at)",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS code_attempts INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS init_data_hash VARCHAR(64)",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_bank_web_approvals_init_data ON bank_web_approvals (init_data_hash) WHERE init_data_hash IS NOT NULL",
    ]
