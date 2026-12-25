"""Replay and live fan-out of the social event stream.

One task per process tails the table while anyone is connected and hands each
event to every subscriber, so a thousand open feeds cost one query per tick, not
a thousand. The table is the only source of truth: a replica that missed a
notification, or a client that dropped, catches up from its cursor.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from typing import AsyncIterator, Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

from bot.models.social_feed import SocialTradeEvent
from bot.services.social_feed.serialize import related_profiles, serialize_event
from bot.services.social_feed.switch import switch_now
from bot.services.social_feed.visibility import (
    HISTORY,
    VIEWER_WITHDRAWN,
    ViewerScope,
    drop_thin_momentum,
    load_viewer_scope,
    visible_events,
    within,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

TICK_SECONDS = 1.5
PAGE_SIZE = 200
MAX_REPLAY_EVENTS = 1000
QUEUE_SIZE = 500
# Bun closes a connection that is silent for 10 seconds, and api-ts sits in between.
PING_SECONDS = 8
SCOPE_REFRESH_SECONDS = 20
# The session token is checked when a stream opens. Ending it regularly makes the
# client reconnect from its cursor, which checks the token again.
MAX_CONNECTION_SECONDS = 240
MAX_STREAMS_PER_VIEWER = 5
MAX_STREAMS_PER_PROCESS = 2000


@dataclass
class Delivery:
    event: SocialTradeEvent
    payload: dict

    @property
    def seq(self) -> int:
        return int(self.event.id)


def head_cursor(session: Session) -> int:
    return int(session.query(func.max(SocialTradeEvent.id)).scalar() or 0)


def read_after(
    session: Session, cursor: int, limit: int, scope: Optional[ViewerScope] = None
) -> tuple[list[Delivery], int, bool]:
    """Consented events after ``cursor`` in order, the next cursor, and has-more.

    The tail reads for everybody and passes no ``scope``. A read for one viewer
    must pass theirs.
    """
    # Read the head first: anything committed later has a higher id and is left
    # for the next page.
    head = head_cursor(session)
    query = visible_events(session)
    if scope is not None:
        query = scope.filter(query)
    rows = (
        query.filter(SocialTradeEvent.id > cursor, SocialTradeEvent.id <= head)
        .order_by(SocialTradeEvent.id.asc())
        .limit(limit + 1)
        .all()
    )
    has_more = len(rows) > limit
    rows = rows[:limit]
    last_seen = int(rows[-1][0].id) if rows else cursor
    rows = drop_thin_momentum(session, rows)
    related = related_profiles(session, [event for event, _p, _s in rows])
    out = [Delivery(event, serialize_event(event, p, s, related)) for event, p, s in rows]
    next_cursor = last_seen if has_more else max(head, cursor)
    return out, next_cursor, has_more


def replay(viewer_id: int, cursor: Optional[int], limit: int) -> dict:
    with get_session() as session:
        scope = load_viewer_scope(session, viewer_id)
        if cursor is None:
            head = head_cursor(session)
            rows = (
                scope.filter(visible_events(session))
                .filter(SocialTradeEvent.id <= head, within(session, HISTORY))
                .order_by(SocialTradeEvent.id.desc())
                .limit(limit)
                .all()
            )
            rows = drop_thin_momentum(session, rows[::-1])
            related = related_profiles(session, [event for event, _p, _s in rows])
            items = [
                scope.redact(e, serialize_event(e, p, s, related))
                for e, p, s in rows
                if scope.allows(e)
            ]
            return {"items": items, "nextCursor": str(head), "hasMore": False}
        batch, next_cursor, has_more = read_after(session, cursor, limit, scope)
        return {
            "items": [scope.redact(d.event, d.payload) for d in batch if scope.allows(d.event)],
            "nextCursor": str(next_cursor),
            "hasMore": has_more,
        }


@dataclass(eq=False)
class Subscriber:
    viewer_id: int
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=QUEUE_SIZE))
    overflowed: bool = False
    # Set when the viewer's blocks change, so the next event is checked against them.
    scope_changed: bool = False


class TooManyStreams(Exception):
    """Raced past the check in the route."""


class SocialEventHub:
    def __init__(self) -> None:
        self._subscribers: set[Subscriber] = set()
        self._task: Optional[asyncio.Task] = None
        self._positioned = asyncio.Event()

    def has_room(self, viewer_id: int) -> bool:
        mine = sum(1 for s in self._subscribers if s.viewer_id == viewer_id)
        return mine < MAX_STREAMS_PER_VIEWER and len(self._subscribers) < MAX_STREAMS_PER_PROCESS

    async def subscribe(self, subscriber: Subscriber) -> None:
        """Register, then wait until the tail has a position.

        The order matters. A caller reads the table head only after this returns,
        so its head is at or past the tail's and no event falls between them.
        """
        if not self.has_room(subscriber.viewer_id):
            raise TooManyStreams()
        self._subscribers.add(subscriber)
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._tail())
        await asyncio.wait_for(self._positioned.wait(), timeout=PING_SECONDS)

    def unsubscribe(self, subscriber: Subscriber) -> None:
        self._subscribers.discard(subscriber)

    def scope_changed(self, *viewer_ids: int) -> None:
        """Make these viewers' streams in this process reload what they may see.

        Streams on another replica notice within ``SCOPE_REFRESH_SECONDS``.
        """
        for subscriber in self._subscribers:
            if subscriber.viewer_id in viewer_ids:
                subscriber.scope_changed = True

    async def _tail(self) -> None:
        """Runs only while someone is connected."""

        def _head() -> int:
            with get_session() as session:
                return head_cursor(session)

        def _next(cursor: int):
            with get_session() as session:
                batch, next_cursor, _more = read_after(session, cursor, PAGE_SIZE)
                session.expunge_all()
                return batch, next_cursor

        cursor: Optional[int] = None
        while self._subscribers:
            try:
                if cursor is None:
                    cursor = await run_in_db(_head)
                    self._positioned.set()
                batch, cursor = await run_in_db(_next, cursor)
                for delivery in batch:
                    for subscriber in list(self._subscribers):
                        self._offer(subscriber, delivery)
            except Exception:
                logger.exception("[social_feed] stream tail failed")
            await asyncio.sleep(TICK_SECONDS)
        self._positioned.clear()

    @staticmethod
    def _offer(subscriber: Subscriber, delivery: Delivery) -> None:
        try:
            subscriber.queue.put_nowait(delivery)
        except asyncio.QueueFull:
            subscriber.overflowed = True


hub = SocialEventHub()


def _frame(event: str, data: dict, event_id: Optional[int] = None) -> str:
    head = f"id: {event_id}\n" if event_id is not None else ""
    return f"{head}event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


async def sse_stream(viewer_id: int, cursor: Optional[int]) -> AsyncIterator[str]:
    """Catch up from ``cursor``, then follow the tail.

    The subscription starts first, so an event committed during the catch-up is
    in the replay, the queue, or both. Duplicates are dropped by sequence number.
    """

    def _scope() -> ViewerScope:
        with get_session() as session:
            return load_viewer_scope(session, viewer_id)

    def _page(after: int):
        with get_session() as session:
            batch, next_cursor, more = read_after(session, after, PAGE_SIZE, scope)
            session.expunge_all()
            return batch, next_cursor, more

    def _head() -> int:
        with get_session() as session:
            return head_cursor(session)

    subscriber = Subscriber(viewer_id=viewer_id)
    try:
        try:
            await hub.subscribe(subscriber)
        except (TooManyStreams, asyncio.TimeoutError):
            yield _frame("resync", {"reason": "busy"})
            return
        scope = await run_in_db(_scope)
        sent = await run_in_db(_head) if cursor is None else cursor
        yield _frame("ready", {"cursor": str(sent)}, sent)

        replayed, more = 0, cursor is not None
        while more:
            batch, next_cursor, more = await run_in_db(_page, sent)
            for delivery in batch:
                if scope.allows(delivery.event):
                    payload = scope.redact(delivery.event, delivery.payload)
                    yield _frame("event", payload, delivery.seq)
            sent = max(sent, next_cursor)
            replayed += len(batch)
            if more and replayed >= MAX_REPLAY_EVENTS:
                # Too far behind to be worth streaming; the client reloads.
                yield _frame("resync", {"reason": "behind"})
                return

        opened = scoped = time.monotonic()
        while time.monotonic() - opened < MAX_CONNECTION_SECONDS:
            if subscriber.overflowed:
                yield _frame("resync", {"reason": "overflow"})
                return
            try:
                delivery = await asyncio.wait_for(subscriber.queue.get(), timeout=PING_SECONDS)
            except asyncio.TimeoutError:
                yield ": ping\n\n"
                delivery = None
            if (await switch_now()).mode == "off":
                yield _frame("resync", {"reason": "off"})
                return
            # The block may have been stored by another replica just now.
            blocked = (
                delivery is not None
                and delivery.event.event_type == VIEWER_WITHDRAWN
                and delivery.event.related_user_id == viewer_id
            )
            if (
                blocked
                or subscriber.scope_changed
                or time.monotonic() - scoped > SCOPE_REFRESH_SECONDS
            ):
                subscriber.scope_changed = False
                scope = await run_in_db(_scope)
                scoped = time.monotonic()
            if delivery is None or delivery.seq <= sent:
                continue
            sent = delivery.seq
            if scope.allows(delivery.event):
                yield _frame("event", scope.redact(delivery.event, delivery.payload), sent)
        yield _frame("reconnect", {"cursor": str(sent)}, sent)
    finally:
        hub.unsubscribe(subscriber)
