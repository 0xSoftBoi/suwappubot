"""Bank activity feed keyset indexes (mirrors api-ts drizzle 0048_bank_feed_idx.sql)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        "CREATE INDEX IF NOT EXISTS ix_bank_transfers_from_created ON bank_transfers (from_account, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_transfers_to_created ON bank_transfers (to_account, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_earn_ops_owner_created ON bank_earn_ops (owner_type, owner_id, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_earn_snap_acct_taken ON bank_earn_snapshots (savings_account_id, taken_at)",
    ]
