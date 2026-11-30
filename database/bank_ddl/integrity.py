"""Bank truth-check tables (mirrors api-ts drizzle 0049_bank_integrity.sql)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        """CREATE TABLE IF NOT EXISTS bank_reconcile_state (
            address VARCHAR(128) NOT NULL,
            chain VARCHAR(32) NOT NULL,
            asset VARCHAR(16) NOT NULL,
            ledger_sum_minor NUMERIC(78,0) NOT NULL DEFAULT 0,
            onchain_minor NUMERIC(78,0),
            in_flight_out_minor NUMERIC(78,0) NOT NULL DEFAULT 0,
            in_flight_in_minor NUMERIC(78,0) NOT NULL DEFAULT 0,
            delta_minor NUMERIC(78,0),
            unrealized_yield_minor NUMERIC(78,0) NOT NULL DEFAULT 0,
            status VARCHAR(24) NOT NULL DEFAULT 'unknown',
            explained_minor NUMERIC(78,0),
            unexplained_minor NUMERIC(78,0),
            explained_transfer_ids JSONB,
            block_number NUMERIC(78,0),
            checked_at TIMESTAMP,
            first_drift_at TIMESTAMP,
            consecutive_drift_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT
        )""",
        "ALTER TABLE bank_reconcile_state ALTER COLUMN status TYPE VARCHAR(24)",
        "ALTER TABLE bank_reconcile_state ADD COLUMN IF NOT EXISTS explained_minor NUMERIC(78,0)",
        "ALTER TABLE bank_reconcile_state ADD COLUMN IF NOT EXISTS unexplained_minor NUMERIC(78,0)",
        "ALTER TABLE bank_reconcile_state ADD COLUMN IF NOT EXISTS explained_transfer_ids JSONB",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_bank_reconcile_state ON bank_reconcile_state (address, chain, asset)",
        "CREATE INDEX IF NOT EXISTS ix_bank_reconcile_state_status ON bank_reconcile_state (status)",
        """CREATE TABLE IF NOT EXISTS bank_reconcile_runs (
            id TEXT PRIMARY KEY,
            job VARCHAR(32) NOT NULL,
            started_at TIMESTAMP NOT NULL,
            finished_at TIMESTAMP,
            outcome VARCHAR(12) NOT NULL DEFAULT 'running',
            summary JSONB NOT NULL DEFAULT '{}'::jsonb,
            error TEXT
        )""",
        "CREATE INDEX IF NOT EXISTS ix_bank_reconcile_runs_job ON bank_reconcile_runs (job, started_at)",
        """CREATE TABLE IF NOT EXISTS bank_invariant_results (
            check_name VARCHAR(48) PRIMARY KEY,
            violations INTEGER NOT NULL DEFAULT 0,
            sample_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
            checked_at TIMESTAMP NOT NULL,
            error TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS bank_integrity_alerts (
            alert_key VARCHAR(200) PRIMARY KEY,
            severity VARCHAR(12) NOT NULL,
            title TEXT NOT NULL,
            detail JSONB NOT NULL DEFAULT '{}'::jsonb,
            first_raised_at TIMESTAMP NOT NULL,
            last_seen_at TIMESTAMP NOT NULL,
            resolved_at TIMESTAMP
        )""",
    ]
