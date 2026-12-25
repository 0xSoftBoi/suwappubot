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
import re
import time
import uuid
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import String, and_, case, cast, exists, func, literal, or_, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, aliased

from bot.config.settings import settings
from bot.config.tokens import TOKENS
from bot.models.copy_trading import CopyTrade, TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent
from bot.models.social_safety import SocialBlock, SocialHiddenEvent, SocialSuspension
from bot.models.swap import SwapStatus, SwapTransaction
from bot.services.social_feed.safeguards import unusual_now
from bot.services.social_feed.switch import read_switch
from bot.services.social_feed.visibility import (
    ACTOR_SUSPENDED,
    ACTOR_WITHDRAWN,
    CARD_REMOVED,
    COPY_COMPLETED,
    MOMENTUM_MIN_TRADERS,
    MOMENTUM_WINDOW,
    SWAP_COMPLETED,
    SWAP_CORRECTED,
    SWAP_RETRACTED,
    TOKEN_MOMENTUM,
    TRADE_TYPES,
    VIEWER_WITHDRAWN,
    before_suspension_end,
    public_buyers,
    suspended,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 5
BATCH_SIZE = 200
PUBLISH_WINDOW = timedelta(days=7)
CORRECTION_WINDOW = timedelta(hours=48)

MOMENTUM_COOLDOWN = timedelta(hours=6)

STABLES = frozenset(
    {symbol.upper() for symbol, token in TOKENS.items() if token.is_stablecoin}
    | {"USDC", "USDT", "DAI", "USDS", "USDG", "USDC.E", "USDE", "PYUSD", "USDT0", "FDUSD"}
)
WRAPPED = {
    "WETH": "ETH",
    "WSOL": "SOL",
    "WBNB": "BNB",
    "WPOL": "POL",
    "MATIC": "POL",
    "WMATIC": "POL",
    "WAVAX": "AVAX",
    "WTRX": "TRX",
    "WBTC": "BTC",
    "CBBTC": "BTC",
}
FUNDING = frozenset({"ETH", "SOL", "BNB", "POL", "AVAX", "TRX", "BTC"})

_COPY_KEY = re.compile(r"copy_(\d+)_(\d+)")

# Arbitrary, app-wide constant for pg_advisory_xact_lock.
STREAM_LOCK_KEY = 0x50C1A1FEED


def _asset(symbol: Optional[str]) -> str:
    upper = (symbol or "").upper()
    return WRAPPED.get(upper, upper)


def _asset_sql(column):
    upper = func.upper(column)
    return case(WRAPPED, value=upper, else_=upper)


def classify_side(from_token: str, to_token: str) -> str:
    """Buy or sell from the point of view of the non-funding asset."""
    src, dst = _asset(from_token), _asset(to_token)
    if src in STABLES and dst not in STABLES:
        return "buy"
    if dst in STABLES and src not in STABLES:
        return "sell"
    if src in FUNDING and dst not in FUNDING:
        return "buy"
    if dst in FUNDING and src not in FUNDING:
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


def _consented_trade() -> tuple:
    """The swap's owner shares trades and had said so before this one started."""
    return (
        TraderProfile.is_public.is_(True),
        SocialPreference.share_trades.is_(True),
        SwapTransaction.created_at >= SocialPreference.share_trades_since,
        or_(
            SwapTransaction.idempotency_key.is_(None),
            SwapTransaction.idempotency_key.notlike("ext:%"),
            and_(
                literal(bool(settings.SOCIAL_FEED_WEB_WALLET_TRADES)),
                SwapTransaction.created_at >= SocialPreference.share_web_trades_since,
            ),
        ),
        # An agent key can act for an organization; its trades are not covered by
        # one person's sharing switch.
        SwapTransaction.agent_id.is_(None),
        # Neither during a suspension nor afterwards as a backlog.
        ~before_suspension_end(SwapTransaction.user_id, SwapTransaction.created_at),
    )


def unpublished_trades(session: Session, now: datetime):
    """Settled swaps their owner agreed to share that are not in the stream yet.

    Rows of (swap, preference), longest settled first.
    """
    published = aliased(SocialTradeEvent)
    src, dst = _asset_sql(SwapTransaction.from_token), _asset_sql(SwapTransaction.to_token)
    settled_at = func.coalesce(
        SwapTransaction.completed_at, SwapTransaction.updated_at, SwapTransaction.created_at
    )
    return (
        session.query(SwapTransaction, SocialPreference)
        .join(SocialPreference, SocialPreference.user_id == SwapTransaction.user_id)
        .join(TraderProfile, TraderProfile.user_id == SwapTransaction.user_id)
        .filter(
            *_consented_trade(),
            # Bounded so this stays an index range scan as the table grows.
            SwapTransaction.created_at >= now - 2 * PUBLISH_WINDOW,
            SwapTransaction.status == SwapStatus.COMPLETED.value,
            settled_at >= now - PUBLISH_WINDOW,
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
    )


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
        # Taking cards down never stops. New cards wait until the switch allows
        # them; with no answer from the database there is nothing to publish.
        with get_session() as session:
            publishes = read_switch(session).publishes
        for name, step, adds_cards in (
            ("withdrawn", self._publish_withdrawals, False),
            ("removed", self._publish_removals, False),
            ("trades", self._publish_trades, True),
            ("corrections", self._publish_corrections, False),
            ("momentum", self._publish_momentum, True),
        ):
            if adds_cards and not publishes:
                continue
            try:
                with get_session() as session:
                    _lock_stream(session)
                    counts[name] = step(session)
            except SQLAlchemyError as exc:
                logger.error("[social_feed] step %s failed: %s", name, type(exc).__name__)
                counts[name] = 0
            except Exception:
                logger.exception("[social_feed] step %s failed", name)
                counts[name] = 0
        return counts

    # -- steps -------------------------------------------------------------

    def _add(self, session: Session, event: SocialTradeEvent) -> bool:
        """Insert unless this fact is already in the stream.

        A row that cannot be written is rolled back to its savepoint and skipped,
        so it cannot hold up the rest of the batch on every pass.
        """
        already = session.query(
            exists().where(SocialTradeEvent.idempotency_key == event.idempotency_key)
        ).scalar()
        if already:
            self.duplicates += 1
            return False
        try:
            with session.begin_nested():
                session.add(event)
                session.flush()
        except SQLAlchemyError as exc:
            # The error's own text lists the row's values, which include user ids.
            logger.error("[social_feed] could not write an event: %s", type(exc).__name__)
            return False
        return True

    def _copied_from(self, session: Session, swap: SwapTransaction) -> tuple[bool, dict]:
        """Whether this swap is a copy, and who to credit if they agreed to it.

        Read from the engine's idempotency key, which exists before the swap is
        broadcast. ``CopyTrade.copy_swap_id`` is written only after the engine
        returns, which can be later than the swap settling, or never.
        """
        match = _COPY_KEY.fullmatch(swap.idempotency_key or "")
        if not match or int(match.group(2)) != swap.user_id:
            return False, {}
        row = (
            session.query(CopyTrade.trader_id, SocialPreference.share_epoch)
            .join(SwapTransaction, SwapTransaction.id == CopyTrade.original_swap_id)
            .join(SocialPreference, SocialPreference.user_id == CopyTrade.trader_id)
            .join(TraderProfile, TraderProfile.user_id == CopyTrade.trader_id)
            .filter(
                CopyTrade.id == int(match.group(1)),
                CopyTrade.copier_id == swap.user_id,
                *_consented_trade(),
            )
            .first()
        )
        if row is None:
            return True, {}
        return True, {"related_user_id": row.trader_id, "related_epoch": row.share_epoch}

    def _publish_trades(self, session: Session) -> int:
        now = datetime.utcnow()
        rows = unpublished_trades(session, now).limit(BATCH_SIZE).all()

        count = 0
        for swap, pref in rows:
            is_copy, credit = self._copied_from(session, swap)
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
                    event_type=COPY_COMPLETED if is_copy else SWAP_COMPLETED,
                    actor_user_id=swap.user_id,
                    **credit,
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
                        ~suspended(SocialTradeEvent.actor_user_id),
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
                    related_epoch=root.related_epoch,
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

    def _publish_removals(self, session: Session) -> int:
        """Tell open clients about suspensions, hidden cards and blocks.

        Each notice is keyed by the row that caused it, and readers see it only
        while that row is in force.
        """
        now = datetime.utcnow()
        since = now - PUBLISH_WINDOW

        def announced(prefix: str, row_id):
            key = literal(prefix) + cast(row_id, String)
            return exists().where(SocialTradeEvent.idempotency_key == key)

        notices: list[SocialTradeEvent] = []

        def notice(event_type: str, key: str, root_id: Optional[str] = None, **who) -> None:
            event_id = str(uuid.uuid4())
            notices.append(
                SocialTradeEvent(
                    event_id=event_id,
                    root_id=root_id or event_id,
                    revision=0,
                    idempotency_key=key,
                    event_type=event_type,
                    occurred_at=now,
                    published_at=now,
                    **who,
                )
            )

        for row in (
            session.query(SocialSuspension)
            .filter(
                SocialSuspension.ended_at.is_(None),
                SocialSuspension.started_at >= since,
                exists().where(
                    and_(
                        SocialTradeEvent.actor_user_id == SocialSuspension.user_id,
                        SocialTradeEvent.event_type.in_(TRADE_TYPES),
                    )
                ),
                ~announced("suspended:", SocialSuspension.id),
            )
            .limit(BATCH_SIZE)
        ):
            notice(ACTOR_SUSPENDED, f"suspended:{row.id}", actor_user_id=row.user_id)

        root = aliased(SocialTradeEvent)
        for row, author in (
            session.query(SocialHiddenEvent, root.actor_user_id)
            .join(root, root.event_id == SocialHiddenEvent.root_id)
            .filter(
                SocialHiddenEvent.lifted_at.is_(None),
                SocialHiddenEvent.hidden_at >= since,
                ~announced("hidden:", SocialHiddenEvent.id),
            )
            .limit(BATCH_SIZE)
        ):
            # The author is stored so that blocks apply to the notice. It is not sent.
            notice(CARD_REMOVED, f"hidden:{row.id}", root_id=row.root_id, actor_user_id=author)

        for flag, prefix, author, audience in (
            (
                SocialBlock.notify_blocked,
                "blocked:",
                SocialBlock.blocker_id,
                SocialBlock.blocked_id,
            ),
            (
                SocialBlock.notify_blocker,
                "blocker:",
                SocialBlock.blocked_id,
                SocialBlock.blocker_id,
            ),
        ):
            for row_id, author_id, viewer_id in (
                session.query(SocialBlock.id, author, audience)
                .filter(
                    flag.is_(True),
                    SocialBlock.created_at >= since,
                    ~announced(prefix, SocialBlock.id),
                )
                .limit(BATCH_SIZE)
            ):
                notice(
                    VIEWER_WITHDRAWN,
                    f"{prefix}{row_id}",
                    actor_user_id=author_id,
                    related_user_id=viewer_id,
                )
        return sum(self._add(session, event) for event in notices)

    def _publish_momentum(self, session: Session) -> int:
        """Several public traders buying one token, counted from the stream itself."""
        now = datetime.utcnow()
        traders = func.count(func.distinct(SocialTradeEvent.actor_user_id))
        rows = (
            public_buyers(session)
            .filter(SocialTradeEvent.occurred_at >= now - MOMENTUM_WINDOW)
            .with_entities(SocialTradeEvent.chain, SocialTradeEvent.token, traders)
            .group_by(SocialTradeEvent.chain, SocialTradeEvent.token)
            .having(traders >= MOMENTUM_MIN_TRADERS)
            .all()
        )
        count = 0
        unusual = unusual_now(session, now) if rows else set()
        for chain, token, trader_count in rows:
            if (chain, token) in unusual:
                continue
            recent = session.query(
                exists().where(
                    and_(
                        SocialTradeEvent.event_type == TOKEN_MOMENTUM,
                        SocialTradeEvent.chain == chain,
                        SocialTradeEvent.token == token,
                        SocialTradeEvent.occurred_at >= now - MOMENTUM_COOLDOWN,
                    )
                )
            ).scalar()
            if recent:
                continue
            key = f"momentum:{chain}:{token}:{int(now.timestamp())}"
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
