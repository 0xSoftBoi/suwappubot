"""The one place that decides who may see a social event.

Every reader (replay, live stream, feeds, notifications) goes through
``visible_events`` for the owner's consent and ``ViewerScope.allows`` for the
viewer's own filters. Consent is evaluated at read time, so switching sharing
off hides past events on the next read, not on the next publish.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Iterable, Optional

from sqlalchemy import and_, exists, func, or_
from sqlalchemy.orm import Query, Session, aliased

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialSignal, SocialTradeEvent
from bot.models.social_safety import SocialBlock, SocialHiddenEvent, SocialSuspension
from bot.models.swap import SwapTransaction

SWAP_COMPLETED = "swap.completed"
COPY_COMPLETED = "copy.completed"
SWAP_CORRECTED = "swap.corrected"
SWAP_RETRACTED = "swap.retracted"
TOKEN_MOMENTUM = "token.momentum"
ACTOR_WITHDRAWN = "actor.withdrawn"
CARD_REMOVED = "card.removed"
# Stored under their own names, sent as ``actor.withdrawn``. A client gets the
# same message whether a trader stopped sharing, was suspended or blocked it.
ACTOR_SUSPENDED = "actor.suspended"
VIEWER_WITHDRAWN = "viewer.withdrawn"  # related_user_id is the only audience

ROOT_TYPES = (SWAP_COMPLETED, COPY_COMPLETED, TOKEN_MOMENTUM)
TRADE_TYPES = (SWAP_COMPLETED, COPY_COMPLETED)


MUTE_TRADER = "mute_trader"
MUTE_TOKEN = "mute_token"
NOT_INTERESTED = "not_interested"

# How far back the feeds and a stream without a cursor look.
HISTORY = timedelta(days=30)

MOMENTUM_WINDOW = timedelta(minutes=60)
MOMENTUM_MIN_USD = 10.0
# Below three people a "several traders bought X" card would describe one or two
# identifiable ones.
MOMENTUM_MIN_TRADERS = 3


def suspended(user_id_column):
    """An operator has taken this person off the feed, and the time is not up."""
    return exists().where(
        and_(
            SocialSuspension.user_id == user_id_column,
            SocialSuspension.ended_at.is_(None),
            or_(
                SocialSuspension.expires_at.is_(None),
                SocialSuspension.expires_at > datetime.utcnow(),
            ),
        )
    )


def suspension_until(session: Session, user_id: int) -> tuple[bool, Optional[datetime]]:
    """Whether this person is suspended now, and until when if there is an end."""
    row = (
        session.query(SocialSuspension.expires_at)
        .filter(SocialSuspension.user_id == user_id, SocialSuspension.ended_at.is_(None))
        .first()
    )
    if row is None or (row[0] is not None and row[0] <= datetime.utcnow()):
        return False, None
    return True, row[0]


def hidden_card():
    """An operator has hidden the card this event belongs to."""
    return exists().where(
        and_(
            SocialHiddenEvent.root_id == SocialTradeEvent.root_id,
            SocialHiddenEvent.lifted_at.is_(None),
        )
    )


def consent_filter():
    """The actor shares trades now, under the epoch the event was published in.

    A suspension counts as not sharing, so every reader treats the two alike.
    """
    return and_(
        ~suspended(SocialTradeEvent.actor_user_id),
        TraderProfile.is_public.is_(True),
        SocialPreference.share_trades.is_(True),
        SocialPreference.share_epoch == SocialTradeEvent.share_epoch,
    )


def visible_events(session: Session) -> Query:
    """Rows of (event, profile, preference) that any signed-in viewer may see.

    ``actor.withdrawn`` stays visible by design: it is how an open client learns
    to drop a trader's cards. It carries the public trader id and nothing else.
    The notices for a suspension and a hidden card are visible only while those
    last, so a later replay does not drop cards that are back.
    """
    return (
        session.query(SocialTradeEvent, TraderProfile, SocialPreference)
        .outerjoin(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .outerjoin(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .filter(
            or_(
                and_(
                    SocialTradeEvent.actor_user_id.is_(None),
                    SocialTradeEvent.event_type != CARD_REMOVED,
                ),
                SocialTradeEvent.event_type.in_([ACTOR_WITHDRAWN, VIEWER_WITHDRAWN]),
                and_(
                    SocialTradeEvent.event_type == ACTOR_SUSPENDED,
                    suspended(SocialTradeEvent.actor_user_id),
                ),
                and_(SocialTradeEvent.event_type == CARD_REMOVED, hidden_card()),
                consent_filter(),
            ),
            or_(SocialTradeEvent.event_type == CARD_REMOVED, ~hidden_card()),
        )
    )


def public_buyers(session: Session) -> Query:
    """Shared, unretracted buys, joined and filtered but not yet aggregated.

    Tiny buys are left out, so that a crowd costs something to fake.
    """
    retraction = aliased(SocialTradeEvent)
    return (
        session.query(SocialTradeEvent)
        .join(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .join(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .join(SwapTransaction, SwapTransaction.id == SocialTradeEvent.source_swap_id)
        .filter(
            SwapTransaction.from_amount_usd >= MOMENTUM_MIN_USD,
            SocialTradeEvent.event_type.in_(TRADE_TYPES),
            SocialTradeEvent.side == "buy",
            consent_filter(),
            ~hidden_card(),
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


def within(session: Session, age: timedelta):
    """Limits a stream read to recent rows by id, which keeps it an index range.

    Without it a read has to walk the whole history whenever most of it is no
    longer visible.
    """
    first = (
        session.query(func.min(SocialTradeEvent.id))
        .filter(SocialTradeEvent.published_at >= datetime.utcnow() - age)
        .scalar()
    )
    return SocialTradeEvent.id >= int(first or 0)


@dataclass
class ViewerScope:
    """What one viewer has chosen not to see, and who is hidden by a block."""

    viewer_id: int
    # Blocks in either direction. Also part of ``hidden_actor_ids``.
    blocked_ids: set[int] = field(default_factory=set)
    hidden_actor_ids: set[int] = field(default_factory=set)
    hidden_tokens: set[str] = field(default_factory=set)
    hidden_roots: set[str] = field(default_factory=set)

    def allows(self, event: SocialTradeEvent) -> bool:
        blocked = event.actor_user_id in self.blocked_ids
        if event.event_type == VIEWER_WITHDRAWN:
            return blocked and event.related_user_id == self.viewer_id
        if blocked:
            # Notices too: "this trader stopped sharing" would tell a blocked
            # person that the trader had been sharing until now.
            return False
        if event.event_type in (ACTOR_WITHDRAWN, ACTOR_SUSPENDED):
            return True
        if event.actor_user_id is not None and event.actor_user_id in self.hidden_actor_ids:
            return False
        if event.root_id in self.hidden_roots:
            return False
        return token_key(event.chain, event.token) not in self.hidden_tokens

    def filter(self, query: Query) -> Query:
        """The part of ``allows`` about people, in SQL.

        A page must not be cut around rows this viewer may not see: a short page or
        a cursor that stops on such a row tells a blocked person that it is there.
        """
        mine = and_(
            SocialTradeEvent.event_type == VIEWER_WITHDRAWN,
            SocialTradeEvent.related_user_id == self.viewer_id,
            SocialTradeEvent.actor_user_id.in_(self.blocked_ids),
        )
        others = [SocialTradeEvent.event_type != VIEWER_WITHDRAWN]
        if self.blocked_ids:
            others.append(
                or_(
                    SocialTradeEvent.actor_user_id.is_(None),
                    SocialTradeEvent.actor_user_id.notin_(self.blocked_ids),
                )
            )
        return query.filter(or_(mine, and_(*others)))

    def redact(self, event: SocialTradeEvent, payload: dict) -> dict:
        """Drop the name of a blocked trader from somebody else's copied trade.

        Payloads are shared between streams, so this returns a new one.
        """
        if payload.get("copiedFrom") and event.related_user_id in self.blocked_ids:
            return {**payload, "copiedFrom": None}
        return payload


def blocked_ids(session: Session, viewer_id: int) -> set[int]:
    """Everyone this person blocked or was blocked by."""
    rows = session.query(SocialBlock.blocker_id, SocialBlock.blocked_id).filter(
        or_(SocialBlock.blocker_id == viewer_id, SocialBlock.blocked_id == viewer_id)
    )
    return {blocked if blocker == viewer_id else blocker for blocker, blocked in rows}


def before_suspension_end(user_id_column, started_at_column):
    """A trade begun before the person's latest suspension ended, or during it.

    Such a trade is not published once the suspension is over. If it had been due
    before the suspension, it would be on the feed already.
    """
    end = func.coalesce(SocialSuspension.ended_at, SocialSuspension.expires_at)
    return exists().where(
        and_(
            SocialSuspension.user_id == user_id_column,
            or_(end.is_(None), started_at_column < end),
        )
    )


def on_feed(session: Session, user_ids: set[int]) -> set[int]:
    """Which of these people are sharing and not suspended."""
    if not user_ids:
        return set()
    rows = (
        session.query(TraderProfile.user_id)
        .join(SocialPreference, SocialPreference.user_id == TraderProfile.user_id)
        .filter(
            TraderProfile.user_id.in_(user_ids),
            TraderProfile.is_public.is_(True),
            SocialPreference.share_trades.is_(True),
            ~suspended(TraderProfile.user_id),
        )
    )
    return {row[0] for row in rows}


def sharing_trader(
    session: Session, viewer_id: int, trader_id: int, through_own_block: bool = False
) -> Optional[tuple[TraderProfile, SocialPreference]]:
    """A trader who is on the feed for this viewer, by public trader id.

    None covers every other case alike: no such trader, private, not sharing,
    suspended, or a block in either direction. ``through_own_block`` still finds
    somebody the viewer blocked themselves, so blocking first and reporting
    second works.
    """
    row = (
        session.query(TraderProfile, SocialPreference)
        .join(SocialPreference, SocialPreference.user_id == TraderProfile.user_id)
        .filter(
            TraderProfile.id == trader_id,
            TraderProfile.is_public.is_(True),
            SocialPreference.share_trades.is_(True),
            ~suspended(TraderProfile.user_id),
        )
        .first()
    )
    if row is None:
        return None
    blocks = session.query(SocialBlock.id).filter_by(
        blocker_id=row[0].user_id, blocked_id=viewer_id
    )
    if blocks.first() is not None:
        return None
    if not through_own_block:
        mine = session.query(SocialBlock.id).filter_by(
            blocker_id=viewer_id, blocked_id=row[0].user_id
        )
        if mine.first() is not None:
            return None
    return row[0], row[1]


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
    pairs = session.query(SocialBlock.blocker_id, SocialBlock.blocked_id).filter(
        or_(SocialBlock.blocker_id.in_(scopes), SocialBlock.blocked_id.in_(scopes))
    )
    for blocker, blocked in pairs:
        if blocker in scopes:
            scopes[blocker].blocked_ids.add(blocked)
        if blocked in scopes:
            scopes[blocked].blocked_ids.add(blocker)
    for scope in scopes.values():
        scope.hidden_actor_ids |= scope.blocked_ids
    return scopes


def load_viewer_scope(session: Session, viewer_id: int) -> ViewerScope:
    return load_viewer_scopes(session, [viewer_id])[viewer_id]
