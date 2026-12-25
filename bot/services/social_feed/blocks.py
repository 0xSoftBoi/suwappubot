"""Blocking another person on the feed.

A block works both ways and is silent. To the blocked person, everything looks
exactly as it would if the other one had stopped sharing.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import or_
from sqlalchemy.orm import Session

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialFollow, SocialTradeEvent
from bot.models.social_safety import SocialBlock
from bot.services.social_feed.feed import copied_user_ids
from bot.services.social_feed.serialize import iso, public_name
from bot.services.social_feed.visibility import TRADE_TYPES, sharing_trader, visible_events

MAX_BLOCKS = 5000
# Matches how far back the publisher announces that a trader stopped sharing.
NOTICE_WINDOW = timedelta(days=7)


class TraderNotFound(Exception):
    pass


class CannotBlockSelf(Exception):
    pass


class TooManyBlocks(Exception):
    pass


def trader_by_id(session: Session, trader_id: int) -> TraderProfile:
    """Any trader, sharing or not: somebody who hid can still be blocked."""
    profile = session.get(TraderProfile, trader_id)
    if profile is None:
        raise TraderNotFound()
    return profile


def trader_by_event(session: Session, event_id: str) -> TraderProfile:
    """Whoever made the trade on a card, even after the card is gone.

    Event ids are random, so knowing one means having been shown the card.
    """
    profile = (
        session.query(TraderProfile)
        .join(SocialTradeEvent, SocialTradeEvent.actor_user_id == TraderProfile.user_id)
        .filter(SocialTradeEvent.event_id == event_id, SocialTradeEvent.event_type.in_(TRADE_TYPES))
        .first()
    )
    if profile is None:
        raise TraderNotFound()
    return profile


def _has_recent_cards(session: Session, user_id: int) -> bool:
    return (
        visible_events(session)
        .filter(
            SocialTradeEvent.actor_user_id == user_id,
            SocialTradeEvent.event_type.in_(TRADE_TYPES),
            SocialTradeEvent.published_at >= datetime.utcnow() - NOTICE_WINDOW,
        )
        .first()
        is not None
    )


def block(session: Session, viewer_id: int, profile: TraderProfile) -> dict:
    other = profile.user_id
    if other == viewer_id:
        raise CannotBlockSelf()
    mine = session.query(SocialBlock).filter_by(blocker_id=viewer_id)
    if mine.filter_by(blocked_id=other).first() is None:
        if mine.count() >= MAX_BLOCKS:
            raise TooManyBlocks()
        # The name is only used if the viewer can see it now. Otherwise this list
        # would show the chosen name of somebody who has gone private.
        seen = sharing_trader(session, viewer_id, profile.id)
        # If the other side blocked first, neither has the other's cards.
        already = session.query(SocialBlock.id).filter_by(blocker_id=other, blocked_id=viewer_id)
        fresh = already.first() is None
        session.add(
            SocialBlock(
                blocker_id=viewer_id,
                blocked_id=other,
                label=public_name(*seen) if seen else f"Trader {profile.id}",
                notify_blocker=fresh and _has_recent_cards(session, other),
                notify_blocked=fresh and _has_recent_cards(session, viewer_id),
            )
        )
    session.query(SocialFollow).filter(
        or_(
            (SocialFollow.follower_id == viewer_id) & (SocialFollow.trader_user_id == other),
            (SocialFollow.follower_id == other) & (SocialFollow.trader_user_id == viewer_id),
        )
    ).delete(synchronize_session=False)
    session.flush()
    return block_state(session, viewer_id, profile)


def unblock(session: Session, viewer_id: int, profile: TraderProfile) -> dict:
    session.query(SocialBlock).filter_by(blocker_id=viewer_id, blocked_id=profile.user_id).delete()
    return block_state(session, viewer_id, profile)


def block_state(session: Session, viewer_id: int, profile: TraderProfile) -> dict:
    row = (
        session.query(SocialBlock.id)
        .filter_by(blocker_id=viewer_id, blocked_id=profile.user_id)
        .first()
    )
    return {
        "traderId": str(profile.id),
        "blocked": row is not None,
        # Blocking does not stop copy trading, which has its own money settings.
        # The client has to say so and point at them.
        "copying": profile.user_id in copied_user_ids(session, viewer_id),
    }


def list_blocks(session: Session, viewer_id: int, before: Optional[int], limit: int) -> dict:
    query = (
        session.query(SocialBlock, TraderProfile.id)
        .join(TraderProfile, TraderProfile.user_id == SocialBlock.blocked_id)
        .filter(SocialBlock.blocker_id == viewer_id)
    )
    if before is not None:
        query = query.filter(SocialBlock.id < before)
    rows = query.order_by(SocialBlock.id.desc()).limit(limit + 1).all()
    page = rows[:limit]
    return {
        "items": [
            {"traderId": str(trader_id), "name": row.label, "blockedAt": iso(row.created_at)}
            for row, trader_id in page
        ],
        "nextCursor": str(page[-1][0].id) if len(rows) > limit else None,
    }
