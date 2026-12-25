"""Usage events from the social feed, and the admin report built from them.

``POST /webapp/social/metrics`` is for the signed-in client. ``GET
/admin/social/metrics`` needs the admin key and is not in the browser proxy.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Security
from fastapi.security import APIKeyHeader

from api.routes.social_feed import current_user_id, require_enabled, require_feed
from bot.services.social_feed import metric_events, metrics
from bot.utils.rate_limiter import RateLimitExceeded, UserRateLimiter
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/webapp/social", tags=["social-feed"])
admin_router = APIRouter(prefix="/admin/social", tags=["Admin"])

MAX_BODY_BYTES = 32_768
MAX_WINDOW_HOURS = 28 * 24

# Per process, which is enough: this only bounds how much one person can write.
_limiter = UserRateLimiter(max_requests=30, window_seconds=60)


def require_metrics(_enabled: None = Depends(require_feed)) -> None:
    if not metric_events.metrics_ready():
        raise HTTPException(status_code=404, detail="Not found")


async def _read_items(request: Request) -> list[dict]:
    """Up to 50 clean items. Anything malformed or oversized is simply not there."""
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY_BYTES:
            return []
    try:
        sent = json.loads(body)
    except (ValueError, RecursionError):
        return []
    events = sent.get("events") if isinstance(sent, dict) else None
    if not isinstance(events, list):
        return []
    cleaned = (metric_events.clean_item(raw) for raw in events[: metric_events.MAX_BATCH])
    return [item for item in cleaned if item is not None]


@router.post("/metrics", status_code=202, dependencies=[Depends(require_metrics)])
async def record_metrics(request: Request, user_id: int = Depends(current_user_id)) -> dict:
    """Record what the viewer did with their cards.

    Past the sign-in check this always answers 202, because a page must never
    break or retry over a usage event. ``accepted`` counts well-formed items, not
    stored ones, so it says nothing about whether an event id exists.
    """
    try:
        await _limiter.check(user_id)
    except RateLimitExceeded:
        return {"accepted": 0}
    items = await _read_items(request)
    if not items:
        return {"accepted": 0}

    def _write() -> None:
        with get_session() as session:
            metric_events.record(session, user_id, items, datetime.utcnow())

    try:
        await run_in_db(_write)
    except Exception as exc:
        # The type only: a database error prints the row, and with it the key.
        logger.warning("[social_metrics] batch not stored: %s", type(exc).__name__)
        return {"accepted": 0}
    return {"accepted": len(items)}


async def require_admin(
    key: str = Security(APIKeyHeader(name="X-Admin-Key", auto_error=False)),
) -> None:
    from api.main import get_admin_key

    await get_admin_key(key)


@admin_router.get("/metrics", summary="Social feed health, funnel and safety")
async def social_metrics(
    window: str = Query(default="24h", pattern=r"^[0-9]{1,3}[hd]$"),
    _admin: None = Depends(require_admin),
    _enabled: None = Depends(require_enabled),
) -> dict:
    """Numbers for one window, up to 28 days. Definitions: docs/architecture/SOCIAL_METRICS.md."""
    amount, unit = re.fullmatch(r"([0-9]+)([hd])", window).groups()
    hours = int(amount) * (24 if unit == "d" else 1)
    if not 1 <= hours <= MAX_WINDOW_HOURS:
        raise HTTPException(status_code=422, detail="Use a window from 1h to 28d")
    age = await metrics.publisher_age_seconds()

    def _read() -> dict:
        with get_session() as session:
            return metrics.report(session, hours, age)

    try:
        return await run_in_db(_read)
    except Exception as exc:
        logger.exception("[social_metrics] report failed")
        raise HTTPException(status_code=503, detail="Social metrics unavailable") from exc
