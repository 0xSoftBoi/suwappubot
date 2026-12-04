# Wallet R2 Python LOW findings - status

- [ ] 1. database/db.py backfill: add `ownership_proof IS NULL`, ALTER+UPDATE in one transaction
- [ ] 2. api/main.py `_resolve_proven_wallet_user`: per-address pg_advisory_xact_lock (dialect guarded)
- [ ] verification (ast, black, import, live PG idempotency)
