"""Records each user's total wallet value over time for the terminal's chart.

Makes no RPC calls. It values the balances balance_refresher already read in
this process, and one batched price lookup covers every user in a pass.

A missing row is a gap in a line chart; a wrong row says money vanished. So a
user is skipped whenever a balance they are known to hold could not be read, or
a token they hold could not be priced.

Runs only where background services run (python-worker), so there is one writer.
"""

import asyncio
import logging
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Dict, List, NamedTuple, Optional, Set, Tuple

from sqlalchemy import func, select

from bot.config.chains import CHAINS
from bot.config.settings import settings
from bot.models.portfolio_snapshot import PortfolioValueSnapshot
from bot.models.user import Wallet
from bot.services.portfolio_value import Holding, get_usd_prices, holdings_from_balances
from bot.services.wallet import get_verified_balances
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

# Long enough for balance_refresher to complete passes over every wallet first.
_WARMUP_SECONDS = 600
# Oldest balance reading that still counts as current.
_MAX_BALANCE_AGE_SECONDS = 1800
# Below this a chain is dust: an outage there does not hold up the user's chart.
_MIN_CHAIN_USD = 1.0
# After this long, stop waiting for a chain that will not answer.
_MAX_GAP = timedelta(days=3)
# Every row is kept this long, then one per day.
_FULL_RESOLUTION = timedelta(days=31)
_PRUNE_INTERVAL_SECONDS = 86400

# Chain types that must have been read at least once before a user gets a row.
# Tron is absent: its balance reader reports a failed call as 0, so Tron
# balances are never verified and are left out of the total.
_REQUIRED_CHAIN_TYPES = {"evm", "solana"}

WalletRef = Tuple[str, str]  # (address, chain_type)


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
                wallets[user_id].add((address, chain_type))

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


class _Holdings(NamedTuple):
    current: List[Holding]
    # Held at the last good read, but that read is too old to value.
    stale: List[Holding]


def _read_holdings(wallets: Set[WalletRef], must_read: Set[str]) -> Optional[_Holdings]:
    """Holdings from verified reads, or None if a chain that must be read was not."""
    now = time.monotonic()
    result = _Holdings([], [])
    for address, chain_type in wallets:
        current = {}
        for chain, (read_at, balances) in get_verified_balances(address, chain_type).items():
            age = now - read_at
            if age <= _MAX_BALANCE_AGE_SECONDS:
                current[chain] = balances
            elif age < _MAX_GAP.total_seconds():
                result.stale.extend(holdings_from_balances({chain: balances}))
        if not current and chain_type in _REQUIRED_CHAIN_TYPES:
            return None
        for chain in must_read - current.keys():
            config = CHAINS.get(chain)
            if config and config.chain_type.value == chain_type:
                return None
        result.current.extend(holdings_from_balances(current))
    return result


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

        pending: Dict[int, _Holdings] = {}
        unreadable = 0
        for user_id, wallets in users.items():
            prev = last.get(user_id)
            age = now - prev.captured_at if prev else None
            if age is not None and age < min_gap:
                continue
            must_read = prev.chains if prev and age < _MAX_GAP else set()
            holdings = _read_holdings(wallets, must_read)
            if holdings is None:
                unreadable += 1
            else:
                pending[user_id] = holdings

        prices, failed = await get_usd_prices(
            h.symbol for hs in pending.values() for h in hs.current + hs.stale
        )

        def usd(h: Holding) -> float:
            return h.balance * prices.get(h.symbol.upper(), 0.0)

        rows: List[PortfolioValueSnapshot] = []
        unpriced = 0
        for user_id, holdings in pending.items():
            if any(h.symbol.upper() in failed for h in holdings.current + holdings.stale):
                unpriced += 1
                continue
            if sum(map(usd, holdings.stale)) >= _MIN_CHAIN_USD:
                unreadable += 1
                continue
            by_chain: Dict[str, float] = defaultdict(float)
            for h in holdings.current:
                by_chain[h.chain] += usd(h)
            total = sum(by_chain.values())
            prev = last.get(user_id)
            # A wallet emptied to zero gets one zero row. A wallet that never
            # held anything gets none, or idle signups would fill the table.
            if total <= 0 and (prev is None or prev.total_usd <= 0):
                continue
            rows.append(
                PortfolioValueSnapshot(
                    user_id=user_id,
                    total_usd=total,
                    chains=",".join(sorted(c for c, v in by_chain.items() if v >= _MIN_CHAIN_USD)),
                    captured_at=now,
                )
            )

        if rows:
            await run_in_db(_write, rows)
        logger.info(
            "Portfolio snapshots: wrote %d, skipped %d with unreadable balances, %d unpriced",
            len(rows),
            unreadable,
            unpriced,
        )


portfolio_snapshotter = PortfolioSnapshotter()
