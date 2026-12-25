"""The For You, Following and Latest feeds, built only from the event stream."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import math
import time
from datetime import datetime, timedelta
from typing import Literal, Optional

from sqlalchemy import and_, exists, or_
from sqlalchemy.orm import Session, aliased

from bot.models.copy_trading import CopyFollow, TraderProfile
from bot.models.positions import UserPosition
from bot.models.social_feed import SocialFollow, SocialPreference, SocialTradeEvent
from bot.services.social_feed.actions import actions_paused, card_action, risk_reference
from bot.services.social_feed.experiments import weights_for
from bot.services.social_feed.ranking import Signals, score, spread
from bot.services.social_feed.safeguards import Penalties, notices
from bot.services.social_feed.serialize import related_profiles, serialize_event
from bot.services.social_feed.stream import head_cursor
from bot.services.social_feed.visibility import (
    ROOT_TYPES,
    SWAP_CORRECTED,
    SWAP_RETRACTED,
    ViewerScope,
    blocked_ids,
    drop_thin_momentum,
    load_viewer_scope,
    on_feed,
    sharing_trader,
    visible_events,
)
from bot.utils.redis_cache import redis_cache
from database.db import get_session, run_in_db

FeedKind = Literal["for-you", "following", "latest"]

RANK_WINDOW = timedelta(hours=72)
RANK_CANDIDATES = 600
SNAPSHOT_TTL_SECONDS = 900
MAX_SCAN_PAGES = 5


class InvalidCursor(Exception):
    pass


def _encode(data: dict) -> str:
    raw = json.dumps(data, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _decode(cursor: str, kind: str) -> dict:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.b64decode(padded, altchars=b"-_", validate=True))
        if data["k"] != kind:
            raise InvalidCursor()
        out = {"i": int(data["i"])}
        if kind == "for-you":
            out |= {"c": int(data["c"]), "t": int(data["t"]), "s": float(data["s"])}
            datetime.utcfromtimestamp(out["t"])
        if not math.isfinite(out.get("s", 0.0)):
            raise InvalidCursor()
        if not all(0 <= out[key] < 2**63 for key in out if key != "s"):
            raise InvalidCursor()
        return out
    except (KeyError, TypeError, ValueError, OverflowError, OSError, binascii.Error) as exc:
        raise InvalidCursor() from exc


def copied_user_ids(session: Session, viewer_id: int) -> set[int]:
    rows = session.query(CopyFollow.trader_id).filter(
        CopyFollow.follower_id == viewer_id, CopyFollow.is_active.is_(True)
    )
    return {row[0] for row in rows}


def followed_user_ids(session: Session, viewer_id: int) -> set[int]:
    """Traders followed on the feed, plus the ones being copied already."""
    rows = session.query(SocialFollow.trader_user_id).filter(SocialFollow.follower_id == viewer_id)
    return {row[0] for row in rows} | copied_user_ids(session, viewer_id)


def _held_tokens(session: Session, viewer_id: int) -> set[tuple[str, str]]:
    rows = session.query(UserPosition.chain, UserPosition.token).filter(
        UserPosition.user_id == viewer_id, UserPosition.qty > 0
    )
    return {((chain or "").lower(), (token or "").upper()) for chain, token in rows}


def _roots(session: Session, scope: ViewerScope):
    """Card events this viewer may see, minus the ones taken back."""
    retraction = aliased(SocialTradeEvent)
    query = visible_events(session).filter(
        SocialTradeEvent.event_type.in_(ROOT_TYPES),
        ~exists().where(
            and_(
                retraction.root_id == SocialTradeEvent.root_id,
                retraction.event_type == SWAP_RETRACTED,
            )
        ),
    )
    if scope.hidden_actor_ids:
        query = query.filter(
            or_(
                SocialTradeEvent.actor_user_id.is_(None),
                SocialTradeEvent.actor_user_id.notin_(scope.hidden_actor_ids),
            )
        )
    return query


def _hydrate(session: Session, viewer_id: int, rows: list, followed: set[int]) -> list[dict]:
    """Everything a card needs in one payload, with the latest correction applied."""
    now = datetime.utcnow()
    paused = actions_paused(session)
    events = [event for event, _p, _s in rows]
    related = related_profiles(session, events)
    for user_id in blocked_ids(session, viewer_id):
        related.pop(user_id, None)
    received: dict[str, float] = {}
    if events:
        fixes = (
            session.query(SocialTradeEvent.root_id, SocialTradeEvent.received_usd)
            .filter(
                SocialTradeEvent.root_id.in_([event.root_id for event in events]),
                SocialTradeEvent.event_type == SWAP_CORRECTED,
            )
            .order_by(SocialTradeEvent.revision.asc())
        )
        received = {root: value for root, value in fixes if value is not None}
    cards = []
    for event, profile, preference in rows:
        card = serialize_event(event, profile, preference, related)
        if card["trade"] and card["trade"]["amountUsd"] is not None and event.root_id in received:
            card["trade"]["receivedUsd"] = received[event.root_id]
        if card["actor"]:
            card["actor"]["isFollowed"] = event.actor_user_id in followed
            card["actor"]["isYou"] = event.actor_user_id == viewer_id
        card["action"] = card_action(event, now, paused=paused)
        card["risk"] = {**risk_reference(event), "notices": notices(session, event)}
        cards.append(card)
    return cards


def _by_time(viewer_id: int, kind: FeedKind, before: Optional[int], limit: int) -> dict:
    """Latest and Following: newest first, keyed by event id."""
    with get_session() as session:
        scope = load_viewer_scope(session, viewer_id)
        followed = followed_user_ids(session, viewer_id)
        # Counts only traders who are on the feed for this viewer. Otherwise the
        # reason would change when a block removes a follow, and give it away.
        if kind == "following" and not on_feed(session, followed - scope.blocked_ids):
            return {"items": [], "nextCursor": None, "emptyReason": "not_following_anyone"}

        query = _roots(session, scope)
        if kind == "following":
            query = query.filter(SocialTradeEvent.actor_user_id.in_(followed))

        kept: list = []
        more = True
        for _ in range(MAX_SCAN_PAGES):
            page = query
            if before is not None:
                page = page.filter(SocialTradeEvent.id < before)
            rows = page.order_by(SocialTradeEvent.id.desc()).limit(limit + 1).all()
            more = len(rows) > limit
            rows = rows[:limit]
            if rows:
                before = int(rows[-1][0].id)
            kept += drop_thin_momentum(session, [row for row in rows if scope.allows(row[0])])
            if len(kept) >= limit or not more:
                break
        if len(kept) > limit:
            kept, more = kept[:limit], True
            before = int(kept[-1][0].id)
        items = _hydrate(session, viewer_id, kept, followed)
        return {
            "items": items,
            "nextCursor": _encode({"k": kind, "i": before}) if more and before else None,
            "emptyReason": None if items else "no_activity",
        }


def _rank(viewer_id: int, ceiling: int, as_of: datetime) -> tuple[list, dict[str, dict]]:
    """Order every candidate as of one moment. Returns [[score, id]] and reasons."""
    with get_session() as session:
        scope = load_viewer_scope(session, viewer_id)
        followed = followed_user_ids(session, viewer_id)
        held = _held_tokens(session, viewer_id)
        weights = weights_for(session, viewer_id, as_of)
        rows = (
            _roots(session, scope)
            .filter(
                SocialTradeEvent.id <= ceiling,
                SocialTradeEvent.occurred_at >= as_of - RANK_WINDOW,
                or_(
                    SocialTradeEvent.actor_user_id.is_(None),
                    SocialTradeEvent.actor_user_id != viewer_id,
                ),
            )
            .order_by(SocialTradeEvent.id.desc())
            .limit(RANK_CANDIDATES)
            .all()
        )
        ranked, reasons = [], {}
        penalties = Penalties(session, [row[0] for row in rows])
        for event, profile, preference in rows:
            if not scope.allows(event):
                continue
            shows_amount = bool(preference and preference.show_amounts)
            value, why = score(
                Signals(
                    age_seconds=(as_of - event.occurred_at).total_seconds(),
                    is_followed=event.actor_user_id in followed,
                    trades=int(profile.total_trades or 0) if profile else 0,
                    win_rate=float(profile.win_rate or 0) if profile else 0.0,
                    holds_token=((event.chain or "").lower(), (event.token or "").upper()) in held,
                    amount_usd=event.amount_usd if shows_amount else None,
                    trader_count=int(event.trader_count or 0),
                    safety_penalty=penalties.of(event),
                ),
                weights,
            )
            # Reports are part of it, so nobody is told that a card was lowered.
            why.pop("safety", None)
            ranked.append((value, int(event.id), event.actor_user_id))
            reasons[str(event.id)] = why
        return [list(pair) for pair in spread(ranked)], reasons


def _load_ranked(viewer_id: int, order: list, start: int, limit: int) -> tuple[list[dict], int]:
    """Hydrate from ``start``, checking consent and mutes again for each card.

    The stored order can be minutes old, so a card is only as visible as it is now.
    """
    with get_session() as session:
        scope = load_viewer_scope(session, viewer_id)
        followed = followed_user_ids(session, viewer_id)
        kept: list = []
        position = start
        while position < len(order) and len(kept) < limit:
            ids = [int(pair[1]) for pair in order[position : position + limit]]
            found = {
                int(row[0].id): row
                for row in _roots(session, scope).filter(SocialTradeEvent.id.in_(ids)).all()
            }
            for event_id in ids:
                position += 1
                row = found.get(event_id)
                if row is None or not scope.allows(row[0]):
                    continue
                kept += drop_thin_momentum(session, [row])
                if len(kept) >= limit:
                    break
        return _hydrate(session, viewer_id, kept, followed), position


def _head() -> int:
    with get_session() as session:
        return head_cursor(session)


async def _for_you(viewer_id: int, cursor: Optional[dict], limit: int, explain: bool) -> dict:
    if cursor is None:
        ceiling, as_of = await run_in_db(_head), int(time.time())
    else:
        ceiling, as_of = cursor["c"], cursor["t"]

    # The order is fixed by the first page and kept for the rest of the scroll, so
    # a new follow or a changed win rate cannot repeat or skip a card midway.
    digest = hashlib.sha256(f"{viewer_id}:{ceiling}:{as_of}".encode()).hexdigest()[:32]
    key = f"social:foryou:{digest}"
    stored = await redis_cache.get(key) if cursor is not None else None
    if isinstance(stored, dict) and isinstance(stored.get("order"), list):
        order, reasons = stored["order"], stored.get("reasons") or {}
    else:
        order, reasons = await run_in_db(
            _rank, viewer_id, ceiling, datetime.utcfromtimestamp(as_of)
        )
        await redis_cache.set(
            key, {"order": order, "reasons": reasons}, ttl_seconds=SNAPSHOT_TTL_SECONDS
        )

    start = 0
    if cursor is not None:
        after = (-cursor["s"], -cursor["i"])
        ids = [int(pair[1]) for pair in order]
        if cursor["i"] in ids:
            start = ids.index(cursor["i"]) + 1
        else:
            start = sum(1 for pair in order if (-float(pair[0]), -int(pair[1])) <= after)

    items, end = await run_in_db(_load_ranked, viewer_id, order, start, limit)
    if explain:
        for card in items:
            card["rankReasons"] = reasons.get(card["cursor"], {})
    following = None
    if end < len(order) and end > 0:
        last = order[end - 1]
        following = _encode(
            {"k": "for-you", "c": ceiling, "t": as_of, "s": last[0], "i": int(last[1])}
        )
    return {
        "items": items,
        "nextCursor": following,
        "emptyReason": None if items or cursor is not None else "no_activity",
    }


async def read_feed(
    viewer_id: int, kind: FeedKind, cursor: Optional[str], limit: int, explain: bool = False
) -> dict:
    position = _decode(cursor, kind) if cursor else None
    # Read before the page, so a client that opens the stream from here sees every
    # event the page could not have included.
    live = None if position else str(await run_in_db(_head))
    if kind == "for-you":
        page = await _for_you(viewer_id, position, limit, explain)
    else:
        before = position["i"] if position else None
        page = await run_in_db(_by_time, viewer_id, kind, before, limit)
    page["liveCursor"] = live
    return page


def find_visible_root(session: Session, viewer_id: int, event_id: str):
    """One card row by its public id, or None if this viewer may not see it."""
    scope = load_viewer_scope(session, viewer_id)
    row = _roots(session, scope).filter(SocialTradeEvent.event_id == event_id).first()
    if row is None or not scope.allows(row[0]):
        return None
    return (drop_thin_momentum(session, [row]) or [None])[0]


def read_card(viewer_id: int, event_id: str) -> Optional[dict]:
    with get_session() as session:
        row = find_visible_root(session, viewer_id, event_id)
        if row is None:
            return None
        return _hydrate(session, viewer_id, [row], followed_user_ids(session, viewer_id))[0]


def visible_cards(session: Session, viewer_id: int, event_ids: list[str]) -> dict[str, dict]:
    """Cards for the ids this viewer may see right now, keyed by id."""
    if not event_ids:
        return {}
    scope = load_viewer_scope(session, viewer_id)
    rows = _roots(session, scope).filter(SocialTradeEvent.event_id.in_(event_ids)).all()
    rows = drop_thin_momentum(session, [row for row in rows if scope.allows(row[0])])
    followed = followed_user_ids(session, viewer_id)
    return {card["id"]: card for card in _hydrate(session, viewer_id, rows, followed)}


def reported_card(session: Session, viewer_id: int, event_id: str) -> tuple[Optional[dict], bool]:
    """A card for a report's evidence, and whether the viewer could still see it.

    The viewer's own mutes and blocks are ignored: muting first must not prevent a
    report. The payload is built even for a card that was just taken down.
    """
    row = (
        session.query(SocialTradeEvent, TraderProfile, SocialPreference)
        .outerjoin(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .outerjoin(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .filter(SocialTradeEvent.event_id == event_id, SocialTradeEvent.event_type.in_(ROOT_TYPES))
        .first()
    )
    if row is None:
        return None, False
    event, profile, _preference = row
    shown = (
        _roots(session, ViewerScope(viewer_id=viewer_id))
        .filter(SocialTradeEvent.event_id == event_id)
        .first()
    )
    visible = bool(shown and drop_thin_momentum(session, [shown]))
    if visible and profile is not None:
        visible = bool(sharing_trader(session, viewer_id, profile.id, through_own_block=True))
    return card_payloads(session, viewer_id, [row])[0], visible


def card_payloads(session: Session, viewer_id: int, rows: list) -> list[dict]:
    return _hydrate(session, viewer_id, rows, followed_user_ids(session, viewer_id))


MAX_FOLLOWS = 500


class TooManyFollows(Exception):
    pass


def follow_state(session: Session, viewer_id: int, trader_user: int) -> dict:
    copying = trader_user in copied_user_ids(session, viewer_id)
    following = copying or bool(
        session.query(SocialFollow)
        .filter_by(follower_id=viewer_id, trader_user_id=trader_user)
        .first()
    )
    return {"following": following, "copying": copying}


def set_follow(session: Session, viewer_id: int, trader_user: int, follow: bool) -> dict:
    """Follow or unfollow on the feed. Copy settings are never touched."""
    rows = session.query(SocialFollow).filter_by(follower_id=viewer_id)
    mine = rows.filter_by(trader_user_id=trader_user)
    if not follow:
        mine.delete()
    elif mine.first() is None:
        if rows.count() >= MAX_FOLLOWS:
            raise TooManyFollows()
        session.add(SocialFollow(follower_id=viewer_id, trader_user_id=trader_user))
        session.flush()
    return follow_state(session, viewer_id, trader_user)


def followable_user_id(session: Session, viewer_id: int, trader_id: int) -> Optional[int]:
    """A trader this viewer may start following: one who is on the feed for them."""
    found = sharing_trader(session, viewer_id, trader_id)
    return found[0].user_id if found else None


def trader_user_id(session: Session, trader_id: int, require_public: bool = True) -> Optional[int]:
    query = session.query(TraderProfile.user_id).filter(TraderProfile.id == trader_id)
    if require_public:
        query = query.filter(TraderProfile.is_public.is_(True))
    row = query.first()
    return row[0] if row else None
