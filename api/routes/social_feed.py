"""Social trading: sharing consent, event replay and the live stream.

Mounted under ``/webapp/social`` like the Jelly routes, which the edge already
sends to this service. Every route except ``/config`` answers 404 while
``SOCIAL_FEED_ENABLED`` is off, and every one of them needs a signed-in user.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi import Path as PathParam
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError

from api.authz import require_proof_of_possession
from bot.config.settings import settings
from bot.config.tokens import get_token_address
from bot.models.social_feed import SocialSignal
from bot.services.social_feed import feed, gates, names, preferences, stream, switch
from bot.services.social_feed.actions import apply_risk
from bot.services.social_feed.metric_events import metrics_ready
from bot.services.social_feed.paper import COPY_TRADE_USD
from bot.services.social_feed.serialize import iso
from bot.services.social_feed.visibility import (
    MUTE_TOKEN,
    MUTE_TRADER,
    token_key,
)
from bot.utils.redis_cache import redis_cache
from database import db as db_module
from database.db import get_session, run_in_db

router = APIRouter(prefix="/webapp/social", tags=["social-feed"])

# Largest value Postgres accepts for the bigint cursor.
MAX_CURSOR = 2**63 - 1


def require_enabled() -> None:
    if not settings.SOCIAL_FEED_ENABLED:
        raise HTTPException(status_code=404, detail="Not found")
    if not db_module.DATABASE_AVAILABLE:
        raise HTTPException(status_code=503, detail="The feed is temporarily unavailable")


async def require_feed(request: Request, _enabled: None = Depends(require_enabled)) -> None:
    """The feature is on, and the operator switch lets this request through."""
    refused = switch.refusal(await switch.switch_now(), request.method, request.url.path)
    if refused:
        raise HTTPException(status_code=503, detail=refused, headers={"Retry-After": "60"})


def current_session(request: Request, _enabled: None = Depends(require_feed)) -> dict:
    """Signed-in Suwappu session. An explicit bearer token wins over the cookie."""
    from api.main import decode_jwt_token

    header = request.headers.get("Authorization", "")
    token = header[7:] if header.startswith("Bearer ") else request.cookies.get("suwappu_auth")
    payload = decode_jwt_token(token) if token else None
    if not payload or not payload.get("user_id"):
        raise HTTPException(status_code=401, detail="Sign in to see the feed")
    return payload


def current_user_id(payload: dict = Depends(current_session)) -> int:
    try:
        return int(payload["user_id"])
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=401, detail="Sign in to see the feed") from exc


def parse_cursor(raw: Optional[str]) -> Optional[int]:
    if raw is None or raw == "":
        return None
    if len(raw) > 19 or not raw.isascii() or not raw.isdigit() or int(raw) > MAX_CURSOR:
        raise HTTPException(status_code=422, detail="Invalid cursor")
    return int(raw)


@router.get("/config")
async def social_config() -> dict:
    """Which social features this deployment has switched on. Safe to call signed out."""
    if not settings.SOCIAL_FEED_ENABLED or not db_module.DATABASE_AVAILABLE:
        return {
            "feed": bool(settings.SOCIAL_FEED_ENABLED),
            "readOnly": False,
            "comments": False,
            "live": False,
            "notifications": False,
            "paper": False,
            "metrics": False,
            "installed": bool(settings.SOCIAL_FEED_ENABLED),
        }

    def _features() -> dict[str, bool]:
        with get_session() as session:
            return gates.enabled_features(session)

    state = await switch.switch_now()
    features = (
        await run_in_db(_features) if state.mode == "on" else dict.fromkeys(gates.FEATURES, False)
    )
    return {
        "feed": state.mode != "off",
        "readOnly": state.mode == "read_only",
        "notifications": state.mode != "off" and bool(settings.SOCIAL_NOTIFICATIONS_ENABLED),
        "paper": state.mode != "off" and bool(settings.SOCIAL_PAPER_TRADING_ENABLED),
        "metrics": state.mode != "off" and metrics_ready(),
        # Set apart from ``feed`` so that people keep their sharing, block and report
        # settings while an operator has the feed turned off.
        "installed": True,
        "paperCopyUsd": float(COPY_TRADE_USD),
        **features,
    }


class SharingUpdate(BaseModel):
    shareTrades: Optional[bool] = None
    showAmounts: Optional[bool] = None
    # The name shown on the feed. Blank goes back to "Trader <number>".
    publicName: Optional[str] = Field(default=None, max_length=60)
    # Set only after the person has been told that sharing makes their trader
    # profile, including its wallet address, public.
    makeProfilePublic: bool = False


@router.get("/me/sharing")
async def get_sharing(user_id: int = Depends(current_user_id)) -> dict:
    def _read() -> dict:
        with get_session() as session:
            return preferences.sharing_state(session, user_id)

    return await run_in_db(_read)


@router.put("/me/sharing")
async def update_sharing(
    body: SharingUpdate,
    payload: dict = Depends(current_session),
    user_id: int = Depends(current_user_id),
) -> dict:
    # Publishing more needs the same proof as trading does. Publishing less never
    # does, so switching off works from any session.
    if body.shareTrades or body.showAmounts or body.makeProfilePublic:
        require_proof_of_possession(payload)
    # The switch lets this route through so that people can always stop sharing.
    if (body.shareTrades or body.showAmounts or body.makeProfilePublic or body.publicName) and (
        await switch.switch_now()
    ).mode != "on":
        raise HTTPException(status_code=503, detail="The feed is read-only for now")

    def _write() -> dict:
        with get_session() as session:
            return preferences.set_sharing(
                session,
                user_id,
                share_trades=body.shareTrades,
                show_amounts=body.showAmounts,
                public_name=body.publicName,
                make_profile_public=body.makeProfilePublic,
            )

    try:
        return await run_in_db(_write)
    except preferences.InvalidPublicName as exc:
        raise HTTPException(
            status_code=422, detail="Use 2 to 30 letters, numbers or spaces for your public name"
        ) from exc
    except names.PublicNameUnavailable as exc:
        raise HTTPException(
            status_code=409, detail="That name isn't available. Choose another one"
        ) from exc
    except preferences.ProfileNotPublic as exc:
        raise HTTPException(
            status_code=409,
            detail="Sharing trades needs a public trader profile",
        ) from exc


@router.get("/events")
async def list_events(
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=50, ge=1, le=200),
    user_id: int = Depends(current_user_id),
) -> dict:
    """Events after ``cursor`` in order. Without a cursor, the most recent ones."""
    return await run_in_db(stream.replay, user_id, parse_cursor(cursor), limit)


@router.get("/events/stream")
async def stream_events(
    cursor: Optional[str] = Query(default=None, max_length=20),
    last_event_id: Optional[str] = Header(default=None, alias="Last-Event-ID"),
    user_id: int = Depends(current_user_id),
) -> StreamingResponse:
    """Server-sent events: catch up from the cursor, then follow live."""
    start = parse_cursor(last_event_id or cursor)
    if not stream.hub.has_room(user_id):
        raise HTTPException(
            status_code=429, detail="Too many open feeds", headers={"Retry-After": "15"}
        )
    return StreamingResponse(
        stream.sse_stream(user_id, start),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.get("/feed/{kind}")
async def get_feed(
    kind: feed.FeedKind,
    cursor: Optional[str] = Query(default=None, max_length=400),
    limit: int = Query(default=20, ge=1, le=50),
    explain: bool = Query(default=False),
    user_id: int = Depends(current_user_id),
) -> dict:
    """A page of cards. ``liveCursor`` on the first page is where to open the stream.

    ``explain`` adds what each part of the ranking contributed, for debugging.
    """
    try:
        return await feed.read_feed(user_id, kind, cursor, limit, explain)
    except feed.InvalidCursor as exc:
        raise HTTPException(status_code=422, detail="Invalid cursor") from exc


@router.get("/events/{event_id}")
async def get_event(event_id: str, user_id: int = Depends(current_user_id)) -> dict:
    """One card, for opening a shared link or a notification."""
    card = await run_in_db(feed.read_card, user_id, event_id)
    if card is None:
        raise HTTPException(status_code=404, detail="This trade is no longer shared")
    return card


# How the token check maps to what a card says. There is no "safe": the best
# outcome is that these checks found nothing.
RISK_STATUS = {"safe": "no_warnings", "caution": "caution", "danger": "high"}
RISK_CACHE_SECONDS = 300


async def token_risk(chain: str, token: str) -> dict:
    """Token warnings as every social screen shows them. Shared and cached per token."""
    from api.routes.terminal import get_terminal_token_safety

    unknown = {"status": "unknown", "flags": [], "sources": [], "checkedAt": None}
    address = get_token_address(token, chain)
    if not address:
        return unknown
    key = f"social:risk:{token_key(chain, address)}"
    cached = await redis_cache.get(key)
    if isinstance(cached, dict):
        return cached
    report = await get_terminal_token_safety(chain=chain, address=address)
    if not report.get("sources"):
        return unknown  # Not cached, so the next look tries again.
    result = {
        "status": RISK_STATUS.get(str(report.get("riskLevel")), "unknown"),
        "flags": report.get("flags") or [],
        "sources": report["sources"],
        "checkedAt": iso(datetime.utcnow()),
    }
    await redis_cache.set(key, result, ttl_seconds=RISK_CACHE_SECONDS)
    return result


@router.get("/events/{event_id}/risk")
async def get_event_risk(event_id: str, user_id: int = Depends(current_user_id)) -> dict:
    """Token warnings for a card, fetched when the card is on screen.

    ``action`` is the card's action again, now that the warnings are known.
    """
    card = await run_in_db(feed.read_card, user_id, event_id)
    if card is None:
        raise HTTPException(status_code=404, detail="This trade is no longer shared")
    market = card["trade"] or card["momentum"]
    risk = await token_risk(market["chain"] or "", market["token"] or "")
    return {**risk, "action": apply_risk(card["action"], risk["status"])}


async def _set_follow(trader_id: int, user_id: int, follow: bool) -> dict:
    def _write() -> dict:
        with get_session() as session:
            trader_user = feed.trader_user_id(session, trader_id, require_public=False)
            if trader_user == user_id:
                raise HTTPException(status_code=400, detail="You can't follow yourself")
            if follow:
                # One answer for a trader who is private, not sharing, suspended or
                # who blocked the caller, so the caller cannot tell which it is.
                trader_user = feed.followable_user_id(session, user_id, trader_id)
            if trader_user is None:
                raise HTTPException(status_code=404, detail="Trader not found")
            return feed.set_follow(session, user_id, trader_user, follow)

    try:
        return await run_in_db(_write)
    except IntegrityError:
        return await run_in_db(_write)  # Two taps at once; the first one stored it.
    except feed.TooManyFollows as exc:
        raise HTTPException(status_code=409, detail="You've reached the follow limit") from exc


@router.put("/follows/{trader_id}")
async def follow_trader(
    trader_id: int = PathParam(ge=1, lt=2**31), user_id: int = Depends(current_user_id)
) -> dict:
    """Follow on the feed. This never starts copying or changes copy settings."""
    return await _set_follow(trader_id, user_id, True)


@router.delete("/follows/{trader_id}")
async def unfollow_trader(
    trader_id: int = PathParam(ge=1, lt=2**31), user_id: int = Depends(current_user_id)
) -> dict:
    """Unfollow on the feed. ``copying`` stays true if copy trading is still on."""
    return await _set_follow(trader_id, user_id, False)


class SignalRequest(BaseModel):
    kind: Literal["mute_trader", "mute_token", "not_interested"]
    traderId: Optional[str] = Field(default=None, pattern=r"^[0-9]{1,9}$")
    chain: Optional[str] = Field(default=None, max_length=50)
    token: Optional[str] = Field(default=None, max_length=64)
    eventId: Optional[str] = Field(default=None, max_length=36)


MAX_SIGNALS = 2000


@router.get("/signals")
async def list_signals(user_id: int = Depends(current_user_id)) -> dict:
    """Muted traders and tokens, newest first, so they can be undone."""

    def _read() -> list[dict]:
        with get_session() as session:
            rows = (
                session.query(SocialSignal)
                .filter(
                    SocialSignal.viewer_id == user_id,
                    SocialSignal.kind.in_([MUTE_TRADER, MUTE_TOKEN]),
                )
                .order_by(SocialSignal.id.desc())
                .limit(500)
            )
            return [
                {"id": str(r.id), "kind": r.kind, "label": r.label, "createdAt": iso(r.created_at)}
                for r in rows
            ]

    return {"items": await run_in_db(_read)}


@router.post("/signals")
async def add_signal(body: SignalRequest, user_id: int = Depends(current_user_id)) -> dict:
    """Mute a trader or token, or mark one card as not interesting. Safe to repeat."""

    def _write() -> dict:
        with get_session() as session:
            label = None
            if body.kind == MUTE_TRADER:
                if not body.traderId:
                    raise HTTPException(status_code=422, detail="traderId is required")
                target_user = feed.trader_user_id(session, int(body.traderId))
                if target_user is None:
                    raise HTTPException(status_code=404, detail="Trader not found")
                if target_user == user_id:
                    raise HTTPException(status_code=400, detail="You can't mute yourself")
                target = str(target_user)
                label = preferences.feed_name(session, user_id, target_user)
            elif body.kind == MUTE_TOKEN:
                if not body.chain or not body.token:
                    raise HTTPException(status_code=422, detail="chain and token are required")
                target = token_key(body.chain, body.token)
                label = f"{body.token} on {body.chain}"[:80]
            else:
                row = body.eventId and feed.find_visible_root(session, user_id, body.eventId)
                if not row:
                    raise HTTPException(status_code=404, detail="This trade is no longer shared")
                target = row[0].root_id

            existing = (
                session.query(SocialSignal)
                .filter_by(viewer_id=user_id, kind=body.kind, target=target)
                .first()
            )
            if existing:
                return {"id": str(existing.id)}
            if session.query(SocialSignal).filter_by(viewer_id=user_id).count() >= MAX_SIGNALS:
                raise HTTPException(status_code=409, detail="You've reached the limit for mutes")
            signal = SocialSignal(viewer_id=user_id, kind=body.kind, target=target, label=label)
            session.add(signal)
            session.flush()
            return {"id": str(signal.id)}

    try:
        return await run_in_db(_write)
    except IntegrityError:
        # The same mute from two taps at once. The first one stored it.
        return await run_in_db(_write)


@router.delete("/signals/{signal_id}")
async def remove_signal(
    signal_id: int = PathParam(ge=1, lt=2**63), user_id: int = Depends(current_user_id)
) -> dict:
    def _delete() -> None:
        with get_session() as session:
            session.query(SocialSignal).filter_by(id=signal_id, viewer_id=user_id).delete()

    await run_in_db(_delete)
    return {"removed": True}
