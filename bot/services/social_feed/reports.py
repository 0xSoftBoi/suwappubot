"""Reporting a card or a trader.

The evidence is copied into the report when it is made, so hiding, correcting or
withdrawing the card later changes nothing in it. The reported person is never
told that a report exists, and the reporter only ever learns its status.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from bot.models.social_feed import SocialTradeEvent
from bot.models.social_safety import SocialReport, SocialReportState
from bot.models.user import User
from bot.services.social_feed import feed
from bot.services.social_feed.safeguards import NEW_ACCOUNT_AGE
from bot.services.social_feed.serialize import actor_card, iso
from bot.services.social_feed.visibility import (
    ROOT_TYPES,
    TRADE_TYPES,
    sharing_trader,
    visible_events,
)

LOW, MEDIUM, HIGH, CRITICAL = 1, 2, 3, 4
SEVERITY_NAMES = {LOW: "low", MEDIUM: "medium", HIGH: "high", CRITICAL: "critical"}

# What a person can choose, and how soon somebody should look.
REASONS = {
    "threat_or_illegal": CRITICAL,
    "impersonation": HIGH,
    "scam": HIGH,
    "market_manipulation": HIGH,
    "abusive_content": HIGH,
    "undisclosed_promotion": MEDIUM,
    "spam": LOW,
    "other": LOW,
}

OPEN, IN_REVIEW, ESCALATED, RESOLVED = "open", "in_review", "escalated", "resolved"
# Escalation is between operators, so the reporter sees "in review" for it.
_SHOWN_STATUS = {ESCALATED: IN_REVIEW, RESOLVED: "closed"}

MAX_PER_HOUR = 10
MAX_PER_DAY = 30
EVIDENCE_CARDS = 10
TAKEN_DOWN_WINDOW = timedelta(days=7)
# After this many reports found to be wrong in 30 days, further ones still reach
# the queue but no longer lower anyone's rank.
MAX_UNFOUNDED = 3
UNFOUNDED_WINDOW = timedelta(days=30)

_REPORTER_LOCK = 0x50C2


class TargetNotFound(Exception):
    pass


class CannotReportSelf(Exception):
    pass


class TooManyReports(Exception):
    pass


def _freeze(evidence: dict) -> tuple[str, str]:
    raw = json.dumps(evidence, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return raw, hashlib.sha256(raw.encode()).hexdigest()


def _event_target(session: Session, reporter_id: int, event_id: str, now: datetime):
    event = (
        session.query(SocialTradeEvent)
        .filter(SocialTradeEvent.event_id == event_id, SocialTradeEvent.event_type.in_(ROOT_TYPES))
        .first()
    )
    if event is None:
        raise TargetNotFound()
    if event.actor_user_id == reporter_id:
        raise CannotReportSelf()
    card, visible = feed.reported_card(session, reporter_id, event_id)
    # Ids are random, so having one means having been shown the card. Taking it
    # down the moment it was seen must not be a way out of a report.
    if card is None or not (visible or event.published_at >= now - TAKEN_DOWN_WINDOW):
        raise TargetNotFound()
    return event.actor_user_id, event.root_id, {"card": card, "visibleToReporter": visible}


def _trader_target(session: Session, reporter_id: int, trader_id: int):
    found = sharing_trader(session, reporter_id, trader_id, through_own_block=True)
    if found is None:
        raise TargetNotFound()
    profile, preference = found
    if profile.user_id == reporter_id:
        raise CannotReportSelf()
    rows = (
        visible_events(session)
        .filter(
            SocialTradeEvent.actor_user_id == profile.user_id,
            SocialTradeEvent.event_type.in_(TRADE_TYPES),
        )
        .order_by(SocialTradeEvent.id.desc())
        .limit(EVIDENCE_CARDS)
        .all()
    )
    evidence = {
        "trader": actor_card(profile, preference),
        "recentCards": feed.card_payloads(session, reporter_id, rows),
        "visibleToReporter": True,
    }
    return profile.user_id, None, evidence


def _affects_reach(session: Session, reporter_id: int, now: datetime) -> bool:
    joined = session.query(User.created_at).filter(User.id == reporter_id).scalar()
    if joined is None or joined > now - NEW_ACCOUNT_AGE:
        return False
    unfounded = (
        session.query(SocialReportState.report_id)
        .join(SocialReport, SocialReport.report_id == SocialReportState.report_id)
        .filter(
            SocialReport.reporter_id == reporter_id,
            SocialReport.created_at >= now - UNFOUNDED_WINDOW,
            SocialReportState.resolution == "no_violation",
        )
        .count()
    )
    return unfounded < MAX_UNFOUNDED


def create_report(
    session: Session,
    reporter_id: int,
    *,
    reason: str,
    details: Optional[str],
    event_id: Optional[str] = None,
    trader_id: Optional[int] = None,
) -> None:
    """Store a report. Repeating an open one changes nothing and says nothing."""
    if session.get_bind().dialect.name == "postgresql":
        # Two requests at once must not both pass the limit.
        session.execute(
            text("SELECT pg_advisory_xact_lock(:space, :who)"),
            {"space": _REPORTER_LOCK, "who": reporter_id},
        )
    now = datetime.utcnow()
    mine = session.query(SocialReport.id).filter(SocialReport.reporter_id == reporter_id)
    if (
        mine.filter(SocialReport.created_at >= now - timedelta(hours=1)).count() >= MAX_PER_HOUR
        or mine.filter(SocialReport.created_at >= now - timedelta(days=1)).count() >= MAX_PER_DAY
    ):
        raise TooManyReports()

    if event_id is not None:
        user_id, root_id, evidence = _event_target(session, reporter_id, event_id, now)
        target_type, target = "event", root_id
    else:
        user_id, root_id, evidence = _trader_target(session, reporter_id, int(trader_id or 0))
        target_type, target = "trader", str(user_id)

    open_key = f"{reporter_id}:{target_type}:{target}:{reason}"
    if session.query(SocialReportState.report_id).filter_by(open_key=open_key).first():
        return
    raw, digest = _freeze({**evidence, "capturedAt": iso(now)})
    report_id = str(uuid.uuid4())
    try:
        with session.begin_nested():
            session.add(
                SocialReport(
                    report_id=report_id,
                    reporter_id=reporter_id,
                    target_type=target_type,
                    target_user_id=user_id,
                    target_root_id=root_id,
                    reason=reason,
                    details=details or None,
                    evidence=raw,
                    evidence_sha256=digest,
                    affects_reach=_affects_reach(session, reporter_id, now),
                    created_at=now,
                )
            )
            session.flush()
            session.add(
                SocialReportState(
                    report_id=report_id,
                    status=OPEN,
                    severity=REASONS[reason],
                    open_key=open_key,
                    created_at=now,
                    updated_at=now,
                )
            )
            session.flush()
    except IntegrityError:
        return  # The same report from two taps at once. The first one stored it.


def reported_as(report: SocialReport) -> dict:
    """What was reported, by the name it had then."""
    evidence = json.loads(report.evidence)
    if report.target_type == "trader":
        trader = evidence["trader"]
        return {"type": "trader", "traderId": trader["traderId"], "name": trader["name"]}
    card = evidence["card"]
    actor = card.get("actor") or {}
    return {
        "type": "event",
        "eventId": card["id"],
        "traderId": actor.get("traderId"),
        "name": actor.get("name"),
    }


def _shown_to_reporter(report: SocialReport) -> dict:
    target = reported_as(report)
    if not json.loads(report.evidence)["visibleToReporter"] and target["name"]:
        # They could not see it any more, so they do not get the name it has now.
        target["name"] = f"Trader {target['traderId']}"
    return target


def list_own(session: Session, reporter_id: int, before: Optional[int], limit: int) -> dict:
    query = (
        session.query(SocialReport, SocialReportState.status)
        .join(SocialReportState, SocialReportState.report_id == SocialReport.report_id)
        .filter(SocialReport.reporter_id == reporter_id)
    )
    if before is not None:
        query = query.filter(SocialReport.id < before)
    rows = query.order_by(SocialReport.id.desc()).limit(limit + 1).all()
    page = rows[:limit]
    return {
        "items": [
            {
                "id": report.report_id,
                "target": _shown_to_reporter(report),
                "reason": report.reason,
                "status": _SHOWN_STATUS.get(status, status),
                "createdAt": iso(report.created_at),
            }
            for report, status in page
        ],
        "nextCursor": str(page[-1][0].id) if len(rows) > limit else None,
    }
