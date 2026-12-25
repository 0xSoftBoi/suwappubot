"""Public JSON shape of a social event.

This is an allow-list. Anything not named here (wallet address, transaction
hash, swap id, internal user id, quote or route data) never leaves the server.
"""

from __future__ import annotations

from datetime import datetime
from typing import Optional

from sqlalchemy.orm import Session

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent
from bot.services.social_feed.visibility import (
    ACTOR_SUSPENDED,
    ACTOR_WITHDRAWN,
    CARD_REMOVED,
    TOKEN_MOMENTUM,
    VIEWER_WITHDRAWN,
    suspended,
)

# A win rate over a handful of trades is noise, so it is withheld until then.
MIN_TRADES_FOR_WIN_RATE = 10


def iso(value: Optional[datetime]) -> Optional[str]:
    return f"{value.replace(tzinfo=None).isoformat(timespec='seconds')}Z" if value else None


def public_name(profile: TraderProfile, preference: Optional[SocialPreference]) -> str:
    # Not profile.display_name: that is filled from the Telegram username or an
    # OAuth name without the trader choosing it.
    chosen = preference.public_name if preference else None
    return chosen or f"Trader {profile.id}"


def actor_card(profile: TraderProfile, preference: Optional[SocialPreference]) -> dict:
    trades = int(profile.total_trades or 0)
    return {
        "traderId": str(profile.id),
        "name": public_name(profile, preference),
        "emoji": profile.avatar_emoji or None,
        "trades": trades,
        "winRate": (
            round(float(profile.win_rate or 0), 1) if trades >= MIN_TRADES_FOR_WIN_RATE else None
        ),
    }


Related = dict[int, tuple[TraderProfile, SocialPreference]]


def related_profiles(session: Session, events: list[SocialTradeEvent]) -> Related:
    """Copied traders who are sharing now. ``serialize_event`` checks the epoch."""
    ids = {event.related_user_id for event in events if event.related_user_id}
    if not ids:
        return {}
    rows = (
        session.query(TraderProfile, SocialPreference)
        .join(SocialPreference, SocialPreference.user_id == TraderProfile.user_id)
        .filter(
            TraderProfile.user_id.in_(ids),
            TraderProfile.is_public.is_(True),
            SocialPreference.share_trades.is_(True),
            ~suspended(TraderProfile.user_id),
        )
        .all()
    )
    return {profile.user_id: (profile, preference) for profile, preference in rows}


def serialize_event(
    event: SocialTradeEvent,
    profile: Optional[TraderProfile],
    preference: Optional[SocialPreference],
    related: Optional[Related] = None,
) -> dict:
    base = {
        "id": event.event_id,
        "cursor": str(event.id),
        "type": event.event_type,
        "rootId": event.root_id,
        "revision": int(event.revision or 0),
        "occurredAt": iso(event.occurred_at),
        "publishedAt": iso(event.published_at),
        "actor": None,
        "trade": None,
        "copiedFrom": None,
        "momentum": None,
    }
    if event.event_type == CARD_REMOVED:
        return base
    if event.event_type in (ACTOR_WITHDRAWN, ACTOR_SUSPENDED, VIEWER_WITHDRAWN):
        base["type"] = ACTOR_WITHDRAWN
        base["actor"] = {"traderId": str(profile.id)} if profile else None
        return base

    if event.event_type == TOKEN_MOMENTUM:
        base["momentum"] = {
            "token": event.token,
            "chain": event.chain,
            "traderCount": event.trader_count,
            "windowMinutes": 60,
        }
        return base

    base["actor"] = actor_card(profile, preference) if profile else None
    # Checked at read time as well as at publish time, so hiding amounts also
    # hides the ones already published.
    amounts = bool(preference and preference.show_amounts)
    base["trade"] = {
        "side": event.side,
        "token": event.token,
        "chain": event.chain,
        "fromToken": event.from_token,
        "toToken": event.to_token,
        "fromChain": event.from_chain,
        "toChain": event.to_chain,
        "amountUsd": event.amount_usd if amounts else None,
        "receivedUsd": event.received_usd if amounts else None,
    }
    copied = (related or {}).get(event.related_user_id) if event.related_user_id else None
    if copied is not None and copied[1].share_epoch == event.related_epoch:
        base["copiedFrom"] = {"traderId": str(copied[0].id), "name": public_name(*copied)}
    return base
