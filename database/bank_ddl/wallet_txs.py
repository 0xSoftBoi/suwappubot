"""Bank wallet txs: ERC-20 transfers a wallet session sent from the connected wallet (mirrors api-ts drizzle 0057)."""


def statements(is_sqlite: bool) -> list[str]:
    if is_sqlite:
        return []
    return [
        """CREATE TABLE IF NOT EXISTS bank_wallet_txs (
            id VARCHAR(40) PRIMARY KEY,
            owner_id VARCHAR(64) NOT NULL,
            wallet VARCHAR(42) NOT NULL,
            chain_id INTEGER NOT NULL,
            tx_hash VARCHAR(66) NOT NULL,
            asset VARCHAR(16) NOT NULL,
            to_address VARCHAR(42) NOT NULL,
            amount_minor VARCHAR(80) NOT NULL,
            status VARCHAR(12) NOT NULL DEFAULT 'pending',
            block_number VARCHAR(24),
            checked_at TIMESTAMP,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_bank_wallet_txs_hash ON bank_wallet_txs (chain_id, tx_hash)",
        "CREATE INDEX IF NOT EXISTS ix_bank_wallet_txs_owner ON bank_wallet_txs (owner_id, created_at)",
    ]
