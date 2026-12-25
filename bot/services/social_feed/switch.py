"""The kill switch: pause publishing, make the feed read-only, or turn it off.

It lives in the database so an operator can use it without a deploy. Web processes
cache it for a few seconds; the publisher reads it on every pass.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass
from typing import Literal, Optional

from sqlalchemy.orm import Session

from bot.models.social_safety import SocialSwitch
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

CACHE_SECONDS = 3
KEY = "feed"
Mode = Literal["on", "read_only", "off"]


@dataclass(frozen=True)
class SwitchState:
    mode: str = "on"
    publishing_paused: bool = False

    @property
    def publishes(self) -> bool:
        return self.mode == "on" and not self.publishing_paused

    def as_json(self) -> dict:
        return {"mode": self.mode, "publishingPaused": self.publishing_paused}


# Nobody may be left unable to protect themselves, so these work in every mode:
# seeing and reducing what is shared, blocks, mutes, reports, and what alerts they get.
_ALWAYS = re.compile(
    r"/webapp/social/(me/sharing|blocks|signals|reports"
    r"|notifications/(settings|traders|tokens|read-all|[0-9a-f-]{36}/read))(/|$)"
)

_lock = threading.Lock()
_cached: Optional[tuple[float, SwitchState]] = None


def read_switch(session: Session) -> SwitchState:
    row = session.get(SocialSwitch, KEY)
    return SwitchState(row.mode, bool(row.publishing_paused)) if row else SwitchState()


def current_switch() -> SwitchState:
    """The switch, at most ``CACHE_SECONDS`` old. Blocks on the database."""
    global _cached
    seen = _cached
    if seen is not None and time.monotonic() - seen[0] < CACHE_SECONDS:
        return seen[1]
    with _lock:
        if _cached is not None and time.monotonic() - _cached[0] < CACHE_SECONDS:
            return _cached[1]
        try:
            with get_session() as session:
                state = read_switch(session)
        except Exception:
            logger.exception("[social_feed] could not read the switch")
            # Unknown means off: an operator may have turned it off.
            state = _cached[1] if _cached is not None else SwitchState(mode="off")
        _cached = (time.monotonic(), state)
        return state


async def switch_now() -> SwitchState:
    """``current_switch`` for async callers. Uses no thread while the cache is warm."""
    seen = _cached
    if seen is not None and time.monotonic() - seen[0] < CACHE_SECONDS:
        return seen[1]
    return await run_in_db(current_switch)


def forget() -> None:
    """Make this process read the switch again, after changing it here."""
    global _cached
    _cached = None


def refusal(state: SwitchState, method: str, path: str) -> Optional[str]:
    """Why this request may not go ahead right now, or None if it may."""
    if state.mode == "on" or _ALWAYS.match(path) or method == "DELETE":
        return None
    if state.mode == "off":
        return "The feed is turned off for now"
    if method not in ("GET", "HEAD"):
        return "The feed is read-only for now"
    return None
