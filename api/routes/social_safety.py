"""Social feed safety: blocks and reports for people, moderation for operators.

People's routes are under ``/webapp/social`` and reach browsers through the
allowlist in api-ts. Operator routes are under ``/admin/social`` and need the
admin key. They are not on that allowlist and must never be added to it.
"""

from __future__ import annotations

from typing import Annotated, Callable, Literal, Optional, TypeVar
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi import Path as PathParam
from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator
from sqlalchemy.exc import IntegrityError

from api.routes.social_feed import current_user_id, parse_cursor, require_enabled
from bot.services.social_feed import blocks, gates, moderation, reports, switch
from bot.services.social_feed.stream import hub
from database.db import get_session, run_in_db

router = APIRouter(prefix="/webapp/social", tags=["social-safety"])

T = TypeVar("T")
TraderId = Annotated[int, PathParam(ge=1, lt=2**31)]
EventId = Annotated[str, PathParam(pattern=r"^[0-9a-f-]{36}$")]


async def _in_session(work: Callable[..., T], *args, **kwargs) -> T:
    """Run ``work(session, ...)`` in one transaction, once more if it lost a race.

    Every unique key here means "somebody else just did the same", so the second
    try finds their row.
    """

    def _run() -> T:
        with get_session() as session:
            return work(session, *args, **kwargs)

    try:
        return await run_in_db(_run)
    except IntegrityError:
        return await run_in_db(_run)


# -- blocks ----------------------------------------------------------------


class BlockRequest(BaseModel):
    traderId: Optional[str] = Field(default=None, pattern=r"^[0-9]{1,9}$")
    eventId: Optional[str] = Field(default=None, pattern=r"^[0-9a-f-]{36}$")

    @model_validator(mode="after")
    def one_target(self):
        if (self.traderId is None) == (self.eventId is None):
            raise ValueError("Send either traderId or eventId")
        return self


async def _set_block(
    user_id: int, block: bool, trader_id: Optional[int] = None, event_id: Optional[str] = None
) -> dict:
    def _write(session) -> tuple[dict, int]:
        profile = (
            blocks.trader_by_event(session, event_id)
            if event_id is not None
            else blocks.trader_by_id(session, int(trader_id or 0))
        )
        change = blocks.block if block else blocks.unblock
        return change(session, user_id, profile), profile.user_id

    try:
        state, other = await _in_session(_write)
    except blocks.TraderNotFound as exc:
        raise HTTPException(status_code=404, detail="Trader not found") from exc
    except blocks.CannotBlockSelf as exc:
        raise HTTPException(status_code=400, detail="You can't block yourself") from exc
    except blocks.TooManyBlocks as exc:
        raise HTTPException(status_code=409, detail="You've reached the limit for blocks") from exc
    hub.scope_changed(user_id, other)
    return state


@router.get("/blocks")
async def get_blocks(
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=100, ge=1, le=200),
    user_id: int = Depends(current_user_id),
) -> dict:
    return await _in_session(blocks.list_blocks, user_id, parse_cursor(cursor), limit)


@router.post("/blocks")
async def block_from_card(body: BlockRequest, user_id: int = Depends(current_user_id)) -> dict:
    """Block by card, which still works after the card is gone, or by trader id."""
    trader_id = int(body.traderId) if body.traderId is not None else None
    return await _set_block(user_id, True, trader_id, body.eventId)


@router.put("/blocks/{trader_id}")
async def block_trader(trader_id: TraderId, user_id: int = Depends(current_user_id)) -> dict:
    """Hide both people from each other. The other one is not told.

    ``copying`` is true if the caller still copies this trader's trades. Blocking
    does not change copy trading.
    """
    return await _set_block(user_id, True, trader_id)


@router.delete("/blocks/{trader_id}")
async def unblock_trader(trader_id: TraderId, user_id: int = Depends(current_user_id)) -> dict:
    return await _set_block(user_id, False, trader_id)


# -- reports ---------------------------------------------------------------


class ReportRequest(BlockRequest):
    reason: Literal[
        "threat_or_illegal",
        "impersonation",
        "scam",
        "market_manipulation",
        "abusive_content",
        "undisclosed_promotion",
        "spam",
        "other",
    ]
    details: Optional[str] = Field(default=None, max_length=1000)

    @field_validator("details")
    @classmethod
    def plain_text(cls, value: Optional[str]) -> Optional[str]:
        # Postgres refuses NUL, and other control characters only garble the queue.
        return "".join(c for c in value if c == "\n" or c.isprintable()).strip() if value else None


@router.post("/reports")
async def report(body: ReportRequest, user_id: int = Depends(current_user_id)) -> dict:
    """Report a card or a trader. The answer is the same for a repeated report."""
    try:
        await _in_session(
            reports.create_report,
            user_id,
            reason=body.reason,
            details=body.details,
            event_id=body.eventId,
            trader_id=int(body.traderId) if body.traderId is not None else None,
        )
    except reports.TargetNotFound as exc:
        raise HTTPException(status_code=404, detail="This is no longer on the feed") from exc
    except reports.CannotReportSelf as exc:
        raise HTTPException(status_code=400, detail="You can't report yourself") from exc
    except reports.TooManyReports as exc:
        raise HTTPException(
            status_code=429,
            detail="You've sent a lot of reports. Try again later",
            headers={"Retry-After": "3600"},
        ) from exc
    return {"received": True}


@router.get("/reports")
async def my_reports(
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=50, ge=1, le=100),
    user_id: int = Depends(current_user_id),
) -> dict:
    """The caller's own reports. Who handled them and why is not included."""
    return await _in_session(reports.list_own, user_id, parse_cursor(cursor), limit)


# -- operators -------------------------------------------------------------


async def require_admin(api_key: Optional[str] = Header(default=None, alias="X-Admin-Key")) -> None:
    # Imported late: api.main imports this module.
    from api.main import get_admin_key

    await get_admin_key(api_key)


admin_router = APIRouter(
    prefix="/admin/social",
    tags=["Admin"],
    dependencies=[Depends(require_admin), Depends(require_enabled)],
)

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=60)]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=1000)]
ReportId = Annotated[str, PathParam(pattern=r"^[0-9a-f-]{36}$")]


async def _moderate(work: Callable[..., T], *args, **kwargs) -> T:
    try:
        return await _in_session(work, *args, **kwargs)
    except moderation.NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except moderation.Conflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class ActorRequest(BaseModel):
    # Who is acting. The admin key is shared, so this is what the audit log goes by.
    actor: Label


class ReasonRequest(ActorRequest):
    reason: Reason


class TargetRequest(ReasonRequest):
    reportId: Optional[str] = Field(default=None, pattern=r"^[0-9a-f-]{36}$")


class ClaimRequest(ActorRequest):
    takeOver: bool = False


class EscalateRequest(ReasonRequest):
    to: Label


class ResolveRequest(ReasonRequest):
    resolution: Literal["action_taken", "no_violation", "duplicate", "not_enough_information"]
    # Also closes the other unclaimed reports on the same card or trader.
    wholeTarget: bool = False


class SuspendRequest(TargetRequest):
    # No value means until an operator lifts it.
    hours: Optional[float] = Field(default=None, gt=0, le=24 * 365)


class SwitchRequest(ReasonRequest):
    mode: switch.Mode
    publishingPaused: bool


class GateRequest(ActorRequest):
    passed: bool
    evidenceUrl: Optional[str] = Field(default=None, max_length=500)
    note: Reason

    @model_validator(mode="after")
    def evidence_for_a_pass(self):
        if self.evidenceUrl is not None:
            parts = urlsplit(self.evidenceUrl)
            if parts.scheme != "https" or not parts.hostname:
                raise ValueError("evidenceUrl must be an https link")
        elif self.passed:
            raise ValueError("A passed gate needs an evidenceUrl")
        return self


@admin_router.get("/reports")
async def report_queue(
    status: Optional[Literal["open", "in_review", "escalated", "resolved"]] = None,
    severity: Optional[Literal["low", "medium", "high", "critical"]] = None,
    owner: Optional[str] = Query(default=None, max_length=60),
    traderId: Optional[int] = Query(default=None, ge=1, lt=2**31),
    olderThanHours: Optional[float] = Query(default=None, ge=0, le=24 * 3650),
    offset: int = Query(default=0, ge=0, le=100_000),
    limit: int = Query(default=50, ge=1, le=200),
) -> dict:
    """Reports to work on: most severe first, then oldest. Resolved ones on request."""
    levels = {name: level for level, name in reports.SEVERITY_NAMES.items()}
    return await _moderate(
        moderation.queue,
        status=status,
        severity=levels[severity] if severity else None,
        owner=owner,
        trader_id=traderId,
        older_than_hours=olderThanHours,
        offset=offset,
        limit=limit,
    )


@admin_router.get("/reports/{report_id}")
async def report_detail(report_id: ReportId) -> dict:
    return await _moderate(moderation.report_detail, report_id)


@admin_router.post("/reports/{report_id}/claim")
async def claim_report(report_id: ReportId, body: ClaimRequest) -> dict:
    return await _moderate(moderation.claim, report_id, body.actor, body.takeOver)


@admin_router.post("/reports/{report_id}/escalate")
async def escalate_report(report_id: ReportId, body: EscalateRequest) -> dict:
    return await _moderate(moderation.escalate, report_id, body.actor, body.to, body.reason)


@admin_router.post("/reports/{report_id}/resolve")
async def resolve_report(report_id: ReportId, body: ResolveRequest) -> dict:
    return await _moderate(
        moderation.resolve,
        report_id,
        body.actor,
        body.resolution,
        body.reason,
        body.wholeTarget,
    )


@admin_router.post("/events/{event_id}/hide")
async def hide_event(event_id: EventId, body: TargetRequest) -> dict:
    return await _moderate(
        moderation.set_hidden, event_id, body.actor, body.reason, True, body.reportId
    )


@admin_router.post("/events/{event_id}/unhide")
async def unhide_event(event_id: EventId, body: TargetRequest) -> dict:
    return await _moderate(
        moderation.set_hidden, event_id, body.actor, body.reason, False, body.reportId
    )


@admin_router.post("/traders/{trader_id}/suspend")
async def suspend_trader(trader_id: TraderId, body: SuspendRequest) -> dict:
    return await _moderate(
        moderation.suspend, trader_id, body.actor, body.reason, body.hours, body.reportId
    )


@admin_router.post("/traders/{trader_id}/lift")
async def lift_suspension(trader_id: TraderId, body: TargetRequest) -> dict:
    return await _moderate(moderation.lift, trader_id, body.actor, body.reason, body.reportId)


@admin_router.post("/traders/{trader_id}/reset-name")
async def reset_name(trader_id: TraderId, body: TargetRequest) -> dict:
    return await _moderate(moderation.reset_name, trader_id, body.actor, body.reason, body.reportId)


@admin_router.get("/switch")
async def get_switch() -> dict:
    return await _moderate(lambda session: switch.read_switch(session).as_json())


@admin_router.put("/switch")
async def set_switch(body: SwitchRequest) -> dict:
    """Pause publishing, make the feed read-only, or turn it off. Takes seconds."""
    state = await _moderate(
        moderation.set_switch, body.actor, body.reason, body.mode, body.publishingPaused
    )
    switch.forget()
    return state


@admin_router.get("/gates")
async def get_gates() -> dict:
    return await _moderate(gates.gate_status)


@admin_router.post("/gates/{feature}/{gate}")
async def record_gate(
    feature: gates.Feature,
    body: GateRequest,
    gate: str = PathParam(max_length=40),
) -> dict:
    """Record that a launch gate passed, or that it no longer does."""
    return await _moderate(
        moderation.record_gate,
        feature,
        gate,
        body.actor,
        body.passed,
        body.evidenceUrl,
        body.note,
    )


@admin_router.get("/audit")
async def audit_log(
    actor: Optional[str] = Query(default=None, max_length=60),
    action: Optional[str] = Query(default=None, max_length=32),
    targetType: Optional[Literal["report", "event", "trader", "switch", "gate"]] = None,
    target: Optional[str] = Query(default=None, max_length=80),
    reportId: Optional[str] = Query(default=None, max_length=36),
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=50, ge=1, le=200),
) -> dict:
    """Everything operators did, newest first."""
    return await _moderate(
        moderation.audit,
        actor=actor,
        action=action,
        target_type=targetType,
        target=target,
        report_id=reportId,
        before_id=parse_cursor(cursor),
        limit=limit,
    )
