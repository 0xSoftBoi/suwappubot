"""Paper copies for people who follow a trader in ``paper`` mode.

Simulated money only. ``paper.paper_copy`` checks everything about one copy again:
still shared, not blocked, not stale, warnings, daily limit. This module only finds
who asked for one.

Trades are claimed by moving a cursor before they are copied, so two processes do
not price the same copy twice. If one stops in between, those copies are missed.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.models.social_feed import SocialFollow, SocialTradeEvent
from bot.models.social_notifications import SocialFollowPreference, SocialNotificationCursor
from bot.services.social_feed.actions import actions_paused
from bot.services.social_feed.notifications import PAPER, insert_ignore
from bot.services.social_feed.paper import ReadRisk, paper_copy
from bot.services.social_feed.stream import head_cursor
from bot.services.social_feed.visibility import TRADE_TYPES, visible_events
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 10
CURSOR_NAME = "paper_follow"
EVENT_BATCH = 50
# Every copy asks price sources that live quotes use too.
CONCURRENCY = 2
MAX_COPIES_PER_PASS = 100
FRESH_FOR = timedelta(minutes=15)


def claim_copies(now: datetime) -> list[tuple[int, str]]:
    """(viewer id, event id) of the copies due since the last pass, now taken."""
    with get_session() as session:
        if actions_paused(session):
            return []
        row = (
            session.query(SocialNotificationCursor)
            .filter_by(name=CURSOR_NAME)
            .with_for_update(skip_locked=True)
            .first()
        )
        if row is None:
            # The first run starts from now. A row held by another process is
            # also left alone here.
            start = {
                "name": CURSOR_NAME,
                "last_event_id": head_cursor(session),
                "updated_at": now,
            }
            insert_ignore(session, SocialNotificationCursor, [start])
            return []
        head = head_cursor(session)
        events = (
            visible_events(session)
            .filter(
                SocialTradeEvent.id > row.last_event_id,
                SocialTradeEvent.id <= head,
                SocialTradeEvent.event_type.in_(TRADE_TYPES),
                SocialTradeEvent.occurred_at >= now - FRESH_FOR,
            )
            .order_by(SocialTradeEvent.id.asc())
            .limit(EVENT_BATCH)
            .all()
        )
        due: list[tuple[int, str]] = []
        taken = int(row.last_event_id)
        for event, _profile, _preference in events:
            followers = _paper_followers(session, event)
            if due and len(due) + len(followers) > MAX_COPIES_PER_PASS:
                break
            due += [(viewer_id, event.event_id) for viewer_id in followers]
            taken = int(event.id)
        else:
            if len(events) < EVENT_BATCH:
                taken = head
        row.last_event_id, row.updated_at = taken, now
        return due[:MAX_COPIES_PER_PASS]


def _paper_followers(session: Session, event: SocialTradeEvent) -> list[int]:
    rows = (
        session.query(SocialFollow.follower_id)
        .join(SocialFollowPreference, SocialFollowPreference.follow_id == SocialFollow.id)
        .filter(
            SocialFollow.trader_user_id == event.actor_user_id,
            SocialFollow.follower_id != event.actor_user_id,
            SocialFollowPreference.mode == PAPER,
            # Choosing it does not copy what the trader already did.
            SocialFollowPreference.updated_at <= event.published_at,
        )
        .order_by(SocialFollow.id.asc())
        .limit(MAX_COPIES_PER_PASS)
    )
    return [row[0] for row in rows]


class SocialPaperFollower:
    def __init__(self, interval_seconds: int = INTERVAL_SECONDS):
        self._interval = interval_seconds
        self._read_risk: Optional[ReadRisk] = None
        self._task: Optional[asyncio.Task] = None

    async def start(self, read_risk: ReadRisk) -> None:
        if self._task is not None or not (
            settings.SOCIAL_FEED_ENABLED
            and settings.SOCIAL_PAPER_TRADING_ENABLED
            and settings.SOCIAL_NOTIFICATIONS_ENABLED  # Where the mode is chosen.
        ):
            return
        self._read_risk = read_risk
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _loop(self) -> None:
        while True:
            try:
                filled = await self.run_once()
                if filled:
                    logger.info("[social_paper] %s follow copies filled", filled)
            except Exception as exc:
                # Database errors list row values, so only the type is logged.
                logger.error("[social_paper] follow pass failed: %s", type(exc).__name__)
            await asyncio.sleep(self._interval)

    async def run_once(self) -> int:
        gate = asyncio.Semaphore(CONCURRENCY)
        read_risk = self._read_risk
        assert read_risk is not None

        async def one(viewer_id: int, event_id: str) -> bool:
            async with gate:
                try:
                    result = await paper_copy(viewer_id, event_id, read_risk=read_risk)
                except Exception as exc:
                    logger.error("[social_paper] follow copy failed: %s", type(exc).__name__)
                    return False
                return result["status"] == "filled"

        due = await run_in_db(claim_copies, datetime.utcnow())
        return sum(await asyncio.gather(*(one(*item) for item in due)))


social_paper_follower = SocialPaperFollower()
