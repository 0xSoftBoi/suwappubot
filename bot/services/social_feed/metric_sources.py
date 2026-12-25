"""Facts the metrics take from other parts of the feed, when those parts exist.

Paper trades, trade intents, reports, blocks and notifications each ship
separately. Every reader here returns None when its table or module is missing or
cannot be read, and the report shows None as "not measured". A zero would claim
that nothing happened.

Only what the metrics need is read: who, which card, and when. Amounts are never
selected.
"""

from __future__ import annotations

import importlib
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import inspect, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Fact:
    """Something one person did. ``user_id`` never leaves this package."""

    kind: str
    user_id: int
    root_id: Optional[str]
    at: Optional[datetime] = None


def _rows(session: Session, sql: str, **params) -> Optional[list]:
    try:
        # A savepoint, so a missing table does not end the whole transaction.
        with session.begin_nested():
            return session.execute(text(sql), params).all()
    except SQLAlchemyError as exc:
        logger.debug("[social_metrics] optional source not read: %s", type(exc).__name__)
        return None


def _exists(session: Session, table: str) -> bool:
    return inspect(session.connection()).has_table(table)


def _facts(session: Session, table: str, sql: str, since: datetime, until: datetime):
    if not _exists(session, table):
        return None
    rows = _rows(session, sql, since=since, until=until)
    return None if rows is None else [Fact(*row) for row in rows]


def signals(session: Session, since: datetime, until: datetime) -> list[Fact]:
    """Mutes and hidden cards. A mute that was undone again has no row to count."""
    rows = session.execute(
        text(
            "SELECT kind, viewer_id, CASE WHEN kind = 'not_interested' THEN target END "
            "FROM social_signals WHERE created_at >= :since AND created_at < :until"
        ),
        {"since": since, "until": until},
    )
    return [Fact(*row) for row in rows]


def reports(session: Session, since: datetime, until: datetime) -> Optional[list[Fact]]:
    return _facts(
        session,
        "social_reports",
        "SELECT 'report', reporter_id, target_root_id FROM social_reports "
        "WHERE created_at >= :since AND created_at < :until",
        since,
        until,
    )


def blocks(session: Session, since: datetime, until: datetime) -> Optional[list[Fact]]:
    return _facts(
        session,
        "social_blocks",
        "SELECT 'block', blocker_id, NULL FROM social_blocks "
        "WHERE created_at >= :since AND created_at < :until",
        since,
        until,
    )


def paper_trades(session: Session, since: datetime, until: datetime) -> Optional[list[Fact]]:
    """Paper fills that came from a card."""
    return _facts(
        session,
        "social_paper_fills",
        "SELECT 'paper', user_id, event_root_id, created_at FROM social_paper_fills "
        "WHERE event_root_id IS NOT NULL AND created_at >= :since AND created_at < :until",
        since,
        until,
    )


@dataclass(frozen=True)
class LinkedSwap:
    user_id: int
    root_id: str
    swap_id: int
    status: str
    # Received value against quoted value, as a ratio. No amount is kept.
    received_ratio: Optional[float]


def linked_swaps(session: Session, since: datetime, until: datetime) -> Optional[list[LinkedSwap]]:
    """Real swaps that a trade intent ties to a card."""
    if not _exists(session, "social_trade_intents"):
        return None
    rows = _rows(
        session,
        "SELECT i.user_id, i.event_root_id, s.id, s.status, "
        "  CASE WHEN s.status = 'completed' AND s.to_amount_usd > 0 "
        "       THEN s.realized_to_amount_usd / s.to_amount_usd END "
        "FROM social_trade_intents i JOIN swap_transactions s ON s.id = i.matched_swap_id "
        "WHERE i.kind = 'live' AND i.created_at >= :since AND i.created_at < :until",
        since=since,
        until=until,
    )
    return None if rows is None else [LinkedSwap(*row) for row in rows]


def notification_stats(session: Session, since: datetime) -> Optional[dict]:
    try:
        module = importlib.import_module("bot.services.social_feed.notifications")
        with session.begin_nested():
            return module.delivery_stats(session, since)
    except (ImportError, AttributeError):
        return None
    except (SQLAlchemyError, TypeError):
        logger.warning("[social_metrics] notification stats could not be read")
        return None


def publishing_paused(session: Session) -> bool:
    """An operator paused publishing, so a quiet feed is intended."""
    if not _exists(session, "social_switches"):
        return False
    rows = _rows(session, "SELECT bool_or(publishing_paused OR mode = 'off') FROM social_switches")
    return bool(rows and rows[0][0])


@dataclass(frozen=True)
class SwapCount:
    user_id: int
    completed: int
    from_card: Optional[int]  # None while there is nothing to attribute with
    last_completed_at: datetime


def swaps_by_user(session: Session, since: datetime, until: datetime) -> list[SwapCount]:
    """Completed swaps per person trading themselves, and how many came from a card."""
    linked = _exists(session, "social_trade_intents")
    join = "LEFT JOIN social_trade_intents i ON i.matched_swap_id = s.id" if linked else ""
    rows = session.execute(
        text(
            f"SELECT s.user_id, count(*), {'count(i.id)' if linked else 'NULL'}, "
            f"max(s.completed_at) FROM swap_transactions s {join} "
            "WHERE s.status = 'completed' AND s.agent_id IS NULL "
            "AND s.completed_at >= :since AND s.completed_at < :until "
            "AND s.created_at >= :earliest GROUP BY s.user_id"
        ),
        {"since": since, "until": until, "earliest": since - timedelta(days=7)},
    )
    return [SwapCount(*row) for row in rows]
