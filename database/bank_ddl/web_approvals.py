"""Bank web approvals: browser actions / sign-ins approved in Telegram (mirrors api-ts drizzle 0053)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        """CREATE TABLE IF NOT EXISTS bank_web_approvals (
            id TEXT PRIMARY KEY,
            owner_type VARCHAR(24),
            owner_id VARCHAR(64),
            kind VARCHAR(12) NOT NULL,
            method VARCHAR(8) NOT NULL,
            route VARCHAR(200) NOT NULL,
            path VARCHAR(400) NOT NULL,
            body_hash VARCHAR(64) NOT NULL,
            body JSONB,
            idempotency_key VARCHAR(160),
            summary JSONB NOT NULL DEFAULT '{}'::jsonb,
            status VARCHAR(12) NOT NULL DEFAULT 'pending',
            code VARCHAR(8),
            binding_hash VARCHAR(64),
            expires_at TIMESTAMP NOT NULL,
            decided_at TIMESTAMP,
            consumed_at TIMESTAMP,
            requester_ip VARCHAR(64),
            requester_ua VARCHAR(400),
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_bank_web_approvals_owner ON bank_web_approvals (owner_type, owner_id, status)",
        "CREATE INDEX IF NOT EXISTS ix_bank_web_approvals_expires ON bank_web_approvals (status, expires_at)",
    ]
