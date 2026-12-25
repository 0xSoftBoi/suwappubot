"""Records each user's total wallet value over time for the terminal's chart.

Makes no RPC calls. It values the balances balance_refresher already read (see
balance_readings), and one batched price lookup covers every user in a pass.

A missing row is a gap in a line chart; a wrong row says money vanished. So a
user gets no row while any balance they hold cannot be read or has no price.

Runs only where background services run (python-worker), so there is one writer.
"""

import asyncio
import logging
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Dict, List, NamedTuple, Optional, Set, Tuple

from sqlalchemy import func, select

from bot.config.settings import settings
from bot.models.portfolio_snapshot import PortfolioValueSnapshot
from bot.models.user import Wallet
from bot.services.balance_readings import (
    ChainReading,
    chains_for,
    load_readings,
    normalize_address,
)
from bot.services.portfolio_value import (
    Holding,
    WalletRef,
    holdings_from_balances,
    price_holdings,
    unread_symbols,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

# Long enough for balance_refresher to complete passes over every wallet first.
_WARMUP_SECONDS = 600
# Oldest balance reading that still counts as current.
_MAX_BALANCE_AGE_SECONDS = 1800
# Every row is kept this long, then one per day.
_FULL_RESOLUTION = timedelta(days=31)
_PRUNE_INTERVAL_SECONDS = 86400


class _LastSnapshot(NamedTuple):
    total_usd: float
    chains: Set[str]
    captured_at: datetime


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _load_users() -> Tuple[Dict[int, Set[WalletRef]], Dict[int, _LastSnapshot]]:
    """Every user's active wallets, and the newest snapshot each already has."""
    with get_session() as session:
        wallets: Dict[int, Set[WalletRef]] = defaultdict(set)
        for user_id, address, chain_type in session.query(
            Wallet.user_id, Wallet.address, Wallet.chain_type
        ).filter(
            Wallet.is_active == True
        ):  # noqa: E712
            if address:
                wallets[user_id].add((normalize_address(address, chain_type), chain_type))

        newest = select(func.max(PortfolioValueSnapshot.id)).group_by(
            PortfolioValueSnapshot.user_id
        )
        last = {
            row.user_id: _LastSnapshot(
                row.total_usd, {c for c in row.chains.split(",") if c}, row.captured_at
            )
            for row in session.query(PortfolioValueSnapshot).filter(
                PortfolioValueSnapshot.id.in_(newest)
            )
        }
        return dict(wallets), last


def _write(rows: List[PortfolioValueSnapshot]) -> None:
    with get_session() as session:
        session.add_all(rows)


def _prune(now: datetime) -> int:
    """Thin rows older than _FULL_RESOLUTION to the last one of each day per user."""
    cutoff = now - _FULL_RESOLUTION
    with get_session() as session:
        keep = (
            select(func.max(PortfolioValueSnapshot.id))
            .where(PortfolioValueSnapshot.captured_at < cutoff)
            .group_by(PortfolioValueSnapshot.user_id, func.date(PortfolioValueSnapshot.captured_at))
        )
        return (
            session.query(PortfolioValueSnapshot)
            .filter(
                PortfolioValueSnapshot.captured_at < cutoff,
                PortfolioValueSnapshot.id.notin_(keep),
            )
            .delete(synchronize_session=False)
        )


Readings = Dict[str, ChainReading]


def _is_current(chain: str, reading: Optional[ChainReading]) -> bool:
    return (
        reading is not None
        and time.time() - reading.read_at <= _MAX_BALANCE_AGE_SECONDS
        and not unread_symbols(chain, reading)
    )


def _read_holdings(
    wallets: Set[WalletRef],
    readings: Dict[WalletRef, Readings],
    working_chains: Set[str],
    held_chains: Set[str],
) -> Optional[List[Holding]]:
    """Everything these wallets hold, or None if some of it could not be read.

    A chain on which nobody's balance could be read is down. It only holds up
    users known to have held something there: one dead chain must not stop every
    chart.
    """
    holdings: List[Holding] = []
    for ref in wallets:
        current: Dict[str, Dict[str, float]] = {}
        for chain in chains_for(ref[1]):
            reading = readings[ref].get(chain)
            if _is_current(chain, reading):
                current[chain] = reading.balances
            elif chain in working_chains or chain in held_chains:
                return None
            elif reading and (reading.balances or reading.unread):
                return None
        holdings.extend(holdings_from_balances(current))
    return holdings


class PortfolioSnapshotter:
    """Appends one portfolio_value_snapshots row per user per interval."""

    def __init__(self) -> None:
        self._task: Optional[asyncio.Task] = None
        self._interval = settings.portfolio_snapshot_interval_seconds
        self._next_prune = 0.0

    async def start(self) -> None:
        if self._interval <= 0:
            logger.info("Portfolio snapshots are off (PORTFOLIO_SNAPSHOT_INTERVAL_SECONDS=0)")
            return
        if self._task is None:
            self._task = asyncio.create_task(self._loop())
            logger.info("Portfolio snapshotter started (every %ss)", self._interval)

    async def stop(self) -> None:
        if self._task is None:
            return
        self._task.cancel()
        try:
            await self._task
        except asyncio.CancelledError:
            pass
        self._task = None

    async def _loop(self) -> None:
        await asyncio.sleep(_WARMUP_SECONDS)
        while True:
            try:
                await self._snapshot_all()
                if time.monotonic() >= self._next_prune:
                    removed = await run_in_db(_prune, _utcnow())
                    self._next_prune = time.monotonic() + _PRUNE_INTERVAL_SECONDS
                    if removed:
                        logger.info("Portfolio snapshots: thinned %d old rows", removed)
            except Exception:
                logger.exception("Portfolio snapshot pass failed")
            await asyncio.sleep(self._interval)

    async def _snapshot_all(self) -> None:
        users, last = await run_in_db(_load_users)
        now = _utcnow()
        # A restart must not add a second row right after the previous one.
        min_gap = timedelta(seconds=self._interval / 2)

        due = {
            user_id: wallets
            for user_id, wallets in users.items()
            if user_id not in last or now - last[user_id].captured_at >= min_gap
        }
        readings = {
            ref: await load_readings(*ref) for ref in {r for refs in due.values() for r in refs}
        }
        working_chains = {
            chain
            for by_chain in readings.values()
            for chain, reading in by_chain.items()
            if _is_current(chain, reading)
        }

        rows: List[PortfolioValueSnapshot] = []
        unreadable = unpriced = 0
        for user_id, wallets in due.items():
            prev = last.get(user_id)
            holdings = _read_holdings(
                wallets, readings, working_chains, prev.chains if prev else set()
            )
            if holdings is None:
                unreadable += 1
                continue
            values = [usd for _, usd in (await price_holdings(holdings)).rows]
            if None in values:
                unpriced += 1
                continue
            total = sum(values)
            # A wallet emptied to zero gets one zero row. A wallet that never
            # held anything gets none, or idle signups would fill the table.
            if total <= 0 and (prev is None or prev.total_usd <= 0):
                continue
            rows.append(
                PortfolioValueSnapshot(
                    user_id=user_id,
                    total_usd=total,
                    chains=",".join(sorted({h.chain for h in holdings})),
                    captured_at=now,
                )
            )

        if rows:
            await run_in_db(_write, rows)
        logger.info(
            "Portfolio snapshots: wrote %d, skipped %d with unread balances, %d unpriced",
            len(rows),
            unreadable,
            unpriced,
        )


portfolio_snapshotter = PortfolioSnapshotter()
