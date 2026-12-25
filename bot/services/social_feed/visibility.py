"""The one place that decides who may see a social event.

Every reader (replay, live stream, feeds, notifications) goes through
``visible_events`` for the owner's consent and ``ViewerScope.allows`` for the
viewer's own filters. Consent is evaluated at read time, so switching sharing
off hides past events on the next read, not on the next publish.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from sqlalchemy import and_, or_
from sqlalchemy.orm import Query, Session

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent

SWAP_COMPLETED = "swap.completed"
COPY_COMPLETED = "copy.completed"
SWAP_CORRECTED = "swap.corrected"
SWAP_RETRACTED = "swap.retracted"
TOKEN_MOMENTUM = "token.momentum"
ACTOR_WITHDRAWN = "actor.withdrawn"

ROOT_TYPES = (SWAP_COMPLETED, COPY_COMPLETED, TOKEN_MOMENTUM)
TRADE_TYPES = (SWAP_COMPLETED, COPY_COMPLETED)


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


def load_viewer_scope(session: Session, viewer_id: int) -> ViewerScope:
    return ViewerScope(viewer_id=viewer_id)
