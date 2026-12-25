"""Follow preferences, delivery settings, the inbox and delivery numbers.

Following a trader means "tell me", never "trade for me". This module can store
``notify``, ``off`` or ``paper``; it reads copy settings to report them and never
writes them.
"""

from __future__ import annotations

import logging
import math
import re
from datetime import datetime
from typing import Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import and_, false, func, or_
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Query, Session

from bot.config.chains import get_chain_by_name
from bot.models.copy_trading import CopyFollow, TraderProfile
from bot.models.social_feed import (
    SocialFollow,
    SocialPreference,
    SocialSignal,
    SocialTradeEvent,
)
from bot.models.social_notifications import (
    SocialFollowPreference,
    SocialNotification,
    SocialNotificationAttempt,
    SocialNotificationSettings,
    SocialTokenFollow,
)
from bot.models.user import User
from bot.services.social_feed.feed import MAX_FOLLOWS, visible_cards
from bot.services.social_feed.serialize import iso, public_name
from bot.services.social_feed.visibility import (
    MUTE_TOKEN,
    MUTE_TRADER,
    TOKEN_MOMENTUM,
    blocked_ids,
    on_feed,
    sharing_trader,
    token_key,
)

logger = logging.getLogger(__name__)

NOTIFY, OFF, PAPER = "notify", "off", "paper"
TRADER_MODES = (NOTIFY, OFF, PAPER)
TOKEN_MODES = (NOTIFY, OFF)

TELEGRAM, PUSH = "telegram", "push"
CHANNELS = (TELEGRAM, PUSH)

DIGEST = "digest"
DROP = "drop"
DEFAULT_HOURLY_CAP = 10
MAX_HOURLY_CAP = 60
MAX_TOKEN_FOLLOWS = 200
UNREAD_LIMIT = 99


class NotFollowing(Exception):
    """There is no feed follow to attach a preference to."""


class TooManyTokenFollows(Exception):
    pass


class InvalidSettings(Exception):
    """The message is safe to show to the person."""


def insert_ignore(session: Session, model, rows: list[dict]) -> int:
    """Insert, leaving rows that already exist under a unique key untouched."""
    if not rows:
        return 0
    dialect = postgresql if session.get_bind().dialect.name == "postgresql" else sqlite
    result = session.execute(dialect.insert(model).values(rows).on_conflict_do_nothing())
    return max(int(result.rowcount or 0), 0)


# -- who hears about an event ------------------------------------------------


def shown_amount(
    event: SocialTradeEvent, preference: Optional[SocialPreference]
) -> Optional[float]:
    return event.amount_usd if preference is not None and preference.show_amounts else None


def trader_follows(session: Session, event: SocialTradeEvent) -> Query:
    """(id, user id) of feed follows of this event's trader that want alerts.

    Only follows older than the event: following someone does not bring alerts
    for what they already did.
    """
    return (
        session.query(SocialFollow.id, SocialFollow.follower_id)
        .outerjoin(SocialFollowPreference, SocialFollowPreference.follow_id == SocialFollow.id)
        .filter(
            SocialFollow.trader_user_id == event.actor_user_id,
            SocialFollow.follower_id != event.actor_user_id,
            SocialFollow.created_at <= event.published_at,
            or_(SocialFollowPreference.mode.is_(None), SocialFollowPreference.mode != OFF),
        )
    )


def token_follows(session: Session, event: SocialTradeEvent, amount: Optional[float]) -> Query:
    """(id, user id) of token follows this event satisfies."""
    query = session.query(SocialTokenFollow.id, SocialTokenFollow.user_id).filter(
        SocialTokenFollow.token_key == token_key(event.chain, event.token),
        SocialTokenFollow.mode == NOTIFY,
        SocialTokenFollow.created_at <= event.published_at,
    )
    if event.event_type == TOKEN_MOMENTUM:
        return query.filter(
            func.coalesce(SocialTokenFollow.min_traders, 0) <= int(event.trader_count or 0)
        )
    if amount is None:
        return query.filter(false())
    return query.filter(
        SocialTokenFollow.user_id != event.actor_user_id, SocialTokenFollow.min_usd <= amount
    )


def follow_reason(
    session: Session, user_id: int, event: SocialTradeEvent, preference: Optional[SocialPreference]
) -> Optional[str]:
    """Why this person should hear about the event now, or None if they no longer do."""
    if (
        event.actor_user_id is not None
        and trader_follows(session, event).filter(SocialFollow.follower_id == user_id).first()
    ):
        return "trader"
    matches = token_follows(session, event, shown_amount(event, preference))
    return "token" if matches.filter(SocialTokenFollow.user_id == user_id).first() else None


# -- per-trader preferences --------------------------------------------------


def _trader_view(
    visible: set[int],
    profile: TraderProfile,
    preference: Optional[SocialPreference],
    follow: Optional[SocialFollow],
    mode: Optional[str],
    copy: Optional[CopyFollow],
) -> dict:
    # A trader who stopped sharing, was suspended or blocked this person looks the
    # same in every case: neutral name, not followed. A block deletes the follow,
    # so showing the follow of someone who only stopped sharing would tell them apart.
    sharing = profile.user_id in visible
    if not sharing:
        follow = None
    return {
        "traderId": str(profile.id),
        "name": public_name(profile, preference if sharing else None),
        "following": follow is not None,
        "mode": (mode or NOTIFY) if follow is not None else None,
        "isDefault": follow is not None and mode is None,
        # Reported so a screen can link to copy trading. It cannot be set here.
        "copy": {"mode": copy.copy_mode} if copy is not None else None,
    }


def _visible_traders(session: Session, viewer_id: int, user_ids: set[int]) -> set[int]:
    return on_feed(session, user_ids - blocked_ids(session, viewer_id))


def _trader_rows(session: Session, user_id: int) -> Query:
    return (
        session.query(
            TraderProfile, SocialPreference, SocialFollow, SocialFollowPreference.mode, CopyFollow
        )
        .outerjoin(SocialPreference, SocialPreference.user_id == TraderProfile.user_id)
        .outerjoin(
            SocialFollow,
            and_(
                SocialFollow.trader_user_id == TraderProfile.user_id,
                SocialFollow.follower_id == user_id,
            ),
        )
        .outerjoin(SocialFollowPreference, SocialFollowPreference.follow_id == SocialFollow.id)
        .outerjoin(
            CopyFollow,
            and_(
                CopyFollow.trader_id == TraderProfile.user_id,
                CopyFollow.follower_id == user_id,
                CopyFollow.is_active.is_(True),
            ),
        )
    )


def list_trader_preferences(session: Session, user_id: int) -> list[dict]:
    rows = (
        _trader_rows(session, user_id)
        .filter(SocialFollow.id.isnot(None))
        .order_by(SocialFollow.id.desc())
        .limit(MAX_FOLLOWS)
        .all()
    )
    visible = _visible_traders(session, user_id, {row[0].user_id for row in rows})
    return [_trader_view(visible, *row) for row in rows if row[0].user_id in visible]


def trader_preference(session: Session, user_id: int, trader_id: int) -> Optional[dict]:
    row = _trader_rows(session, user_id).filter(TraderProfile.id == trader_id).first()
    if row is None:
        return None
    profile, _preference, _follow, _mode, copy = row
    visible = _visible_traders(session, user_id, {profile.user_id})
    if not visible and copy is None:
        return None
    return _trader_view(visible, *row)


def set_trader_preference(
    session: Session, user_id: int, trader_id: int, mode: Optional[str]
) -> dict:
    """Set the mode for a followed trader. ``None`` goes back to the default."""
    follow = (
        session.query(SocialFollow)
        .join(TraderProfile, TraderProfile.user_id == SocialFollow.trader_user_id)
        .filter(TraderProfile.id == trader_id, SocialFollow.follower_id == user_id)
        .first()
    )
    if follow is None or not _visible_traders(session, user_id, {follow.trader_user_id}):
        raise NotFollowing()
    key = {"follower_id": user_id, "trader_user_id": follow.trader_user_id}
    mine = session.query(SocialFollowPreference).filter_by(**key)
    if mode is None:
        mine.delete()
    else:
        now = datetime.utcnow()
        values = {"follow_id": follow.id, "mode": mode, "updated_at": now}
        insert_ignore(session, SocialFollowPreference, [{**key, **values}])
        mine.update(values)
    session.flush()
    view = trader_preference(session, user_id, trader_id)
    assert view is not None
    return view


# -- per-token preferences ---------------------------------------------------


def _token_view(row: SocialTokenFollow) -> dict:
    return {
        "id": str(row.id),
        "chain": row.chain,
        "token": row.token,
        "mode": row.mode,
        "minTraders": row.min_traders,
        "minUsd": row.min_usd,
    }


def list_token_preferences(
    session: Session, user_id: int, chain: Optional[str] = None, token: Optional[str] = None
) -> list[dict]:
    query = session.query(SocialTokenFollow).filter(SocialTokenFollow.user_id == user_id)
    if chain and token:
        query = query.filter(SocialTokenFollow.token_key == token_key(chain, token))
    return [_token_view(row) for row in query.order_by(SocialTokenFollow.id.desc())]


def set_token_preference(
    session: Session,
    user_id: int,
    *,
    chain: str,
    token: str,
    mode: str,
    min_traders: Optional[int],
    min_usd: Optional[float],
) -> dict:
    chain, token = chain.strip().lower(), token.strip()
    key = token_key(chain, token)
    mine = session.query(SocialTokenFollow).filter_by(user_id=user_id, token_key=key)
    if mine.first() is None:
        count = session.query(SocialTokenFollow).filter_by(user_id=user_id).count()
        if count >= MAX_TOKEN_FOLLOWS:
            raise TooManyTokenFollows()
    now = datetime.utcnow()
    values = {"mode": mode, "min_traders": min_traders, "min_usd": min_usd, "updated_at": now}
    insert_ignore(
        session,
        SocialTokenFollow,
        [
            {
                "user_id": user_id,
                "chain": chain,
                "token": token,
                "token_key": key,
                "created_at": now,
                **values,
            }
        ],
    )
    mine.update(values)
    return _token_view(mine.one())


def remove_token_preference(session: Session, user_id: int, follow_id: int) -> None:
    session.query(SocialTokenFollow).filter_by(id=follow_id, user_id=user_id).delete()


# -- delivery settings -------------------------------------------------------

_CLOCK = re.compile(r"([01]\d|2[0-3]):([0-5]\d)")


def parse_clock(raw: str) -> int:
    match = _CLOCK.fullmatch(raw or "")
    if not match:
        raise InvalidSettings("Use 24-hour times like 22:00")
    return int(match.group(1)) * 60 + int(match.group(2))


def _clock(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def chosen_channels(row: Optional[SocialNotificationSettings]) -> list[str]:
    return [name for name in (row.channels if row else "").split(",") if name in CHANNELS]


def in_quiet_hours(row: SocialNotificationSettings, now: datetime) -> bool:
    """Whether ``now`` (naive UTC) is inside the person's quiet hours.

    Compared as local clock time, so 22:00 to 07:00 stays 22:00 to 07:00 when the
    clocks change, and a range may cross midnight.
    """
    if row.quiet_start is None or row.quiet_end is None:
        return False
    try:
        local = now.replace(tzinfo=ZoneInfo("UTC")).astimezone(ZoneInfo(row.time_zone))
    except (ZoneInfoNotFoundError, ValueError, OSError):
        # The zone was valid when it was saved. Staying quiet is the safer guess.
        logger.warning("[social_feed] time zone data missing for %s", row.time_zone)
        return True
    minute = local.hour * 60 + local.minute
    if row.quiet_start < row.quiet_end:
        return row.quiet_start <= minute < row.quiet_end
    return minute >= row.quiet_start or minute < row.quiet_end


def settings_view(session: Session, user_id: int) -> dict:
    row = session.get(SocialNotificationSettings, user_id)
    user = session.get(User, user_id)
    quiet = None
    if row and row.quiet_start is not None and row.quiet_end is not None:
        quiet = {
            "start": _clock(row.quiet_start),
            "end": _clock(row.quiet_end),
            "timeZone": row.time_zone,
        }
    return {
        "inApp": True,
        "channels": chosen_channels(row),
        "available": {
            TELEGRAM: bool(user and user.telegram_id),
            PUSH: bool(user and user.push_token),
        },
        # The account-wide switch in Settings. While it is off nothing is sent
        # outside the app, whatever is chosen here.
        "accountNotifications": bool(user and user.notifications_enabled is not False),
        "quietHours": quiet,
        "hourlyCap": row.hourly_cap if row else DEFAULT_HOURLY_CAP,
        "overCap": row.over_cap if row else DIGEST,
    }


def lock_settings(session: Session, user_id: int) -> SocialNotificationSettings:
    """The person's settings row, created if missing and locked until commit."""
    insert_ignore(
        session,
        SocialNotificationSettings,
        [
            {
                "user_id": user_id,
                "channels": "",
                "time_zone": "UTC",
                "hourly_cap": DEFAULT_HOURLY_CAP,
                "over_cap": DIGEST,
                "updated_at": datetime.utcnow(),
            }
        ],
    )
    return (
        session.query(SocialNotificationSettings)
        .filter_by(user_id=user_id)
        .populate_existing()
        .with_for_update()
        .one()
    )


def update_settings(session: Session, user_id: int, changes: dict) -> dict:
    """Apply only the keys present in ``changes``. ``quietHours: None`` clears them."""
    row = lock_settings(session, user_id)
    if changes.get("channels") is not None:
        channels = changes["channels"]
        if len(set(channels)) != len(channels) or set(channels) - set(CHANNELS):
            raise InvalidSettings("Channels can be telegram and push, each once")
        row.channels = ",".join(channels)
    if "quietHours" in changes:
        quiet = changes["quietHours"]
        if quiet is None:
            row.quiet_start = row.quiet_end = None
        else:
            start, end = parse_clock(quiet["start"]), parse_clock(quiet["end"])
            if start == end:
                raise InvalidSettings("Quiet hours need different start and end times")
            try:
                zone = ZoneInfo(quiet["timeZone"]).key
            except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
                raise InvalidSettings("Use a time zone name like America/New_York") from exc
            row.quiet_start, row.quiet_end, row.time_zone = start, end, zone
    if changes.get("hourlyCap") is not None:
        row.hourly_cap = changes["hourlyCap"]
    if changes.get("overCap") is not None:
        row.over_cap = changes["overCap"]
    session.flush()
    return settings_view(session, user_id)


# -- wording shared by the inbox and the messages ----------------------------


def token_label(token: Optional[str]) -> str:
    """A token name that is safe to put in a sentence. Long ones are addresses."""
    clean = " ".join((token or "").split())
    if len(clean) > 20:
        return f"{clean[:6]}...{clean[-4:]}"
    return clean or "a token"


def chain_label(chain: Optional[str]) -> str:
    config = get_chain_by_name(chain or "")
    return config.display_name if config else (chain or "").replace("_", " ").title()


def why_text(reason: str, card: dict) -> str:
    if reason == "trader" and card["actor"]:
        return f"You follow {card['actor']['name']}"
    market = card["trade"] or card["momentum"]
    return f"You follow {token_label(market['token'])} on {chain_label(market['chain'])}"


# -- inbox -------------------------------------------------------------------

# Details are gone for a withdrawn, retracted, muted or blocked trade alike. One
# wording for all of them, so the inbox does not say which one happened.
UNAVAILABLE_WHY = {"trader": "You follow this trader", "token": "You follow this token"}


def _inbox(session: Session, user_id: int) -> Query:
    return session.query(SocialNotification).filter(
        SocialNotification.user_id == user_id, SocialNotification.kind != DIGEST
    )


def read_inbox(session: Session, user_id: int, before: Optional[int], limit: int) -> dict:
    query = _inbox(session, user_id)
    if before is not None:
        query = query.filter(SocialNotification.id < before)
    rows = query.order_by(SocialNotification.id.desc()).limit(limit + 1).all()
    more, rows = len(rows) > limit, rows[:limit]
    cards = visible_cards(session, user_id, [row.root_id for row in rows])
    items = []
    for row in rows:
        card = cards.get(row.root_id)
        items.append(
            {
                "id": row.notification_id,
                "cursor": str(row.id),
                "kind": row.kind,
                "createdAt": iso(row.created_at),
                "readAt": iso(row.read_at),
                "available": card is not None,
                "unavailableReason": None if card else "This trade is no longer shared",
                "why": {
                    "code": row.reason,
                    "text": why_text(row.reason, card) if card else UNAVAILABLE_WHY[row.reason],
                },
                "eventId": row.root_id if card else None,
                "card": card,
            }
        )
    return {
        "items": items,
        "nextCursor": str(rows[-1].id) if more and rows else None,
        "unread": unread_count(session, user_id),
    }


def unread_count(session: Session, user_id: int) -> int:
    """Unread alerts the person could still open, counted up to ``UNREAD_LIMIT``."""
    roots = [
        root
        for (root,) in _inbox(session, user_id)
        .filter(SocialNotification.read_at.is_(None))
        .order_by(SocialNotification.id.desc())
        .limit(UNREAD_LIMIT)
        .with_entities(SocialNotification.root_id)
    ]
    return len(visible_cards(session, user_id, roots))


def mark_read(session: Session, user_id: int, notification_id: str) -> bool:
    row = _inbox(session, user_id).filter_by(notification_id=notification_id).first()
    if row is None:
        return False
    if row.read_at is None:
        row.read_at = datetime.utcnow()
        session.flush()
    return True


def mark_all_read(session: Session, user_id: int, up_to: Optional[int]) -> None:
    """Mark read up to an inbox cursor, so an alert that arrives meanwhile stays unread."""
    query = _inbox(session, user_id).filter(SocialNotification.read_at.is_(None))
    if up_to is not None:
        query = query.filter(SocialNotification.id <= up_to)
    query.update({SocialNotification.read_at: datetime.utcnow()}, synchronize_session=False)


# -- buttons under a Telegram alert ------------------------------------------


def telegram_action(
    session: Session, telegram_id: int, notification_id: str, action: str
) -> Optional[str]:
    """Carry out a button press. ``None`` means the alert is not this person's."""
    note = (
        session.query(SocialNotification)
        .join(User, User.id == SocialNotification.user_id)
        .filter(
            User.telegram_id == telegram_id, SocialNotification.notification_id == notification_id
        )
        .first()
    )
    if note is None:
        return None
    if action == "off":
        lock_settings(session, note.user_id).channels = ""
        return "Trade alerts are off. They still appear in your Suwappu inbox."

    event = session.query(SocialTradeEvent).filter_by(event_id=note.root_id).first()
    if event is None or action != "mute":
        return "This alert can't be muted."
    if event.actor_user_id is not None:
        profile = session.query(TraderProfile).filter_by(user_id=event.actor_user_id).first()
        seen = sharing_trader(session, note.user_id, profile.id) if profile else None
        kind, target = MUTE_TRADER, str(event.actor_user_id)
        label = public_name(*seen) if seen else f"Trader {profile.id}" if profile else "Trader"
        said = "Trader muted. You won't see their trades."
    else:
        kind, target = MUTE_TOKEN, token_key(event.chain, event.token)
        label = f"{event.token} on {event.chain}"[:80]
        said = "Token muted. You won't see trades in it."
    insert_ignore(
        session,
        SocialSignal,
        [
            {
                "viewer_id": note.user_id,
                "kind": kind,
                "target": target,
                "label": label,
                "created_at": datetime.utcnow(),
            }
        ],
    )
    return said


# -- delivery numbers --------------------------------------------------------


def _percentile(query: Query, column, count: int, fraction: float) -> Optional[int]:
    if not count:
        return None
    position = max(math.ceil(count * fraction) - 1, 0)
    return int(query.order_by(column.asc()).offset(position).limit(1).scalar())


def delivery_stats(session: Session, since: datetime) -> dict:
    """What happened to alerts created since ``since`` (naive UTC). Counts only.

    ``latencyMs`` runs from the event being published to the channel accepting
    the message. ``suppressed`` counts alerts kept in the app, by reason.
    """
    recent = session.query(SocialNotification).filter(SocialNotification.created_at >= since)
    by_state = dict(
        recent.with_entities(SocialNotification.state, func.count())
        .group_by(SocialNotification.state)
        .all()
    )
    suppressed = dict(
        recent.filter(SocialNotification.suppressed_reason.isnot(None))
        .with_entities(SocialNotification.suppressed_reason, func.count())
        .group_by(SocialNotification.suppressed_reason)
        .all()
    )
    channels = {name: {"sent": 0, "failed": 0, "unknown": 0, "sending": 0} for name in CHANNELS}
    errors: dict[str, dict[str, int]] = {name: {} for name in CHANNELS}
    attempts = (
        session.query(
            SocialNotificationAttempt.channel,
            SocialNotificationAttempt.state,
            SocialNotificationAttempt.error_code,
            func.count(),
        )
        .filter(SocialNotificationAttempt.started_at >= since)
        .group_by(
            SocialNotificationAttempt.channel,
            SocialNotificationAttempt.state,
            SocialNotificationAttempt.error_code,
        )
    )
    for channel, state, error, count in attempts:
        channels[channel][state] += count
        if error:
            errors[channel][error] = errors[channel].get(error, 0) + count

    latency = {}
    for name in CHANNELS:
        column = SocialNotification.latency_ms
        values = recent.filter(
            SocialNotification.channel == name, column.isnot(None)
        ).with_entities(column)
        count = values.count()
        latency[name] = {
            "count": count,
            "p50": _percentile(values, column, count, 0.50),
            "p95": _percentile(values, column, count, 0.95),
            "max": _percentile(values, column, count, 1.0),
        }
    return {
        "since": iso(since),
        "created": sum(by_state.values()),
        "byState": by_state,
        "channels": channels,
        "errors": errors,
        "suppressed": suppressed,
        "latencyMs": latency,
    }
