"""Bank activity feed keyset indexes (mirrors api-ts drizzle 0048_bank_feed_idx.sql).

NOT CONCURRENTLY: ``ensure_bank_tables`` runs every module inside ``db_engine.begin()`` (one transaction) and CREATE INDEX CONCURRENTLY
is illegal in a transaction, so these are plain IF NOT EXISTS builds that briefly block writes while building. Assumes bank_transfers is
small at first deploy; for a large table build the indexes by hand with CONCURRENTLY first (IF NOT EXISTS then makes boot a no-op).
"""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        "CREATE INDEX IF NOT EXISTS ix_bank_transfers_from_created ON bank_transfers (from_account, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_transfers_to_created ON bank_transfers (to_account, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_earn_ops_owner_created ON bank_earn_ops (owner_type, owner_id, created_at, id)",
        "CREATE INDEX IF NOT EXISTS ix_bank_earn_snap_acct_taken ON bank_earn_snapshots (savings_account_id, taken_at)",
        "CREATE INDEX IF NOT EXISTS ix_bank_transfers_fee_of ON bank_transfers ((metadata->>'feeOfTransferId')) WHERE metadata->>'feeOfTransferId' IS NOT NULL",
    ]
