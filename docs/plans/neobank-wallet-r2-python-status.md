# Wallet R2 Python LOW findings - status (DONE, uncommitted)

1. database/db.py `_add_wallet_ownership_proof_columns`: backfill UPDATE now has `AND w.ownership_proof IS NULL`;
   ALTER(s) + UPDATE run in ONE `db_engine.begin()` transaction, under `pg_advisory_xact_lock(hashtext('migrate:wallets_ownership_proof'))`;
   `fresh` is re-evaluated under the lock from information_schema (so a replica that lost the race does not backfill).
2. api/main.py `_resolve_proven_wallet_user`: `pg_advisory_xact_lock(hashtext('bank-wallet-user:'||addr))` on the same Session, before the lookup
   (postgresql dialect only; SQLite skipped). User insert now `flush()` (not commit) so user+wallet commit together and the lock spans both
   (previously the first commit would have released the lock before the wallet row existed). Sync call chain (callers are sync defs).
   Key matches api-ts walletAuth.ts (`bank-wallet-user:${addressLower}`): YES for EVM (lowercased). Solana uses the raw address
   (api-ts has no Solana path), so no cross-stack Solana exclusion needed.

Verification: ast parse OK, black OK; `import api.main` needs env settings (not available, not verified);
backfill run twice in rolled-back txn on local PG 5433: see final reply.

## Boot lock fix

`_add_wallet_ownership_proof_columns` (database/db.py) no longer runs `ALTER TABLE wallets ADD COLUMN IF NOT EXISTS` on every Postgres boot (that statement takes ACCESS EXCLUSIVE on `wallets` even when the column exists). Under the advisory lock it now reads `information_schema.columns` and ALTERs only missing columns; when all three exist it returns with no ALTER and no UPDATE. Before any ALTER: `SET LOCAL lock_timeout = '3s'`. A timeout rolls back the whole transaction (ALTERs and backfill), logs `WALLET_PROOF_COLUMNS_FAILED`, and retries next boot. Backfill runs only in the boot that added `ownership_proof`. SQLite path unchanged. Verified on local PG 5433 (rolled-back txn): all three columns present, so no ALTER is issued.
