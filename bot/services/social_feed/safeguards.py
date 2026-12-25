"""Automatic safeguards. They can lower a card in For You and nothing else.

Nothing here hides a card, suspends anyone or says that somebody did something
wrong. Only an operator can do that (moderation.py). The notices describe what is
visible in the public stream, in neutral words.
"""

from __future__ import annotations

import threading
import time
from collections import Counter, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Iterable, Optional

from sqlalchemy import and_, case, exists, func
from sqlalchemy.orm import Session, aliased

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent
from bot.models.social_safety import SocialReport, SocialReportState
from bot.models.user import User
from bot.services.social_feed.visibility import (
    MOMENTUM_WINDOW,
    SWAP_RETRACTED,
    TRADE_TYPES,
    consent_filter,
    hidden_card,
    public_buyers,
)

NEW_ACCOUNT_AGE = timedelta(days=14)
# A crowd is unusual when at least this many of the buyers, and at least half of
# them, had a new account at the time of the trade.
CROWD_MIN_BUYERS = 3
CROWD_MIN_NEW = 2
CROWD_NEW_SHARE = 0.5

ROUND_TRIP_WINDOW = timedelta(hours=24)
ROUND_TRIPS = 3

CROWD_PENALTY = 0.25
ROUND_TRIP_PENALTY = 0.20
# Reports count per person, only from accounts that were not new, and only from
# the second person on. The cap keeps a crowd of reporters from burying anyone.
REPORT_MIN_PEOPLE = 2
REPORT_PENALTY_EACH = 0.05
REPORT_PENALTY_MAX = 0.25
MAX_PENALTY = 0.50

LOOKBACK = timedelta(hours=73)  # the For You window plus one crowd window
CACHE_SECONDS = 20

UNUSUAL_ACTIVITY = "unusual_activity"
REPEATED_TRADES = "repeated_trades"
NOTICE_TEXT = {
    UNUSUAL_ACTIVITY: "Many of the recent buyers of this token have new accounts",
    REPEATED_TRADES: "This trader bought and sold this token several times in a day",
}

Token = tuple[Optional[str], Optional[str]]


def _people(joined_after: datetime):
    """SQL counts of distinct buyers, and of those who joined after a date."""
    buyer = SocialTradeEvent.actor_user_id
    return (
        func.count(func.distinct(buyer)),
        func.count(func.distinct(case((User.created_at > joined_after, buyer)))),
    )


def is_unusual_crowd(buyers: int, new: int) -> bool:
    return buyers >= CROWD_MIN_BUYERS and new >= CROWD_MIN_NEW and new >= buyers * CROWD_NEW_SHARE


def unusual_now(session: Session, now: datetime) -> set[Token]:
    """Tokens whose buyers in the current momentum window are an unusual crowd."""
    buyers, new = _people(now - NEW_ACCOUNT_AGE)
    rows = (
        public_buyers(session)
        .join(User, User.id == SocialTradeEvent.actor_user_id)
        .filter(SocialTradeEvent.occurred_at >= now - MOMENTUM_WINDOW)
        .with_entities(SocialTradeEvent.chain, SocialTradeEvent.token, buyers, new)
        .group_by(SocialTradeEvent.chain, SocialTradeEvent.token)
        .having(buyers >= CROWD_MIN_BUYERS)
    )
    return {(chain, token) for chain, token, total, fresh in rows if is_unusual_crowd(total, fresh)}


@dataclass
class Activity:
    """Patterns in the public stream, shared by every reader in this process."""

    crowds: dict[Token, list[tuple[datetime, datetime]]] = field(default_factory=dict)
    round_trips: set[tuple[Optional[int], Optional[str], Optional[str]]] = field(
        default_factory=set
    )
    since: datetime = datetime.min

    def codes(self, event: SocialTradeEvent) -> list[str]:
        out = []
        spans = self.crowds.get((event.chain, event.token), ())
        # A sale is not part of a crowd of buyers.
        if event.side == "buy" and any(a <= event.occurred_at <= b for a, b in spans):
            out.append(UNUSUAL_ACTIVITY)
        if (
            event.actor_user_id is not None
            and event.occurred_at >= self.since
            and (event.actor_user_id, event.chain, event.token) in self.round_trips
        ):
            out.append(REPEATED_TRADES)
        return out


def _crowd_spans(buys: list[tuple[datetime, int, bool]]) -> list[tuple[datetime, datetime]]:
    """Stretches of time in which a one-hour window held an unusual crowd."""
    window: deque = deque()
    people: Counter = Counter()
    new: Counter = Counter()
    spans: list[tuple[datetime, datetime]] = []
    for when, actor, is_new in buys:
        window.append((when, actor, is_new))
        people[actor] += 1
        new[actor] += int(is_new)
        while when - window[0][0] > MOMENTUM_WINDOW:
            _, old, was_new = window.popleft()
            people[old] -= 1
            new[old] -= int(was_new)
            if not people[old]:
                del people[old], new[old]
        if is_unusual_crowd(len(people), sum(1 for count in new.values() if count > 0)):
            start = window[0][0]
            if spans and start <= spans[-1][1]:
                spans[-1] = (min(spans[-1][0], start), when)
            else:
                spans.append((start, when))
    return spans


def _scan(session: Session, now: datetime) -> Activity:
    # Generous here, exact per trade below.
    buyers, new = _people(now - LOOKBACK - NEW_ACCOUNT_AGE)
    recent = (
        public_buyers(session)
        .join(User, User.id == SocialTradeEvent.actor_user_id)
        .filter(SocialTradeEvent.occurred_at >= now - LOOKBACK)
    )
    # Most tokens cannot qualify whatever the timing, so only the rest are read.
    candidates = (
        recent.with_entities(SocialTradeEvent.chain, SocialTradeEvent.token)
        .group_by(SocialTradeEvent.chain, SocialTradeEvent.token)
        .having(and_(buyers >= CROWD_MIN_BUYERS, new >= CROWD_MIN_NEW))
        .all()
    )
    crowds: dict[Token, list[tuple[datetime, datetime]]] = {}
    for chain, token in candidates:
        buys = (
            recent.filter(SocialTradeEvent.chain == chain, SocialTradeEvent.token == token)
            .with_entities(
                SocialTradeEvent.occurred_at, SocialTradeEvent.actor_user_id, User.created_at
            )
            .order_by(SocialTradeEvent.occurred_at.asc())
            .all()
        )
        spans = _crowd_spans(
            [
                (when, actor, joined is not None and joined > when - NEW_ACCOUNT_AGE)
                for when, actor, joined in buys
            ]
        )
        if spans:
            crowds[(chain, token)] = spans

    since = now - ROUND_TRIP_WINDOW
    bought = func.sum(case((SocialTradeEvent.side == "buy", 1), else_=0))
    sold = func.sum(case((SocialTradeEvent.side == "sell", 1), else_=0))
    retraction = aliased(SocialTradeEvent)
    trips = (
        session.query(
            SocialTradeEvent.actor_user_id, SocialTradeEvent.chain, SocialTradeEvent.token
        )
        .join(TraderProfile, TraderProfile.user_id == SocialTradeEvent.actor_user_id)
        .join(SocialPreference, SocialPreference.user_id == SocialTradeEvent.actor_user_id)
        .filter(
            SocialTradeEvent.event_type.in_(TRADE_TYPES),
            SocialTradeEvent.occurred_at >= since,
            # A remark must not describe trades the person has withdrawn.
            consent_filter(),
            ~hidden_card(),
            ~exists().where(
                and_(
                    retraction.root_id == SocialTradeEvent.root_id,
                    retraction.event_type == SWAP_RETRACTED,
                )
            ),
        )
        .group_by(SocialTradeEvent.actor_user_id, SocialTradeEvent.chain, SocialTradeEvent.token)
        .having(and_(bought >= ROUND_TRIPS, sold >= ROUND_TRIPS))
    )
    return Activity(crowds=crowds, round_trips={tuple(row) for row in trips}, since=since)


_lock = threading.Lock()
_cached: Optional[tuple[float, Activity]] = None


def current_activity(session: Session) -> Activity:
    global _cached
    seen = _cached
    if seen is not None and time.monotonic() - seen[0] < CACHE_SECONDS:
        return seen[1]
    # One reader scans; the others keep the last result until it is done.
    if not _lock.acquire(blocking=seen is None):
        return seen[1]
    try:
        if _cached is not None and time.monotonic() - _cached[0] < CACHE_SECONDS:
            return _cached[1]
        activity = _scan(session, datetime.utcnow())
        _cached = (time.monotonic(), activity)
        return activity
    finally:
        _lock.release()


def forget() -> None:
    global _cached
    _cached = None


def notices(session: Session, event: SocialTradeEvent) -> list[dict]:
    return [
        {"code": code, "text": NOTICE_TEXT[code]} for code in current_activity(session).codes(event)
    ]


def _report_penalty(people: int) -> float:
    if people < REPORT_MIN_PEOPLE:
        return 0.0
    return min(REPORT_PENALTY_MAX, REPORT_PENALTY_EACH * people)


class Penalties:
    """The safety part of a card's rank, for a batch of cards."""

    def __init__(self, session: Session, events: Iterable[SocialTradeEvent]):
        events = list(events)
        self._activity = current_activity(session)
        self._by_user = self._open_reports(
            session,
            SocialReport.target_user_id,
            "trader",
            {event.actor_user_id for event in events if event.actor_user_id is not None},
        )
        self._by_root = self._open_reports(
            session, SocialReport.target_root_id, "event", {event.root_id for event in events}
        )

    @staticmethod
    def _open_reports(session: Session, column, target_type: str, keys: set) -> dict:
        if not keys:
            return {}
        rows = (
            session.query(column, func.count(func.distinct(SocialReport.reporter_id)))
            .join(SocialReportState, SocialReportState.report_id == SocialReport.report_id)
            .filter(
                column.in_(keys),
                SocialReport.target_type == target_type,
                SocialReport.affects_reach.is_(True),
                SocialReportState.open_key.isnot(None),
            )
            .group_by(column)
        )
        return {key: _report_penalty(int(people)) for key, people in rows}

    def of(self, event: SocialTradeEvent) -> float:
        codes = self._activity.codes(event)
        total = max(
            self._by_user.get(event.actor_user_id, 0.0), self._by_root.get(event.root_id, 0.0)
        )
        total += CROWD_PENALTY if UNUSUAL_ACTIVITY in codes else 0.0
        total += ROUND_TRIP_PENALTY if REPEATED_TRADES in codes else 0.0
        return min(MAX_PENALTY, total)
