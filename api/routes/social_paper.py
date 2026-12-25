"""Paper trading from the feed, and recording a tap on a card.

Nothing here trades. Paper fills are rows, and an action id is a note for
attribution that no quote or execution route accepts.

Refusals carry ``detail: {"reasonCode", "reason"}``, the same pair a card uses.
"""

from __future__ import annotations

from decimal import Decimal
from typing import Awaitable, Literal, Optional, TypeVar

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, model_validator

from api.routes.social_feed import current_user_id, parse_cursor, require_feed, token_risk
from bot.config.settings import settings
from bot.services.social_feed import intents, paper
from bot.services.social_feed.actions import REASONS
from bot.services.social_feed.paper_market import Refused
from bot.utils.rate_limiter import RateLimitExceeded, UserRateLimiter
from database.db import run_in_db

router = APIRouter(prefix="/webapp/social", tags=["social-paper"])

T = TypeVar("T")

# Each of these can cause calls to a price source, so they share one allowance.
_limiter = UserRateLimiter(max_requests=40, window_seconds=60)

UUID_PATTERN = r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"
_NOT_FOUND = {"event_gone", "preview_not_found"}
_NO_PRICE = {"price_unavailable", "liquidity_unknown", "price_unreliable"}


def require_paper(_feed: None = Depends(require_feed)) -> None:
    if not settings.SOCIAL_PAPER_TRADING_ENABLED:
        raise HTTPException(status_code=404, detail="Not found")


async def _limited(user_id: int = Depends(current_user_id)) -> int:
    try:
        await _limiter.check(user_id)
    except RateLimitExceeded as exc:
        raise HTTPException(
            status_code=429,
            detail={"reasonCode": "too_many_requests", "reason": "Wait a moment and try again"},
            headers={"Retry-After": "5"},
        ) from exc
    return user_id


async def _answer(work: Awaitable[T]) -> T:
    try:
        return await work
    except Refused as exc:
        status = 404 if exc.code in _NOT_FOUND else 503 if exc.code in _NO_PRICE else 409
        raise HTTPException(
            status_code=status, detail={"reasonCode": exc.code, "reason": REASONS[exc.code]}
        ) from exc


class PreviewRequest(BaseModel):
    """A card (``eventId``) or a market (``chain`` and ``token``), and a size.

    A buy takes ``amountUsd``. A sell takes ``amountUsd`` or ``percent`` of what is
    held. ``side`` defaults to the card's own side, or to a buy.
    """

    eventId: Optional[str] = Field(default=None, pattern=UUID_PATTERN)
    chain: Optional[str] = Field(default=None, min_length=1, max_length=50)
    token: Optional[str] = Field(default=None, min_length=1, max_length=64)
    side: Optional[Literal["buy", "sell"]] = None
    amountUsd: Optional[Decimal] = Field(default=None, gt=0, le=1_000_000_000, allow_inf_nan=False)
    percent: Optional[Decimal] = Field(default=None, gt=0, le=100, allow_inf_nan=False)

    @model_validator(mode="after")
    def _one_market_one_size(self) -> "PreviewRequest":
        if bool(self.eventId) == bool(self.chain or self.token):
            raise ValueError("Send eventId, or chain and token")
        if not self.eventId and not (self.chain and self.token):
            raise ValueError("Send both chain and token")
        if (self.amountUsd is None) == (self.percent is None):
            raise ValueError("Send amountUsd or percent")
        if self.percent is not None and self.side != "sell":
            raise ValueError("percent is only for side sell")
        return self


class FillRequest(BaseModel):
    previewId: str = Field(pattern=UUID_PATTERN)
    # Made up by the client once per tap and sent again on every retry.
    idempotencyKey: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    # True once the person confirmed they saw this token's warnings.
    acknowledgeRisk: bool = False


class ResetRequest(BaseModel):
    # The account being closed, so a repeated request can't close the next one.
    accountNumber: int = Field(ge=1, lt=2**31)


class ActionRequest(BaseModel):
    eventId: str = Field(pattern=UUID_PATTERN)
    kind: Literal["live", "paper"] = "paper"
    # The warning status that was on screen, for the record only.
    riskShown: Optional[Literal["unchecked", "unknown", "no_warnings", "caution", "high"]] = None


@router.post("/paper/preview", dependencies=[Depends(require_paper)])
async def preview_paper_trade(body: PreviewRequest, user_id: int = Depends(_limited)) -> dict:
    """Price a paper trade now. Fill it within ``expiresInSeconds``."""
    return await _answer(
        paper.preview(
            user_id,
            read_risk=token_risk,
            event_id=body.eventId,
            chain=body.chain,
            token=body.token,
            side=body.side,
            amount_usd=body.amountUsd,
            percent=body.percent,
        )
    )


@router.post("/paper/fills", dependencies=[Depends(require_paper)])
async def fill_paper_trade(body: FillRequest, user_id: int = Depends(_limited)) -> dict:
    """Fill a preview. Retrying with the same ``idempotencyKey`` returns the same fill."""
    return await _answer(
        paper.fill(
            user_id,
            preview_id=body.previewId,
            idempotency_key=body.idempotencyKey,
            acknowledge_risk=body.acknowledgeRisk,
            read_risk=token_risk,
        )
    )


@router.get("/paper/fills", dependencies=[Depends(require_paper)])
async def list_paper_fills(
    cursor: Optional[str] = Query(default=None, max_length=20),
    limit: int = Query(default=50, ge=1, le=200),
    user_id: int = Depends(current_user_id),
) -> dict:
    """Your paper trades, newest first, including those from before a reset."""
    return await run_in_db(paper.list_fills, user_id, parse_cursor(cursor), limit)


@router.get("/paper/account", dependencies=[Depends(require_paper)])
async def get_paper_account(user_id: int = Depends(_limited)) -> dict:
    return await paper.account_state(user_id)


@router.post("/paper/reset", dependencies=[Depends(require_paper)])
async def reset_paper_account(body: ResetRequest, user_id: int = Depends(_limited)) -> dict:
    """Start again with a new account. Earlier trades stay in the history."""
    return await run_in_db(paper.reset, user_id, body.accountNumber)


@router.post("/actions")
async def record_action(body: ActionRequest, user_id: int = Depends(_limited)) -> dict:
    """Note a tap on a card and return the market to open.

    For a live trade the client opens the normal ticket with ``market``. The
    ticket asks for its own quote and review. The id carries no authority.
    """
    return await _answer(
        intents.record_intent(user_id, body.eventId, body.kind, body.riskShown, token_risk)
    )
