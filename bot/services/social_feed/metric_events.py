"""Accepting usage events from the client, and the key that stands in for a user.

Everything a client sends is checked against the closed lists below. An item with
an unknown name, value or extra field is dropped whole, so a client mistake can
never store something this table was not designed to hold.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import exists
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.models.copy_trading import CopyFollow
from bot.models.social_feed import SocialTradeEvent
from bot.models.social_metrics import SocialMetricEvent
from bot.services.social_feed.visibility import ROOT_TYPES, visible_events

KEY_PERIOD_DAYS = 30
RETENTION_DAYS = 90
MIN_SECRET_LENGTH = 32
MAX_BATCH = 50
MAX_POSITION = 999

FEED_VIEW = "feed_view"
IMPRESSION = "impression"
OPEN = "open"
ACTION = "action"
QUOTE_REQUESTED = "quote_requested"
QUOTE_OK = "quote_ok"
QUOTE_FAILED = "quote_failed"
TRADE_FAILED = "trade_failed"
TRADE_CANCELLED = "trade_cancelled"
NOTIFICATION_OPEN = "notification_open"

# What only the client can see. Follows, mutes, reports, sharing, paper trades and
# live trades are left out on purpose: they have tables of their own, and a client
# must not be able to claim one.
DAY, HOUR = "day", "hour"
CLIENT_EVENTS = {
    FEED_VIEW: DAY,
    IMPRESSION: DAY,
    OPEN: DAY,
    ACTION: DAY,
    NOTIFICATION_OPEN: DAY,
    # A second try at a quote later in the day is worth counting.
    QUOTE_REQUESTED: HOUR,
    QUOTE_OK: HOUR,
    QUOTE_FAILED: HOUR,
    TRADE_FAILED: HOUR,
    TRADE_CANCELLED: HOUR,
}
FEEDS = frozenset(
    {"for-you", "following", "latest", "token-room", "profile", "notification", "link"}
)
REASONS = frozenset(
    {"no_route", "timeout", "provider_error", "price_moved", "impact_too_high", "blocked", "other"}
)
REASON_EVENTS = frozenset({QUOTE_FAILED, TRADE_FAILED})
IMPACT_BANDS = ("under_1", "1_to_3", "3_to_5", "over_5")  # percent, as quoted

_FIELDS = frozenset({"name", "feed", "eventId", "position", "reason", "impact"})
_UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_EPOCH = datetime(1970, 1, 1)


def metrics_ready() -> bool:
    """Without its own secret the key would be guessable, so nothing is recorded."""
    return bool(
        settings.SOCIAL_FEED_ENABLED
        and settings.SOCIAL_METRICS_ENABLED
        and len(settings.SOCIAL_METRICS_SECRET) >= MIN_SECRET_LENGTH
    )


def key_period(at: datetime) -> int:
    return (at - _EPOCH).days // KEY_PERIOD_DAYS


def viewer_key(user_id: int, period: int) -> str:
    """The stand-in for a user in one 30-day period.

    User ids are small numbers, so a plain hash could be reversed by trying them
    all. With the secret mixed in, that needs the secret as well as the table.
    """
    message = f"social-metrics:v1:{period}:{int(user_id)}".encode()
    secret = settings.SOCIAL_METRICS_SECRET.encode()
    return hmac.new(secret, message, hashlib.sha256).hexdigest()[:32]


def keys_for_users(user_ids: Iterable[int], since: datetime, until: datetime) -> dict[str, int]:
    """Key to user id, in memory only, for every period the window touches."""
    periods = range(key_period(since), key_period(until) + 1)
    return {viewer_key(uid, period): uid for uid in set(user_ids) for period in periods}


def clean_item(raw: object) -> Optional[dict]:
    """The item if every part of it is on a list, otherwise None."""
    if not isinstance(raw, dict) or not _FIELDS.issuperset(raw):
        return None
    name, feed = raw.get("name"), raw.get("feed")
    if not isinstance(name, str) or name not in CLIENT_EVENTS:
        return None
    if not isinstance(feed, str) or feed not in FEEDS:
        return None
    root_id = raw.get("eventId")
    if name == FEED_VIEW:
        if root_id is not None:
            return None
    elif not isinstance(root_id, str) or not _UUID.fullmatch(root_id):
        return None
    position = raw.get("position")
    if position is not None and (type(position) is not int or not 0 <= position <= MAX_POSITION):
        return None
    reason = raw.get("reason")
    if reason is not None and (
        name not in REASON_EVENTS or not isinstance(reason, str) or reason not in REASONS
    ):
        return None
    impact = raw.get("impact")
    if impact is not None and (
        name != QUOTE_OK or not isinstance(impact, str) or impact not in IMPACT_BANDS
    ):
        return None
    return {
        "name": name,
        "feed": feed,
        "root_id": root_id,
        "position": position,
        "reason": reason,
        "impact": impact,
    }


def _copy_mode(session: Session, user_id: int) -> str:
    modes = {
        row[0]
        for row in session.query(CopyFollow.copy_mode).filter(
            CopyFollow.follower_id == user_id, CopyFollow.is_active.is_(True)
        )
    }
    return next((mode for mode in ("auto", "paper", "notify") if mode in modes), "none")


def _is_returning(session: Session, user_id: int, now: datetime) -> bool:
    """Used the feed on an earlier day, as far back as rows are kept.

    Decided while the user is known, because the key changes every 30 days and the
    table alone cannot tell a new viewer from an old one with a new key.
    """
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    keys = keys_for_users([user_id], now - timedelta(days=RETENTION_DAYS), now)
    return bool(
        session.query(
            exists().where(
                SocialMetricEvent.viewer_key.in_(list(keys)), SocialMetricEvent.hour < today
            )
        ).scalar()
    )


def record(session: Session, user_id: int, items: list[dict], now: datetime) -> int:
    """Store cleaned items. Returns how many rows were new."""
    from bot.services.social_feed import experiments

    roots = {item["root_id"] for item in items if item["root_id"]}
    chains = {}
    if roots:
        chains = {
            event.root_id: event.chain
            for event, _profile, _preference in visible_events(session).filter(
                SocialTradeEvent.event_id.in_(roots), SocialTradeEvent.event_type.in_(ROOT_TYPES)
            )
        }
    items = [item for item in items if item["root_id"] is None or item["root_id"] in chains]
    if not items:
        return 0

    hour = now.replace(minute=0, second=0, microsecond=0)
    key = viewer_key(user_id, key_period(now))
    shared = {
        "hour": hour,
        "viewer_key": key,
        "viewer_cohort": "returning" if _is_returning(session, user_id, now) else "new",
        "copy_mode": _copy_mode(session, user_id),
        "variant": experiments.variant_label(session, user_id, now),
    }
    one_in = max(1, settings.SOCIAL_METRICS_IMPRESSION_ONE_IN)
    rows = {}
    for item in items:
        bucket = f"{now:%Y%m%d}" if CLIENT_EVENTS[item["name"]] == DAY else f"{now:%Y%m%d%H}"
        # A feed view has no card, so the feed takes its place.
        subject = item["root_id"] or item["feed"]
        digest = hashlib.sha256(f"{key}:{item['name']}:{subject}:{bucket}".encode()).hexdigest()
        weight = 1
        if item["name"] == IMPRESSION and one_in > 1:
            # Decided by the hash, so a retry gets the same answer.
            if int(digest[32:48], 16) % one_in:
                continue
            weight = one_in
        chain = chains.get(item["root_id"])
        rows.setdefault(
            digest[:32],
            {"dedupe_key": digest[:32], "weight": weight, "chain": chain, **item, **shared},
        )
    if not rows:
        return 0
    dialect = sqlite if session.get_bind().dialect.name == "sqlite" else postgresql
    statement = dialect.insert(SocialMetricEvent).values(list(rows.values()))
    return session.execute(statement.on_conflict_do_nothing()).rowcount


def delete_expired(session: Session, now: datetime, limit: int) -> int:
    """Remove up to ``limit`` rows past their retention."""
    cutoff = now - timedelta(days=RETENTION_DAYS)
    old = (
        session.query(SocialMetricEvent.dedupe_key)
        .filter(SocialMetricEvent.hour < cutoff)
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    keys = [row[0] for row in old]
    if keys:
        session.query(SocialMetricEvent).filter(SocialMetricEvent.dedupe_key.in_(keys)).delete(
            synchronize_session=False
        )
    return len(keys)
