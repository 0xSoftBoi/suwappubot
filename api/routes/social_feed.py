"""Social trading: sharing consent, event replay and the live stream.

Mounted under ``/webapp/social`` like the Jelly routes, which the edge already
sends to this service. Every route except ``/config`` answers 404 while
``SOCIAL_FEED_ENABLED`` is off, and every one of them needs a signed-in user.
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from api.authz import require_proof_of_possession
from bot.config.settings import settings
from bot.services.social_feed import preferences, stream
from database import db as db_module
from database.db import get_session, run_in_db

router = APIRouter(prefix="/webapp/social", tags=["social-feed"])

# Largest value Postgres accepts for the bigint cursor.
MAX_CURSOR = 2**63 - 1


def require_feed() -> None:
    if not settings.SOCIAL_FEED_ENABLED:
        raise HTTPException(status_code=404, detail="Not found")
    if not db_module.DATABASE_AVAILABLE:
        raise HTTPException(status_code=503, detail="The feed is temporarily unavailable")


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
    return {"feed": bool(settings.SOCIAL_FEED_ENABLED)}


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
