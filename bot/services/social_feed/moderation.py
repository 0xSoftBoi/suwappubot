"""What operators can do: work through reports, hide a card, suspend a trader.

Every function that changes something writes one audit row in the same
transaction, so there is no change without a record of who made it and why.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta
from typing import Any, Optional

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference, SocialTradeEvent
from bot.models.social_safety import (
    SocialGateRecord,
    SocialHiddenEvent,
    SocialModerationAction,
    SocialReport,
    SocialReportState,
    SocialSuspension,
    SocialSwitch,
)
from bot.models.user import User
from bot.services.social_feed import gates, names, switch
from bot.services.social_feed.reports import (
    CRITICAL,
    ESCALATED,
    IN_REVIEW,
    RESOLVED,
    SEVERITY_NAMES,
    reported_as,
)
from bot.services.social_feed.serialize import iso, public_name
from bot.services.social_feed.visibility import ROOT_TYPES


class NotFound(Exception):
    pass


class Conflict(Exception):
    """The request does not fit the current state. The message is for the operator."""


def _dump(value: Optional[dict]) -> Optional[str]:
    return None if value is None else json.dumps(value, sort_keys=True, separators=(",", ":"))


def _record(
    session: Session,
    actor: str,
    action: str,
    target_type: str,
    target_key: str,
    reason: str,
    before: Optional[dict],
    after: Optional[dict],
    report_id: Optional[str] = None,
) -> None:
    session.add(
        SocialModerationAction(
            actor=actor,
            action=action,
            target_type=target_type,
            target_key=target_key,
            report_id=report_id,
            reason=reason,
            before=_dump(before),
            after=_dump(after),
            created_at=datetime.utcnow(),
        )
    )
    session.flush()


# -- reports ---------------------------------------------------------------


def _state_json(state: SocialReportState) -> dict:
    return {
        "status": state.status,
        "severity": SEVERITY_NAMES[state.severity],
        "owner": state.owner,
        "resolution": state.resolution,
    }


def _locked_state(session: Session, report_id: str) -> SocialReportState:
    state = (
        session.query(SocialReportState).filter_by(report_id=report_id).with_for_update().first()
    )
    if state is None:
        raise NotFound("No such report")
    return state


def _change_report(
    session: Session, state: SocialReportState, actor: str, action: str, reason: str, **changes: Any
) -> dict:
    before = _state_json(state)
    for name, value in changes.items():
        setattr(state, name, value)
    state.updated_at = datetime.utcnow()
    after = _state_json(state)
    _record(
        session,
        actor,
        action,
        "report",
        state.report_id,
        reason,
        before,
        after,
        report_id=state.report_id,
    )
    return {"id": state.report_id, **after}


def claim(session: Session, report_id: str, actor: str, take_over: bool = False) -> dict:
    state = _locked_state(session, report_id)
    if state.status == RESOLVED:
        raise Conflict("This report is already resolved")
    if state.owner == actor:
        return {"id": report_id, **_state_json(state)}
    if state.owner and not take_over:
        raise Conflict(f"{state.owner} is already working on this report")
    status = state.status if state.status == ESCALATED else IN_REVIEW
    reason = f"Taken over from {state.owner}" if state.owner else "Claimed"
    return _change_report(session, state, actor, "report.claim", reason, owner=actor, status=status)


def _owned(session: Session, report_id: str, actor: str) -> SocialReportState:
    state = _locked_state(session, report_id)
    if state.status == RESOLVED:
        raise Conflict("This report is already resolved")
    if state.owner != actor:
        raise Conflict("Claim this report first")
    return state


def escalate(session: Session, report_id: str, actor: str, to: str, reason: str) -> dict:
    """Hand a report to somebody else, at the highest severity."""
    state = _owned(session, report_id, actor)
    return _change_report(
        session,
        state,
        actor,
        "report.escalate",
        reason,
        owner=to,
        status=ESCALATED,
        severity=CRITICAL,
    )


def resolve(
    session: Session,
    report_id: str,
    actor: str,
    resolution: str,
    reason: str,
    whole_target: bool = False,
) -> dict:
    """Close a report, and with ``whole_target`` every open one on the same target.

    A report somebody else is working on stays open.
    """
    state = _owned(session, report_id, actor)
    also: list[SocialReportState] = []
    if whole_target:
        report = session.query(SocialReport).filter_by(report_id=report_id).one()
        also = (
            session.query(SocialReportState)
            .join(SocialReport, SocialReport.report_id == SocialReportState.report_id)
            .filter(
                _target_filter(report),
                SocialReportState.report_id != report_id,
                SocialReportState.open_key.isnot(None),
                or_(SocialReportState.owner.is_(None), SocialReportState.owner == actor),
            )
            .order_by(SocialReportState.report_id)
            .with_for_update(of=SocialReportState)
            .all()
        )
    for other in also:
        _close(session, other, actor, resolution, f"With {report_id}: {reason}"[:1000])
    result = _close(session, state, actor, resolution, reason)
    return {**result, "alsoResolved": len(also)}


def _close(
    session: Session, state: SocialReportState, actor: str, resolution: str, reason: str
) -> dict:
    return _change_report(
        session,
        state,
        actor,
        "report.resolve",
        reason,
        owner=actor,
        status=RESOLVED,
        resolution=resolution,
        open_key=None,
    )


def _target_filter(report: SocialReport):
    if report.target_type == "trader":
        return (SocialReport.target_type == "trader") & (
            SocialReport.target_user_id == report.target_user_id
        )
    return (SocialReport.target_type == "event") & (
        SocialReport.target_root_id == report.target_root_id
    )


def _row_json(session: Session, report: SocialReport, state: SocialReportState) -> dict:
    now = datetime.utcnow()
    people = (
        session.query(func.count(func.distinct(SocialReport.reporter_id)))
        .join(SocialReportState, SocialReportState.report_id == SocialReport.report_id)
        .filter(_target_filter(report), SocialReportState.open_key.isnot(None))
        .scalar()
    )
    return {
        "id": report.report_id,
        "reason": report.reason,
        "target": reported_as(report),
        "peopleReporting": int(people or 0),
        "createdAt": iso(report.created_at),
        "ageHours": round((now - report.created_at).total_seconds() / 3600, 1),
        **_state_json(state),
    }


def queue(
    session: Session,
    *,
    status: Optional[str] = None,
    severity: Optional[int] = None,
    owner: Optional[str] = None,
    trader_id: Optional[int] = None,
    older_than_hours: Optional[float] = None,
    offset: int = 0,
    limit: int = 50,
) -> dict:
    """Reports to work on, most severe first, then oldest first."""
    query = session.query(SocialReport, SocialReportState).join(
        SocialReportState, SocialReportState.report_id == SocialReport.report_id
    )
    if status:
        query = query.filter(SocialReportState.status == status)
    else:
        query = query.filter(SocialReportState.status != RESOLVED)
    if severity:
        query = query.filter(SocialReportState.severity == severity)
    if owner:
        query = query.filter(SocialReportState.owner == owner)
    if trader_id is not None:
        query = query.join(
            TraderProfile, TraderProfile.user_id == SocialReport.target_user_id
        ).filter(TraderProfile.id == trader_id)
    if older_than_hours is not None:
        query = query.filter(
            SocialReportState.created_at <= datetime.utcnow() - timedelta(hours=older_than_hours)
        )
    total = query.count()
    rows = (
        query.order_by(
            SocialReportState.severity.desc(),
            SocialReportState.created_at.asc(),
            SocialReport.id.asc(),
        )
        .offset(offset)
        .limit(limit)
        .all()
    )
    return {"total": total, "items": [_row_json(session, r, s) for r, s in rows]}


def report_detail(session: Session, report_id: str) -> dict:
    row = (
        session.query(SocialReport, SocialReportState)
        .join(SocialReportState, SocialReportState.report_id == SocialReport.report_id)
        .filter(SocialReport.report_id == report_id)
        .first()
    )
    if row is None:
        raise NotFound("No such report")
    report, state = row
    now = datetime.utcnow()
    joined = session.query(User.created_at).filter(User.id == report.reporter_id).scalar()
    recent = (
        session.query(SocialReport.id)
        .filter(
            SocialReport.reporter_id == report.reporter_id,
            SocialReport.created_at >= now - timedelta(days=30),
        )
        .count()
    )
    return {
        **_row_json(session, report, state),
        "details": report.details,
        "evidence": json.loads(report.evidence),
        "evidenceSha256": report.evidence_sha256,
        "evidenceIntact": hashlib.sha256(report.evidence.encode()).hexdigest()
        == report.evidence_sha256,
        # Enough to judge the report. Who made it is not shown to operators.
        "reporter": {
            "accountAgeDays": (now - joined).days if joined else None,
            "reportsLast30Days": recent,
        },
        "now": {
            "suspension": (
                _suspension_json(_current_suspension(session, report.target_user_id))
                if report.target_user_id
                else None
            ),
            "cardHidden": (
                _current_hide(session, report.target_root_id) is not None
                if report.target_root_id
                else None
            ),
        },
        "history": audit(session, report_id=report_id, limit=100)["items"],
    }


# -- taking things off the feed --------------------------------------------


def _check_report(session: Session, report_id: Optional[str]) -> None:
    if report_id and session.get(SocialReportState, report_id) is None:
        raise NotFound("No such report")


def _current_hide(session: Session, root_id: str) -> Optional[SocialHiddenEvent]:
    return session.query(SocialHiddenEvent).filter_by(root_id=root_id, lifted_at=None).first()


def set_hidden(
    session: Session,
    event_id: str,
    actor: str,
    reason: str,
    hidden: bool,
    report_id: Optional[str] = None,
) -> dict:
    """Hide or show one card. Asking for what is already so changes nothing."""
    _check_report(session, report_id)
    root = (
        session.query(SocialTradeEvent.root_id)
        .filter(SocialTradeEvent.event_id == event_id, SocialTradeEvent.event_type.in_(ROOT_TYPES))
        .scalar()
    )
    if root is None:
        raise NotFound("No such card")
    current = _current_hide(session, root)
    if (current is not None) == hidden:
        return {"eventId": event_id, "hidden": hidden}
    if current is None:
        session.add(SocialHiddenEvent(root_id=root, hidden_at=datetime.utcnow()))
    else:
        current.lifted_at = datetime.utcnow()
    _record(
        session,
        actor,
        "event.hide" if hidden else "event.unhide",
        "event",
        root,
        reason,
        {"hidden": not hidden},
        {"hidden": hidden},
        report_id,
    )
    return {"eventId": event_id, "hidden": hidden}


def _current_suspension(session: Session, user_id: int) -> Optional[SocialSuspension]:
    now = datetime.utcnow()
    return (
        session.query(SocialSuspension)
        .filter(
            SocialSuspension.user_id == user_id,
            SocialSuspension.ended_at.is_(None),
            or_(SocialSuspension.expires_at.is_(None), SocialSuspension.expires_at > now),
        )
        .first()
    )


def _suspension_json(row: Optional[SocialSuspension]) -> dict:
    return {
        "suspended": row is not None,
        "since": iso(row.started_at) if row else None,
        "until": iso(row.expires_at) if row else None,
    }


def _trader(session: Session, trader_id: int) -> TraderProfile:
    # Locked so that two operators cannot both open a suspension.
    profile = session.query(TraderProfile).filter_by(id=trader_id).with_for_update().first()
    if profile is None:
        raise NotFound("No such trader")
    return profile


def suspend(
    session: Session,
    trader_id: int,
    actor: str,
    reason: str,
    hours: Optional[float] = None,
    report_id: Optional[str] = None,
) -> dict:
    """Take a trader off the feed, or change when an existing suspension ends."""
    _check_report(session, report_id)
    profile = _trader(session, trader_id)
    now = datetime.utcnow()
    expires = now + timedelta(hours=hours) if hours is not None else None
    # One that ran out still holds the "current" place until it is closed.
    session.query(SocialSuspension).filter(
        SocialSuspension.user_id == profile.user_id,
        SocialSuspension.ended_at.is_(None),
        SocialSuspension.expires_at <= now,
    ).update({SocialSuspension.ended_at: SocialSuspension.expires_at}, synchronize_session=False)
    row = _current_suspension(session, profile.user_id)
    before = _suspension_json(row)
    if row is None:
        row = SocialSuspension(user_id=profile.user_id, started_at=now, expires_at=expires)
        session.add(row)
    else:
        row.expires_at = expires
    after = _suspension_json(row)
    _record(
        session,
        actor,
        "trader.suspend",
        "trader",
        str(profile.id),
        reason,
        before,
        after,
        report_id,
    )
    return {"traderId": str(profile.id), **after}


def lift(
    session: Session, trader_id: int, actor: str, reason: str, report_id: Optional[str] = None
) -> dict:
    """End a suspension. Trades started before now stay unpublished for good."""
    _check_report(session, report_id)
    profile = _trader(session, trader_id)
    row = _current_suspension(session, profile.user_id)
    before = _suspension_json(row)
    if row is None:
        return {"traderId": str(profile.id), **before}
    row.ended_at = datetime.utcnow()
    after = _suspension_json(None)
    _record(
        session, actor, "trader.lift", "trader", str(profile.id), reason, before, after, report_id
    )
    return {"traderId": str(profile.id), **after}


def reset_name(
    session: Session, trader_id: int, actor: str, reason: str, report_id: Optional[str] = None
) -> dict:
    """Take a trader's chosen name away, and out of use for everyone."""
    _check_report(session, report_id)
    profile = _trader(session, trader_id)
    preference = (
        session.query(SocialPreference).filter_by(user_id=profile.user_id).with_for_update().first()
    )
    fallback = f"Trader {profile.id}"
    if preference is None or not preference.public_name:
        return {"traderId": str(profile.id), "name": fallback}
    before = {"name": public_name(profile, preference)}
    names.retire(session, preference.public_name)
    preference.public_name = None
    _record(
        session,
        actor,
        "trader.reset_name",
        "trader",
        str(profile.id),
        reason,
        before,
        {"name": fallback},
        report_id,
    )
    return {"traderId": str(profile.id), "name": fallback}


# -- switch and gates ------------------------------------------------------


def set_switch(
    session: Session, actor: str, reason: str, mode: str, publishing_paused: bool
) -> dict:
    row = session.query(SocialSwitch).filter_by(key=switch.KEY).with_for_update().first()
    before = switch.read_switch(session).as_json()
    if row is None:
        row = SocialSwitch(key=switch.KEY)
        session.add(row)
    row.mode = mode
    row.publishing_paused = publishing_paused
    row.updated_at = datetime.utcnow()
    after = {"mode": mode, "publishingPaused": publishing_paused}
    if after != before:
        _record(session, actor, "switch.set", "switch", switch.KEY, reason, before, after)
    return after


def record_gate(
    session: Session,
    feature: str,
    gate: str,
    actor: str,
    passed: bool,
    evidence_url: Optional[str],
    note: str,
) -> dict:
    if gate not in {item.key for item in gates.gates_for(feature)}:
        raise NotFound("No such gate")
    newest = (
        session.query(SocialGateRecord)
        .filter_by(feature=feature, gate=gate)
        .order_by(SocialGateRecord.id.desc())
        .first()
    )
    before = {
        "passed": bool(newest and newest.passed),
        "evidenceUrl": newest.evidence_url if newest else None,
    }
    session.add(
        SocialGateRecord(
            feature=feature,
            gate=gate,
            passed=passed,
            actor=actor,
            evidence_url=evidence_url,
            note=note,
            created_at=datetime.utcnow(),
        )
    )
    after = {"passed": passed, "evidenceUrl": evidence_url}
    _record(session, actor, "gate.record", "gate", f"{feature}/{gate}", note, before, after)
    return gates.gate_status(session)[feature]


# -- audit -----------------------------------------------------------------


def audit(
    session: Session,
    *,
    actor: Optional[str] = None,
    action: Optional[str] = None,
    target_type: Optional[str] = None,
    target: Optional[str] = None,
    report_id: Optional[str] = None,
    before_id: Optional[int] = None,
    limit: int = 50,
) -> dict:
    query = session.query(SocialModerationAction)
    for column, value in (
        (SocialModerationAction.actor, actor),
        (SocialModerationAction.action, action),
        (SocialModerationAction.target_type, target_type),
        (SocialModerationAction.target_key, target),
        (SocialModerationAction.report_id, report_id),
    ):
        if value:
            query = query.filter(column == value)
    if before_id is not None:
        query = query.filter(SocialModerationAction.id < before_id)
    rows = query.order_by(SocialModerationAction.id.desc()).limit(limit + 1).all()
    page = rows[:limit]
    return {
        "items": [
            {
                "id": str(row.id),
                "at": iso(row.created_at),
                "actor": row.actor,
                "action": row.action,
                "target": {"type": row.target_type, "id": row.target_key},
                "reportId": row.report_id,
                "reason": row.reason,
                "before": json.loads(row.before) if row.before else None,
                "after": json.loads(row.after) if row.after else None,
            }
            for row in page
        ],
        "nextCursor": str(page[-1].id) if len(rows) > limit else None,
    }
