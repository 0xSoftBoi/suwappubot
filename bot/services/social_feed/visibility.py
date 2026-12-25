"""The one place that decides who may see a social event.

Every reader (replay, live stream, feeds, notifications) goes through
``visible_events`` for the owner's consent and ``ViewerScope.allows`` for the
viewer's own filters. Consent is evaluated at read time, so switching sharing
off hides past events on the next read, not on the next publish.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import Iterable, Optional

from sqlalchemy import and_, exists, func, or_
from sqlalchemy.orm import Query, Session, aliased

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialSignal, SocialTradeEvent

SWAP_COMPLETED = "swap.completed"
COPY_COMPLETED = "copy.completed"
SWAP_CORRECTED = "swap.corrected"
SWAP_RETRACTED = "swap.retracted"
TOKEN_MOMENTUM = "token.momentum"
ACTOR_WITHDRAWN = "actor.withdrawn"

ROOT_TYPES = (SWAP_COMPLETED, COPY_COMPLETED, TOKEN_MOMENTUM)
TRADE_TYPES = (SWAP_COMPLETED, COPY_COMPLETED)


MUTE_TRADER = "mute_trader"
MUTE_TOKEN = "mute_token"
NOT_INTERESTED = "not_interested"

MOMENTUM_WINDOW = timedelta(minutes=60)
# Below three people a "several traders bought X" card would describe one or two
# identifiable ones.
MOMENTUM_MIN_TRADERS = 3


def consent_filter():
    """The actor shares trades now, under the epoch the event was published in."""
    return and_(
        TraderProfile.is_public.is_(True),
        SocialPreference.share_trades.is_(True),
        SocialPreference.share_epoch == SocialTradeEvent.share_epoch,
    )


def visible_events(session: Session) -> Query:
    """Rows of (event, profile, preference) that any signed-in viewer may see.

    ``actor.withdrawn`` stays visible by design: it is how an open client learns
    to drop a trader's cards. It carries the public trader id and nothing else.
    """
    return (
        session.query(SocialTradeEvent, TraderProfile, SocialPreference)
        .outerjoin(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .outerjoin(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .filter(
            or_(
                SocialTradeEvent.actor_user_id.is_(None),
                SocialTradeEvent.event_type == ACTOR_WITHDRAWN,
                consent_filter(),
            )
        )
    )


def public_buyers(session: Session) -> Query:
    """Shared, unretracted buys, joined and filtered but not yet aggregated."""
    retraction = aliased(SocialTradeEvent)
    return (
        session.query(SocialTradeEvent)
        .join(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .join(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .filter(
            SocialTradeEvent.event_type.in_(TRADE_TYPES),
            SocialTradeEvent.side == "buy",
            consent_filter(),
            ~exists().where(
                and_(
                    retraction.root_id == SocialTradeEvent.root_id,
                    retraction.event_type == SWAP_RETRACTED,
                )
            ),
        )
    )


def drop_thin_momentum(session: Session, rows: list) -> list:
    """Remove momentum rows that no longer describe enough sharing traders.

    If one of three buyers stops sharing, a card still saying "3 traders" next to
    the two visible ones would give the third away.
    """
    kept = []
    for row in rows:
        event = row[0]
        if event.event_type == TOKEN_MOMENTUM:
            still = (
                public_buyers(session)
                .filter(
                    SocialTradeEvent.chain == event.chain,
                    SocialTradeEvent.token == event.token,
                    SocialTradeEvent.occurred_at >= event.occurred_at - MOMENTUM_WINDOW,
                    SocialTradeEvent.occurred_at <= event.occurred_at,
                )
                .with_entities(func.count(func.distinct(SocialTradeEvent.actor_user_id)))
                .scalar()
            )
            if int(still or 0) < max(MOMENTUM_MIN_TRADERS, int(event.trader_count or 0)):
                continue
        kept.append(row)
    return kept


def token_key(chain: Optional[str], token: Optional[str]) -> str:
    """Mute key for a token on a chain. Addresses keep their case off EVM."""
    raw = (token or "").strip()
    normalized = raw if len(raw) > 20 and not raw.startswith("0x") else raw.lower()
    return f"{(chain or '').strip().lower()}:{normalized}"


@dataclass
class ViewerScope:
    """What one viewer has chosen not to see."""

    viewer_id: int
    hidden_actor_ids: set[int] = field(default_factory=set)
    hidden_tokens: set[str] = field(default_factory=set)
    hidden_roots: set[str] = field(default_factory=set)

    def allows(self, event: SocialTradeEvent) -> bool:
        if event.event_type == ACTOR_WITHDRAWN:
            return True
        if event.actor_user_id is not None and event.actor_user_id in self.hidden_actor_ids:
            return False
        if event.root_id in self.hidden_roots:
            return False
        return token_key(event.chain, event.token) not in self.hidden_tokens


def load_viewer_scopes(session: Session, viewer_ids: Iterable[int]) -> dict[int, ViewerScope]:
    """Scopes for many viewers at once.

    Every rule about what a viewer does not see belongs here and nowhere else, so
    that a feed read and a notification cannot disagree.
    """
    scopes = {viewer_id: ViewerScope(viewer_id=viewer_id) for viewer_id in viewer_ids}
    rows = session.query(SocialSignal.viewer_id, SocialSignal.kind, SocialSignal.target).filter(
        SocialSignal.viewer_id.in_(scopes)
    )
    for viewer_id, kind, target in rows:
        scope = scopes[viewer_id]
        if kind == MUTE_TRADER:
            scope.hidden_actor_ids.add(int(target))
        elif kind == MUTE_TOKEN:
            scope.hidden_tokens.add(target)
        elif kind == NOT_INTERESTED:
            scope.hidden_roots.add(target)
    return scopes


def load_viewer_scope(session: Session, viewer_id: int) -> ViewerScope:
    return load_viewer_scopes(session, [viewer_id])[viewer_id]
