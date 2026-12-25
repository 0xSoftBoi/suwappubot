"""Bank web approvals round 2: hashed login code, first-viewer binding, per-owner creation-rate index (mirrors api-ts drizzle 0054)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS code_hash VARCHAR(64)",
        "ALTER TABLE bank_web_approvals ADD COLUMN IF NOT EXISTS viewer_id VARCHAR(64)",
        "CREATE INDEX IF NOT EXISTS ix_bank_web_approvals_created ON bank_web_approvals (owner_type, owner_id, created_at)",
    ]
