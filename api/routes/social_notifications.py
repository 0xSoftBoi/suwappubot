"""Follow preferences, delivery settings and the inbox for social-trade alerts.

Everything here is about being told. ``paper`` is stored for paper trading to
read, and automatic copying can be seen but not set: it belongs to copy trading,
with its own limits and confirmation.
"""

from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi import Path as PathParam
from pydantic import BaseModel, Field, field_validator

from api.routes.social_feed import current_user_id, parse_cursor, require_feed
from bot.config.settings import settings
from bot.services.social_feed import notifications as service
from bot.services.social_feed.visibility import MOMENTUM_MIN_TRADERS
from database.db import get_session, run_in_db


def require_notifications(_feed: None = Depends(require_feed)) -> None:
    if not settings.SOCIAL_NOTIFICATIONS_ENABLED:
        raise HTTPException(status_code=404, detail="Not found")


router = APIRouter(
    prefix="/webapp/social/notifications",
    tags=["social-notifications"],
    dependencies=[Depends(require_notifications)],
)

NOTIFICATION_ID = r"^[0-9a-f-]{36}$"
MODES_ONLY = (
    "Use notify, off or paper. Automatic copying is set up in copy trading and can't be "
    "switched on from a follow."
)


# -- inbox -------------------------------------------------------------------


@router.get("")
async def get_inbox(
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=20, ge=1, le=50),
    user_id: int = Depends(current_user_id),
) -> dict:
    """Newest first. A trade that is no longer shared stays listed without details."""
    before = parse_cursor(cursor)

    def _read() -> dict:
        with get_session() as session:
            return service.read_inbox(session, user_id, before, limit)

    return await run_in_db(_read)


@router.get("/unread")
async def get_unread(user_id: int = Depends(current_user_id)) -> dict:
    def _read() -> int:
        with get_session() as session:
            return service.unread_count(session, user_id)

    return {"unread": await run_in_db(_read)}


class ReadAll(BaseModel):
    # The newest inbox cursor on screen. Left out, everything is marked read.
    upTo: Optional[str] = Field(default=None, max_length=20)


@router.post("/read-all")
async def read_all(body: ReadAll, user_id: int = Depends(current_user_id)) -> dict:
    up_to = parse_cursor(body.upTo)

    def _write() -> int:
        with get_session() as session:
            service.mark_all_read(session, user_id, up_to)
            return service.unread_count(session, user_id)

    return {"unread": await run_in_db(_write)}


@router.post("/{notification_id}/read")
async def read_one(
    notification_id: str = PathParam(pattern=NOTIFICATION_ID),
    user_id: int = Depends(current_user_id),
) -> dict:
    def _write() -> int:
        with get_session() as session:
            if not service.mark_read(session, user_id, notification_id):
                raise HTTPException(status_code=404, detail="Notification not found")
            return service.unread_count(session, user_id)

    return {"unread": await run_in_db(_write)}


# -- delivery settings -------------------------------------------------------


class QuietHours(BaseModel):
    start: str = Field(max_length=5)
    end: str = Field(max_length=5)
    timeZone: str = Field(min_length=1, max_length=64)


class SettingsUpdate(BaseModel):
    """Only the fields that are sent change. ``quietHours: null`` switches them off."""

    channels: Optional[list[Literal["telegram", "push"]]] = Field(default=None, max_length=2)
    quietHours: Optional[QuietHours] = None
    hourlyCap: Optional[int] = Field(default=None, ge=1, le=service.MAX_HOURLY_CAP)
    overCap: Optional[Literal["digest", "drop"]] = None


@router.get("/settings")
async def get_settings(user_id: int = Depends(current_user_id)) -> dict:
    def _read() -> dict:
        with get_session() as session:
            return service.settings_view(session, user_id)

    return await run_in_db(_read)


@router.put("/settings")
async def put_settings(body: SettingsUpdate, user_id: int = Depends(current_user_id)) -> dict:
    changes = body.model_dump(exclude_unset=True)

    def _write() -> dict:
        with get_session() as session:
            return service.update_settings(session, user_id, changes)

    try:
        return await run_in_db(_write)
    except service.InvalidSettings as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# -- traders -----------------------------------------------------------------


class TraderPreference(BaseModel):
    # A plain string so that asking for automatic copying gets a useful answer.
    mode: str = Field(max_length=16)


TraderId = PathParam(ge=1, lt=2**31)


@router.get("/traders")
async def list_traders(user_id: int = Depends(current_user_id)) -> dict:
    """Everyone this person follows on the feed, with the alert mode for each."""

    def _read() -> list[dict]:
        with get_session() as session:
            return service.list_trader_preferences(session, user_id)

    return {"items": await run_in_db(_read), "modes": list(service.TRADER_MODES)}


@router.get("/traders/{trader_id}")
async def get_trader(trader_id: int = TraderId, user_id: int = Depends(current_user_id)) -> dict:
    def _read() -> Optional[dict]:
        with get_session() as session:
            return service.trader_preference(session, user_id, trader_id)

    view = await run_in_db(_read)
    if view is None:
        raise HTTPException(status_code=404, detail="Trader not found")
    return view


async def _set_trader(user_id: int, trader_id: int, mode: Optional[str]) -> dict:
    def _write() -> dict:
        with get_session() as session:
            return service.set_trader_preference(session, user_id, trader_id, mode)

    try:
        return await run_in_db(_write)
    except service.NotFollowing as exc:
        raise HTTPException(status_code=409, detail="Follow this trader first") from exc


@router.put("/traders/{trader_id}")
async def put_trader(
    body: TraderPreference, trader_id: int = TraderId, user_id: int = Depends(current_user_id)
) -> dict:
    """Choose ``notify``, ``off`` or ``paper``. None of them trades or changes copy settings."""
    if body.mode not in service.TRADER_MODES:
        raise HTTPException(status_code=422, detail=MODES_ONLY)
    return await _set_trader(user_id, trader_id, body.mode)


@router.delete("/traders/{trader_id}")
async def reset_trader(trader_id: int = TraderId, user_id: int = Depends(current_user_id)) -> dict:
    """Back to the default for a followed trader, which is ``notify``."""
    return await _set_trader(user_id, trader_id, None)


# -- tokens ------------------------------------------------------------------


class TokenPreference(BaseModel):
    chain: str = Field(min_length=1, max_length=50)
    token: str = Field(min_length=1, max_length=64)
    mode: Literal["notify", "off"] = "notify"
    # Alert when this many sharing traders bought it within an hour.
    minTraders: Optional[int] = Field(default=None, ge=MOMENTUM_MIN_TRADERS, le=1000)
    # Also alert for a single trade of at least this size, if the trader shows sizes.
    minUsd: Optional[float] = Field(default=None, gt=0, le=1e12, allow_inf_nan=False)

    @field_validator("chain", "token")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value or not value.isprintable():
            raise ValueError("must be a chain or token name")
        return value


@router.get("/tokens")
async def list_tokens(
    chain: Optional[str] = Query(default=None, max_length=50),
    token: Optional[str] = Query(default=None, max_length=64),
    user_id: int = Depends(current_user_id),
) -> dict:
    """Followed tokens. Give both ``chain`` and ``token`` to look one up."""

    def _read() -> list[dict]:
        with get_session() as session:
            return service.list_token_preferences(session, user_id, chain, token)

    return {"items": await run_in_db(_read)}


@router.put("/tokens")
async def put_token(body: TokenPreference, user_id: int = Depends(current_user_id)) -> dict:
    """Follow a token, or change what it alerts about. Safe to repeat."""

    def _write() -> dict:
        with get_session() as session:
            return service.set_token_preference(
                session,
                user_id,
                chain=body.chain,
                token=body.token,
                mode=body.mode,
                min_traders=body.minTraders,
                min_usd=body.minUsd,
            )

    try:
        return await run_in_db(_write)
    except service.TooManyTokenFollows as exc:
        raise HTTPException(
            status_code=409, detail="You've reached the limit for followed tokens"
        ) from exc


@router.delete("/tokens/{follow_id}")
async def delete_token(
    follow_id: int = PathParam(ge=1, lt=2**63), user_id: int = Depends(current_user_id)
) -> dict:
    def _delete() -> None:
        with get_session() as session:
            service.remove_token_preference(session, user_id, follow_id)

    await run_in_db(_delete)
    return {"removed": True}
