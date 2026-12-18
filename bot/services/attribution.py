"""Acquisition / surface attribution helpers.

- ``record_first_touch`` writes first-touch fields write-once (never overwrites).
- ``current_surface`` is a contextvar read where SwapTransaction / LimitOrder / DCAOrder rows
  are constructed so each row records which client created it.
"""

from __future__ import annotations

import contextvars
import re
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

SURFACES = frozenset(
    {
        "telegram_bot",
        "miniapp",
        "terminal",
        "web",
        "agent_api",
        "mcp",
        "cli",
        "whatsapp",
        "discord",
        "mobile",
    }
)

current_surface: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "current_surface", default=None
)

_NON_PRINTABLE = re.compile(r"[^\x20-\x7e]")

_LIMITS = {
    "signup_surface": 20,
    "first_touch_source": 64,
    "first_touch_utm_source": 100,
    "first_touch_utm_medium": 100,
    "first_touch_utm_campaign": 100,
    "first_touch_referrer": 255,
    "first_touch_landing": 255,
}


def sanitize(value: Any, max_len: int) -> Optional[str]:
    """Strip non-printable-ASCII, trim, truncate. Returns None if nothing is left."""
    if value is None:
        return None
    cleaned = _NON_PRINTABLE.sub("", str(value)).strip()[:max_len]
    return cleaned or None


def get_surface() -> Optional[str]:
    """Current surface for row stamping (None when unknown)."""
    value = current_surface.get()
    return value if value in SURFACES else None


def record_first_touch(
    obj: Any,
    *,
    surface: Optional[str] = None,
    source: Optional[str] = None,
    utm: Optional[Mapping[str, Any]] = None,
    referrer: Optional[str] = None,
    landing: Optional[str] = None,
) -> None:
    """Write first-touch attribution on a User/RegisteredAgent, only into NULL fields.

    Never raises and never overwrites an existing value. ``signup_surface`` is only written
    when the object has that attribute (users).
    """
    try:
        utm = utm or {}
        values = {
            "signup_surface": surface if surface in SURFACES else None,
            "first_touch_source": source,
            "first_touch_utm_source": utm.get("utm_source") or utm.get("source"),
            "first_touch_utm_medium": utm.get("utm_medium") or utm.get("medium"),
            "first_touch_utm_campaign": utm.get("utm_campaign") or utm.get("campaign"),
            "first_touch_referrer": referrer,
            "first_touch_landing": landing,
        }
        wrote = False
        for attr, raw in values.items():
            if not hasattr(obj, attr) or getattr(obj, attr, None) is not None:
                continue
            clean = sanitize(raw, _LIMITS[attr])
            if clean is None:
                continue
            setattr(obj, attr, clean)
            wrote = True
        if wrote and hasattr(obj, "first_touch_at") and getattr(obj, "first_touch_at") is None:
            obj.first_touch_at = datetime.now(timezone.utc).replace(tzinfo=None)
    except Exception:
        pass


try:  # pydantic is always present in the API; keep the module importable without it
    from pydantic import BaseModel

    class AttributionIn(BaseModel):
        """Optional, backwards-compatible first-touch fields web clients may send."""

        utm_source: Optional[str] = None
        utm_medium: Optional[str] = None
        utm_campaign: Optional[str] = None
        referrer: Optional[str] = None
        landing: Optional[str] = None
        source: Optional[str] = None

except Exception:  # pragma: no cover
    AttributionIn = object  # type: ignore[assignment,misc]

ATTRIBUTION_FIELDS = ("utm_source", "utm_medium", "utm_campaign", "referrer", "landing", "source")


def attribution_kwargs(body: Any) -> dict:
    """Extract record_first_touch kwargs (minus surface) from a request body or dict."""
    get = body.get if isinstance(body, dict) else (lambda k: getattr(body, k, None))
    return {
        "source": get("source"),
        "utm": {k: get(k) for k in ("utm_source", "utm_medium", "utm_campaign")},
        "referrer": get("referrer"),
        "landing": get("landing"),
    }


def init_data_start_param(init_data: Optional[str]) -> Optional[str]:
    """Return ``start_param`` from a Telegram Mini App initData query string (or None)."""
    try:
        from urllib.parse import parse_qs

        vals = parse_qs(init_data or "").get("start_param")
        return vals[0] if vals else None
    except Exception:
        return None


def surface_dependency(surface: str):
    """FastAPI dependency factory: stamp ``current_surface`` for the request's task.

    Must be async so the contextvar set persists into the endpoint (same task).
    """

    async def _set_surface() -> None:
        current_surface.set(surface)

    return _set_surface


def _stamp_surface(mapper, connection, target) -> None:  # pragma: no cover - trivial
    try:
        if getattr(target, "surface", None) is None:
            target.surface = get_surface()
    except Exception:
        pass


def register_surface_stamping() -> None:
    """Stamp ``surface`` from ``current_surface`` on insert of swap/limit/DCA rows.

    Done via a mapper event so no swap/order construction code needs to change.
    """
    try:
        from sqlalchemy import event
        from bot.models.advanced import DCAOrder, LimitOrder
        from bot.models.swap import SwapTransaction

        for model in (SwapTransaction, LimitOrder, DCAOrder):
            if not event.contains(model, "before_insert", _stamp_surface):
                event.listen(model, "before_insert", _stamp_surface)
    except Exception:
        pass


register_surface_stamping()


# ---------------- Telegram activity tracking ----------------
_ACTIVITY_INTERVAL_S = 300
_ACTIVITY_MAX_ENTRIES = 50_000
_last_activity: dict = {}


def _write_last_active(telegram_id: int) -> None:
    try:
        from bot.models.user import User
        from database.db import get_session

        with get_session() as session:
            session.query(User).filter(User.telegram_id == telegram_id).update(
                {User.last_active_at: datetime.now(timezone.utc).replace(tzinfo=None)},
                synchronize_session=False,
            )
    except Exception:
        pass


async def track_telegram_activity(update: Any, context: Any) -> None:
    """PTB group -1 handler: stamp the surface contextvar and bump users.last_active_at.

    Throttled to once per 5 minutes per Telegram user; the DB write runs in a thread and is
    fire-and-forget. Never raises and never stops the update.
    """
    try:
        current_surface.set("telegram_bot")
        tg_user = getattr(update, "effective_user", None)
        if tg_user is None:
            return
        import asyncio
        import time

        now = time.monotonic()
        last = _last_activity.get(tg_user.id)
        if last is not None and now - last < _ACTIVITY_INTERVAL_S:
            return
        if len(_last_activity) >= _ACTIVITY_MAX_ENTRIES:
            cutoff = now - _ACTIVITY_INTERVAL_S
            for k in [k for k, v in _last_activity.items() if v < cutoff]:
                _last_activity.pop(k, None)
            if len(_last_activity) >= _ACTIVITY_MAX_ENTRIES:
                _last_activity.clear()
        _last_activity[tg_user.id] = now
        asyncio.ensure_future(asyncio.to_thread(_write_last_active, tg_user.id))
    except Exception:
        pass
