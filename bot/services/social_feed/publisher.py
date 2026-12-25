"""Turns finished swaps into social events.

Reads ``swap_transactions`` after ``tx_poller`` has settled a row; it does not
watch wallets, call an RPC, or hook the swap engine, so nothing here can slow or
fail a trade. Each pass publishes new trades, then corrections, then market
events derived from the public stream.

Exactly-once comes from the unique ``idempotency_key``: a retry, a restart or a
second worker conflicts on the key and is counted as a duplicate, not a card.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import and_, exists, func, or_, text
from sqlalchemy.orm import Session, aliased

from bot.config.settings import settings
from bot.models.copy_trading import CopyTrade, TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent
from bot.models.swap import SwapStatus, SwapTransaction
from bot.services.social_feed.visibility import (
    ACTOR_WITHDRAWN,
    COPY_COMPLETED,
    SWAP_COMPLETED,
    SWAP_CORRECTED,
    SWAP_RETRACTED,
    TOKEN_MOMENTUM,
    TRADE_TYPES,
    consent_filter,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 5
BATCH_SIZE = 200
PUBLISH_WINDOW = timedelta(days=7)
CORRECTION_WINDOW = timedelta(hours=48)

MOMENTUM_WINDOW = timedelta(minutes=60)
MOMENTUM_COOLDOWN_SECONDS = 6 * 3600
# Below three people a "several traders bought X" card would describe one or two
# identifiable ones.
MOMENTUM_MIN_TRADERS = 3

STABLES = ("USDC", "USDT", "DAI", "USDS", "USDG", "USDC.E", "USDE", "PYUSD")
FUNDING = ("ETH", "WETH", "SOL", "WSOL", "BNB", "WBNB", "POL", "MATIC", "AVAX", "TRX")
FUNDING_BTC = ("BTC", "WBTC", "CBBTC")

# Arbitrary, app-wide constant for pg_advisory_xact_lock.
STREAM_LOCK_KEY = 0x50C1A1FEED


def classify_side(from_token: str, to_token: str) -> str:
    """Buy or sell from the point of view of the non-funding asset."""
    src, dst = (from_token or "").upper(), (to_token or "").upper()
    funding = FUNDING + FUNDING_BTC
    if src in STABLES and dst not in STABLES:
        return "buy"
    if dst in STABLES and src not in STABLES:
        return "sell"
    if src in funding and dst not in funding:
        return "buy"
    if dst in funding and src not in funding:
        return "sell"
    return "swap"


def _naive(value: Optional[datetime]) -> Optional[datetime]:
    return value.replace(tzinfo=None) if value is not None else None


def _lock_stream(session: Session) -> None:
    """Serialize writers so event ids become visible in id order.

    Sequence values are handed out before commit. Without this, a reader could
    see id 11, move its cursor past 10, and never be shown 10.
    """
    if session.get_bind().dialect.name == "postgresql":
        session.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": STREAM_LOCK_KEY})


class SocialEventPublisher:
    def __init__(self, interval_seconds: int = INTERVAL_SECONDS):
        self._interval = interval_seconds
        self._running = False
        self._task: Optional[asyncio.Task] = None
        self.duplicates = 0

    async def start(self) -> None:
        if self._running or not settings.SOCIAL_FEED_ENABLED:
            return
        self._running = True
        self._task = asyncio.create_task(self._loop())
        logger.info("Social event publisher started (interval=%ss)", self._interval)

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _loop(self) -> None:
        from bot.utils.redis_cache import redis_cache

        while self._running:
            try:
                await redis_cache.set(
                    "service:social_event_publisher:heartbeat", time.time(), ttl_seconds=90
                )
            except Exception as exc:
                logger.warning("[social_feed] heartbeat write failed: %s", exc)
            try:
                published = await run_in_db(self.run_once)
                if any(published.values()):
                    logger.info("[social_feed] published %s", published)
            except Exception:
                logger.exception("[social_feed] publisher pass failed")
            await asyncio.sleep(self._interval)

    def run_once(self) -> dict[str, int]:
        """One pass. Each step commits by itself so one failure cannot undo another."""
        counts: dict[str, int] = {}
        for name, step in (
            ("withdrawn", self._publish_withdrawals),
            ("trades", self._publish_trades),
            ("corrections", self._publish_corrections),
            ("momentum", self._publish_momentum),
        ):
            try:
                with get_session() as session:
                    _lock_stream(session)
                    counts[name] = step(session)
            except Exception:
                logger.exception("[social_feed] step %s failed", name)
                counts[name] = 0
        return counts

    # -- steps -------------------------------------------------------------

    def _add(self, session: Session, event: SocialTradeEvent) -> bool:
        """Insert unless this fact is already in the stream."""
        already = session.query(
            exists().where(SocialTradeEvent.idempotency_key == event.idempotency_key)
        ).scalar()
        if already:
            self.duplicates += 1
            return False
        session.add(event)
        session.flush()
        return True

    def _publish_trades(self, session: Session) -> int:
        now = datetime.utcnow()
        published = aliased(SocialTradeEvent)
        src, dst = func.upper(SwapTransaction.from_token), func.upper(SwapTransaction.to_token)
        settled_at = func.coalesce(
            SwapTransaction.completed_at, SwapTransaction.updated_at, SwapTransaction.created_at
        )
        rows = (
            session.query(SwapTransaction, SocialPreference, CopyTrade)
            .join(SocialPreference, SocialPreference.user_id == SwapTransaction.user_id)
            .join(TraderProfile, TraderProfile.user_id == SwapTransaction.user_id)
            .outerjoin(CopyTrade, CopyTrade.copy_swap_id == SwapTransaction.id)
            .filter(
                TraderProfile.is_public.is_(True),
                SocialPreference.share_trades.is_(True),
                # Consent covers trades started after it was given, not trades
                # that merely settled after it.
                SwapTransaction.created_at >= SocialPreference.share_trades_since,
                SwapTransaction.status == SwapStatus.COMPLETED.value,
                settled_at >= now - PUBLISH_WINDOW,
                # An agent key can act for an organization; its trades are not
                # covered by one person's sharing switch.
                SwapTransaction.agent_id.is_(None),
                # Bridging one asset or moving between stablecoins is not a trade
                # anyone can follow, and it reveals treasury movements.
                src != dst,
                ~and_(src.in_(STABLES), dst.in_(STABLES)),
                ~exists().where(
                    and_(
                        published.source_swap_id == SwapTransaction.id,
                        published.event_type.in_(TRADE_TYPES),
                    )
                ),
            )
            .order_by(settled_at.asc(), SwapTransaction.id.asc())
            .limit(BATCH_SIZE)
            .all()
        )

        count = 0
        seen: set[int] = set()
        for swap, pref, copy in rows:
            if swap.id in seen:
                continue
            seen.add(swap.id)
            side = classify_side(swap.from_token, swap.to_token)
            is_sell = side == "sell"
            event_id = str(uuid.uuid4())
            count += self._add(
                session,
                SocialTradeEvent(
                    event_id=event_id,
                    root_id=event_id,
                    revision=0,
                    idempotency_key=f"swap:{swap.id}:completed",
                    event_type=COPY_COMPLETED if copy else SWAP_COMPLETED,
                    actor_user_id=swap.user_id,
                    related_user_id=copy.trader_id if copy else None,
                    share_epoch=pref.share_epoch,
                    source_swap_id=swap.id,
                    side=side,
                    token=swap.from_token if is_sell else swap.to_token,
                    chain=swap.from_chain if is_sell else swap.to_chain,
                    from_token=swap.from_token,
                    to_token=swap.to_token,
                    from_chain=swap.from_chain,
                    to_chain=swap.to_chain,
                    amount_usd=swap.from_amount_usd if pref.show_amounts else None,
                    received_usd=swap.realized_to_amount_usd if pref.show_amounts else None,
                    occurred_at=_naive(swap.completed_at or swap.updated_at or swap.created_at),
                    published_at=now,
                ),
            )
        return count

    def _publish_corrections(self, session: Session) -> int:
        """Emit a new revision when a published swap's facts change.

        Two changes matter: the swap turns out not to have completed, or the
        realized output arrives after the card went out.
        """
        now = datetime.utcnow()
        later = aliased(SocialTradeEvent)
        rows = (
            session.query(SocialTradeEvent, SwapTransaction)
            .join(SwapTransaction, SwapTransaction.id == SocialTradeEvent.source_swap_id)
            .filter(
                SocialTradeEvent.event_type.in_(TRADE_TYPES),
                SocialTradeEvent.published_at >= now - CORRECTION_WINDOW,
                or_(
                    and_(
                        SwapTransaction.status.in_(
                            [SwapStatus.FAILED.value, SwapStatus.CANCELLED.value]
                        ),
                        ~exists().where(
                            and_(
                                later.root_id == SocialTradeEvent.root_id,
                                later.event_type == SWAP_RETRACTED,
                            )
                        ),
                    ),
                    and_(
                        SwapTransaction.status == SwapStatus.COMPLETED.value,
                        SocialTradeEvent.amount_usd.isnot(None),
                        SocialTradeEvent.received_usd.is_(None),
                        SwapTransaction.realized_to_amount_usd.isnot(None),
                        ~exists().where(
                            and_(
                                later.root_id == SocialTradeEvent.root_id,
                                later.event_type.in_([SWAP_CORRECTED, SWAP_RETRACTED]),
                            )
                        ),
                    ),
                ),
            )
            .order_by(SocialTradeEvent.id.asc())
            .limit(BATCH_SIZE)
            .all()
        )
        count = 0
        for root, swap in rows:
            retracted = swap.status != SwapStatus.COMPLETED.value
            revision = (
                session.query(func.max(SocialTradeEvent.revision))
                .filter(SocialTradeEvent.root_id == root.root_id)
                .scalar()
                or 0
            ) + 1
            count += self._add(
                session,
                SocialTradeEvent(
                    event_id=str(uuid.uuid4()),
                    root_id=root.root_id,
                    revision=revision,
                    idempotency_key=(
                        f"swap:{swap.id}:retracted" if retracted else f"swap:{swap.id}:corrected"
                    ),
                    event_type=SWAP_RETRACTED if retracted else SWAP_CORRECTED,
                    actor_user_id=root.actor_user_id,
                    related_user_id=root.related_user_id,
                    share_epoch=root.share_epoch,
                    source_swap_id=root.source_swap_id,
                    side=root.side,
                    token=root.token,
                    chain=root.chain,
                    from_token=root.from_token,
                    to_token=root.to_token,
                    from_chain=root.from_chain,
                    to_chain=root.to_chain,
                    amount_usd=root.amount_usd,
                    received_usd=None if retracted else swap.realized_to_amount_usd,
                    occurred_at=root.occurred_at,
                    published_at=now,
                ),
            )
        return count

    def _publish_withdrawals(self, session: Session) -> int:
        """Tell open clients to drop a trader who stopped sharing."""
        now = datetime.utcnow()
        notice = aliased(SocialTradeEvent)
        rows = (
            session.query(SocialTradeEvent.actor_user_id, SocialTradeEvent.share_epoch)
            .outerjoin(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
            .outerjoin(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
            .filter(
                SocialTradeEvent.event_type.in_(TRADE_TYPES),
                SocialTradeEvent.published_at >= now - PUBLISH_WINDOW,
                or_(
                    TraderProfile.is_public.isnot(True),
                    SocialPreference.share_trades.isnot(True),
                    SocialPreference.share_epoch != SocialTradeEvent.share_epoch,
                ),
                ~exists().where(
                    and_(
                        notice.actor_user_id == SocialTradeEvent.actor_user_id,
                        notice.share_epoch == SocialTradeEvent.share_epoch,
                        notice.event_type == ACTOR_WITHDRAWN,
                    )
                ),
            )
            .distinct()
            .limit(BATCH_SIZE)
            .all()
        )
        count = 0
        for user_id, epoch in rows:
            event_id = str(uuid.uuid4())
            count += self._add(
                session,
                SocialTradeEvent(
                    event_id=event_id,
                    root_id=event_id,
                    revision=0,
                    idempotency_key=f"withdrawn:{user_id}:{epoch}",
                    event_type=ACTOR_WITHDRAWN,
                    actor_user_id=user_id,
                    share_epoch=epoch,
                    occurred_at=now,
                    published_at=now,
                ),
            )
        return count

    def _publish_momentum(self, session: Session) -> int:
        """Several public traders buying one token, counted from the stream itself."""
        now = datetime.utcnow()
        retraction = aliased(SocialTradeEvent)
        traders = func.count(func.distinct(SocialTradeEvent.actor_user_id))
        rows = (
            session.query(SocialTradeEvent.chain, SocialTradeEvent.token, traders)
            .join(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
            .join(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
            .filter(
                SocialTradeEvent.event_type.in_(TRADE_TYPES),
                SocialTradeEvent.side == "buy",
                SocialTradeEvent.occurred_at >= now - MOMENTUM_WINDOW,
                consent_filter(),
                ~exists().where(
                    and_(
                        retraction.root_id == SocialTradeEvent.root_id,
                        retraction.event_type == SWAP_RETRACTED,
                    )
                ),
            )
            .group_by(SocialTradeEvent.chain, SocialTradeEvent.token)
            .having(traders >= MOMENTUM_MIN_TRADERS)
            .all()
        )
        window = int(time.time()) // MOMENTUM_COOLDOWN_SECONDS
        count = 0
        for chain, token, trader_count in rows:
            key = f"momentum:{chain}:{token}:{window}"
            if session.query(exists().where(SocialTradeEvent.idempotency_key == key)).scalar():
                continue  # expected on every pass inside the cooldown; not a duplicate
            event_id = str(uuid.uuid4())
            count += self._add(
                session,
                SocialTradeEvent(
                    event_id=event_id,
                    root_id=event_id,
                    revision=0,
                    idempotency_key=key,
                    event_type=TOKEN_MOMENTUM,
                    side="buy",
                    token=token,
                    chain=chain,
                    trader_count=int(trader_count),
                    occurred_at=now,
                    published_at=now,
                ),
            )
        return count


social_event_publisher = SocialEventPublisher()
