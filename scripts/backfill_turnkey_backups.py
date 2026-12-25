#!/usr/bin/env python3
"""Export the missing encrypted backup key for Turnkey wallets that never got one.

Wallet creation tries the backup export twice and then gives up, so a wallet
created while the export was failing has no fallback signing key and nothing
retries it. This is an operator tool: no service runs it, nothing happens at boot.

SAFETY: dry-run by default: it only reads, on its own read-only connection, and
never calls Turnkey. With --apply it goes one wallet at a time, at most --limit per
run, committing each one on its own. --apply also runs init_db, so it applies any
pending schema change of this checkout, exactly as a service boot does: run it from
the deployed version. It uses the same path as wallet creation, which checks that the
exported key reproduces the wallet's address, encrypts it with the configured KMS
(KMS_PROVIDER=dev is refused), and never replaces an existing backup. No key is
printed.

Agent wallets (named agent_<id>) are skipped.

    python scripts/backfill_turnkey_backups.py                        # dry-run
    python scripts/backfill_turnkey_backups.py --apply --limit 1      # try one
    python scripts/backfill_turnkey_backups.py --apply                # next batch

Needs the service's own DATABASE_URL, TURNKEY_* and KMS settings. Each wallet
costs one Turnkey export activity.
"""

import argparse
import asyncio
import os
import sys

# Ensure repo root is importable when run as `python scripts/backfill_turnkey_backups.py`.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import create_engine, or_  # noqa: E402
from sqlalchemy.engine import make_url  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from bot.models.user import Wallet  # noqa: E402
from bot.services.turnkey_client import get_turnkey_client  # noqa: E402
from bot.services.turnkey_export import (  # noqa: E402
    export_and_backup_wallet,
    missing_backup_clause,
)
from bot.utils.http_client import close_session  # noqa: E402
from database.db import get_session, init_db, normalize_database_url  # noqa: E402

STOP_AFTER_CONSECUTIVE_FAILURES = 3


def _pending(session, after_id: int):
    return session.query(Wallet.id).filter(
        Wallet.wallet_provider == "turnkey",
        Wallet.turnkey_wallet_id.isnot(None),
        Wallet.chain_type.in_(("evm", "solana")),
        Wallet.is_active.is_(True),
        # autoescape: "_" is a wildcard in LIKE.
        or_(Wallet.name.is_(None), ~Wallet.name.startswith("agent_", autoescape=True)),
        Wallet.id > after_id,
        missing_backup_clause(),
    )


def _list_pending(db_url: str, after_id: int, limit: int) -> tuple[int, list[int]]:
    """Read the pending wallets without init_db, which would create and alter tables."""
    url = make_url(normalize_database_url(db_url))
    connect_args = {}
    if url.get_backend_name() == "postgresql":
        connect_args = {"connect_timeout": 10, "options": "-c default_transaction_read_only=on"}
        if "sslmode" not in url.query:
            connect_args["sslmode"] = "require"
    engine = create_engine(url, connect_args=connect_args)
    try:
        with Session(engine) as session:
            pending = _pending(session, after_id)
            rows = pending.order_by(Wallet.id).limit(limit)
            return pending.count(), [row.id for row in rows]
    finally:
        engine.dispose()


async def _apply(wallet_ids: list[int], pause: float) -> int:
    client = get_turnkey_client()
    stored = failed = streak = 0
    try:
        for wallet_id in wallet_ids:
            try:
                with get_session() as session:
                    wallet = session.get(Wallet, wallet_id)
                    ok = wallet is not None and await export_and_backup_wallet(
                        wallet, client, session
                    )
            except Exception as e:  # noqa: BLE001
                ok = False
                print(f"  wallet {wallet_id}: ERROR {type(e).__name__}: {e}")
            if ok:
                stored += 1
                streak = 0
                print(f"  wallet {wallet_id}: backup stored")
            else:
                failed += 1
                streak += 1
                if streak >= STOP_AFTER_CONSECUTIVE_FAILURES:
                    print(f"Stopping: {streak} failures in a row.")
                    break
            await asyncio.sleep(pause)
    finally:
        await close_session()
    print(f"\nstored={stored} failed={failed} mode=APPLY")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="export and store (default: dry-run)")
    ap.add_argument("--limit", type=int, default=25, help="max wallets this run (default 25)")
    ap.add_argument("--after-id", type=int, default=0, help="skip wallets up to this id")
    ap.add_argument("--pause", type=float, default=1.0, help="seconds between wallets")
    args = ap.parse_args()
    if args.limit < 1:
        ap.error("--limit must be at least 1")

    db_url = os.environ.get("DATABASE_URL")
    if not db_url:
        print("DATABASE_URL is required", file=sys.stderr)
        return 2
    total, wallet_ids = _list_pending(db_url, args.after_id, args.limit)
    print(f"wallets without a backup key: {total}; this run: {len(wallet_ids)}")
    if not args.apply:
        for wallet_id in wallet_ids:
            print(f"  wallet {wallet_id}: would export (dry-run)")
        return 0
    if not init_db(db_url):
        print("DB init failed", file=sys.stderr)
        return 2
    return asyncio.run(_apply(wallet_ids, args.pause))


if __name__ == "__main__":
    sys.exit(main())
