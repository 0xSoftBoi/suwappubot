"""Turns social events into inbox rows, then delivers some of them outside the app.

Two steps, each safe to run in several processes at once:

* Fan-out reads the event stream from a saved cursor and writes one row per
  person and trade. The unique (user, root) key makes repeats harmless.
* Delivery leases a row, checks everything again (still shared, still followed,
  not muted, not quiet, under the cap), records the attempt, and only then sends.

An attempt is stored before the message goes out. If the outcome is unknown, or a
worker dies in between, the alert is not sent again on any channel: a missed
alert is still in the inbox, a repeated one cannot be taken back.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import partial
from typing import Any, Awaitable, Callable, Optional, Union

import httpx
from sqlalchemy import exists, func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Query, Session
from telegram import Bot, LinkPreviewOptions
from telegram.error import (
    BadRequest,
    ChatMigrated,
    Conflict,
    EndPointNotFound,
    Forbidden,
    InvalidToken,
    NetworkError,
    RetryAfter,
)

from bot.config.settings import settings
from bot.models.social_feed import SocialFollow, SocialTradeEvent
from bot.models.social_notifications import (
    SocialNotification,
    SocialNotificationAttempt,
    SocialNotificationCursor,
    SocialNotificationSettings,
    SocialTokenFollow,
)
from bot.models.user import User
from bot.services.push_service import PushOutcome, send_push
from bot.services.social_feed.feed import find_visible_root, visible_cards
from bot.services.social_feed.notification_messages import (
    AlertMessage,
    card_message,
    digest_message,
)
from bot.services.social_feed.notifications import (
    DIGEST,
    PUSH,
    TELEGRAM,
    chosen_channels,
    follow_reason,
    in_quiet_hours,
    insert_ignore,
    lock_settings,
    shown_amount,
    token_follows,
    trader_follows,
)
from bot.services.social_feed.stream import head_cursor
from bot.services.social_feed.switch import current_switch, read_switch
from bot.services.social_feed.visibility import (
    ROOT_TYPES,
    TOKEN_MOMENTUM,
    drop_thin_momentum,
    load_viewer_scopes,
    visible_events,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 3
EVENT_BATCH = 100
FOLLOWER_BATCH = 500
CLAIM_BATCH = 20
SEND_CONCURRENCY = 10
# Telegram allows a bot about 30 messages a second in total. A full batch takes at
# least this long, and a pass ends after a while so fan-out keeps running.
BATCH_SECONDS = 1.0
MAX_PER_PASS = 400
CURSOR_NAME = "fanout"

# Measured from the trade itself. After downtime, older trades are skipped.
FRESH_FOR = timedelta(minutes=15)
LEASE = timedelta(seconds=90)
SEND_TIMEOUT_SECONDS = 20  # Must stay well below LEASE.
MAX_ATTEMPTS = 4
RETRY_DELAY = timedelta(seconds=15)

CAP_WINDOW = timedelta(hours=1)
# One trader's further trades within the hour stay on the feed but alert nobody, so
# a burst can't fill an inbox or use up a follower's own hourly limit.
MAX_ALERTS_PER_TRADER = 5
DIGEST_AFTER = timedelta(minutes=30)
DIGEST_MAX_AGE = timedelta(hours=3)
DIGEST_RETRY = timedelta(minutes=5)
PAUSED_RETRY = timedelta(minutes=1)
KEEP_FOR = timedelta(days=30)
PRUNE_EVERY_SECONDS = 3600

PushSender = Callable[..., Awaitable[PushOutcome]]


@dataclass(frozen=True)
class Outcome:
    status: str  # sent | failed | unknown
    error_code: Optional[str] = None
    retryable: bool = False
    retry_after: Optional[timedelta] = None


@dataclass(frozen=True)
class Outgoing:
    """Everything a send needs, so no session is open while it runs."""

    attempt_id: int
    channel: str
    address: Union[int, str]
    message: AlertMessage


def _log_failure(step: str, exc: Exception) -> None:
    # A database error's text lists the row's values, which include user ids.
    trace = None if isinstance(exc, SQLAlchemyError) else exc
    logger.error("[social_notify] %s failed: %s", step, type(exc).__name__, exc_info=trace)


def _never_sent(exc: BaseException) -> bool:
    """The request did not leave this process, so Telegram cannot have acted on it."""
    return isinstance(exc.__cause__, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))


async def send_telegram(bot: Any, chat_id: Union[int, str], message: AlertMessage) -> Outcome:
    try:
        await bot.send_message(
            chat_id=chat_id,
            text=message.telegram_html,
            parse_mode="HTML",
            reply_markup=message.keyboard,
            link_preview_options=LinkPreviewOptions(is_disabled=True),
        )
    except RetryAfter as exc:
        wait = exc.retry_after
        delay = wait if isinstance(wait, timedelta) else timedelta(seconds=float(wait))
        return Outcome("failed", "RetryAfter", retryable=True, retry_after=delay)
    except (Forbidden, BadRequest, ChatMigrated, Conflict, EndPointNotFound, InvalidToken) as exc:
        return Outcome("failed", type(exc).__name__)  # Telegram answered and refused.
    except NetworkError as exc:  # Also TimedOut.
        if _never_sent(exc):
            return Outcome("failed", type(exc).__name__, retryable=True)
        return Outcome("unknown", type(exc).__name__)
    return Outcome("sent")


class SocialNotifier:
    def __init__(self, interval_seconds: float = INTERVAL_SECONDS, push: PushSender = send_push):
        self._interval = interval_seconds
        self._push = push
        self._bot: Any = None
        self._running = False
        self._task: Optional[asyncio.Task] = None
        self._last_prune = 0.0

    # -- lifecycle ---------------------------------------------------------

    async def start(self, bot: Any = None) -> None:
        if self._running or not (
            settings.SOCIAL_FEED_ENABLED and settings.SOCIAL_NOTIFICATIONS_ENABLED
        ):
            return
        self._bot = bot or self._send_only_bot()
        self._running = True
        self._task = asyncio.create_task(self._loop())
        logger.info(
            "Social notifier started (interval=%ss, telegram=%s)",
            self._interval,
            self._bot is not None,
        )

    def _send_only_bot(self) -> Optional[Bot]:
        """python-worker runs without the Telegram application, but may still send.

        This never polls or sets a webhook, so it does not compete for updates.
        Button presses arrive at python-api.
        """
        if not settings.telegram_bot_token or settings.telegram_bot_token == "123456789:ABCDEF":
            return None
        try:
            return Bot(settings.telegram_bot_token)
        except InvalidToken:
            logger.warning("[social_notify] Telegram token is not usable; skipping that channel")
            return None

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _loop(self) -> None:
        from bot.utils.redis_cache import redis_cache

        while self._running:
            try:
                await redis_cache.set(
                    "service:social_notifier:heartbeat", time.time(), ttl_seconds=90
                )
            except Exception as exc:
                logger.warning("[social_notify] heartbeat write failed: %s", type(exc).__name__)
            try:
                counts = await self.run_once()
                if any(counts.values()):
                    logger.info("[social_notify] %s", counts)
            except Exception as exc:
                _log_failure("pass", exc)
            await asyncio.sleep(self._interval)

    async def run_once(self) -> dict[str, int]:
        """One pass. A failing step does not stop the ones after it."""
        counts: dict[str, int] = {}
        if (await run_in_db(current_switch)).mode == "off":
            # What builds up meanwhile is too old to send by the time it is back on,
            # unless the pause was short.
            return counts
        for name, step in (
            ("recovered", self.recover),
            ("queued", self.fan_out),
            ("digests", self.build_digests),
        ):
            try:
                counts[name] = await run_in_db(step)
            except Exception as exc:
                _log_failure(name, exc)
        counts["handled"] = await self.deliver()
        if time.monotonic() - self._last_prune > PRUNE_EVERY_SECONDS:
            self._last_prune = time.monotonic()
            await run_in_db(self.prune)
        return counts

    # -- fan-out -----------------------------------------------------------

    def fan_out(self) -> int:
        now = datetime.utcnow()
        with get_session() as session:
            cursor = session.get(SocialNotificationCursor, CURSOR_NAME)
            if cursor is None:
                # First run: start from now, not from the beginning of the stream.
                insert_ignore(
                    session,
                    SocialNotificationCursor,
                    [
                        {
                            "name": CURSOR_NAME,
                            "last_event_id": head_cursor(session),
                            "updated_at": now,
                        }
                    ],
                )
                return 0
            # Head first: whatever commits later has a higher id and waits.
            head = head_cursor(session)
            rows = (
                visible_events(session)
                .filter(
                    SocialTradeEvent.id > cursor.last_event_id,
                    SocialTradeEvent.id <= head,
                    SocialTradeEvent.event_type.in_(ROOT_TYPES),
                    SocialTradeEvent.occurred_at >= now - FRESH_FOR,
                )
                .order_by(SocialTradeEvent.id.asc())
                .limit(EVENT_BATCH)
                .all()
            )
            done = int(rows[-1][0].id) if len(rows) == EVENT_BATCH else head
            rows = drop_thin_momentum(session, rows)
            rows = [row for row in rows if not self._is_burst(session, row[0])]

        queued = 0
        for event, _profile, preference in rows:
            if event.actor_user_id is not None:
                queued += self._queue_for(
                    event, "trader", SocialFollow.id, partial(trader_follows, event=event)
                )
            interested = partial(token_follows, event=event, amount=shown_amount(event, preference))
            queued += self._queue_for(event, "token", SocialTokenFollow.id, interested)
        if done > cursor.last_event_id:
            # Saved last. A crash before this line repeats the batch, and the
            # unique key drops what was already queued.
            with get_session() as session:
                session.query(SocialNotificationCursor).filter(
                    SocialNotificationCursor.name == CURSOR_NAME,
                    SocialNotificationCursor.last_event_id < done,
                ).update({"last_event_id": done, "updated_at": now}, synchronize_session=False)
        return queued

    @staticmethod
    def _is_burst(session: Session, event: SocialTradeEvent) -> bool:
        if event.actor_user_id is None:
            return False
        earlier = (
            session.query(func.count(SocialTradeEvent.id))
            .filter(
                SocialTradeEvent.actor_user_id == event.actor_user_id,
                SocialTradeEvent.id < event.id,
                SocialTradeEvent.event_type.in_(ROOT_TYPES),
                SocialTradeEvent.published_at > event.published_at - CAP_WINDOW,
            )
            .scalar()
        )
        return int(earlier or 0) >= MAX_ALERTS_PER_TRADER

    def _queue_for(
        self,
        event: SocialTradeEvent,
        reason: str,
        id_column: Any,
        followers: Callable[[Session], Query],
    ) -> int:
        """Write one row per matching follower, a batch and a transaction at a time."""
        queued, after = 0, 0
        while True:
            with get_session() as session:
                batch = (
                    followers(session)
                    .filter(id_column > after)
                    .order_by(id_column.asc())
                    .limit(FOLLOWER_BATCH)
                    .all()
                )
                if not batch:
                    return queued
                after = int(batch[-1][0])
                user_ids = [user_id for _follow_id, user_id in batch]
                scopes = load_viewer_scopes(session, user_ids)
                external = {
                    user_id
                    for (user_id,) in session.query(SocialNotificationSettings.user_id).filter(
                        SocialNotificationSettings.user_id.in_(user_ids),
                        SocialNotificationSettings.channels != "",
                    )
                }
                now = datetime.utcnow()
                queued += insert_ignore(
                    session,
                    SocialNotification,
                    [
                        {
                            "notification_id": str(uuid.uuid4()),
                            "user_id": user_id,
                            "kind": "momentum" if event.event_type == TOKEN_MOMENTUM else "trade",
                            "root_id": event.root_id,
                            "reason": reason,
                            "state": "pending" if user_id in external else "in_app",
                            "suppressed_reason": None if user_id in external else "in_app_only",
                            "next_attempt_at": now,
                            "published_at": event.published_at,
                            "created_at": now,
                        }
                        for user_id in user_ids
                        if scopes[user_id].allows(event)
                    ],
                )
            if len(batch) < FOLLOWER_BATCH:
                return queued

    # -- delivery ----------------------------------------------------------

    def recover(self) -> int:
        """Take back rows whose worker stopped.

        With no attempt in flight nothing was sent, so the row goes back in the
        queue. Otherwise the message may be on someone's phone already.
        """
        now = datetime.utcnow()
        sending = exists().where(
            SocialNotificationAttempt.notification_id == SocialNotification.id,
            SocialNotificationAttempt.state == "sending",
        )
        with get_session() as session:
            rows = (
                session.query(SocialNotification, sending)
                .filter(SocialNotification.state == "claimed", SocialNotification.lease_until < now)
                .with_for_update(of=SocialNotification, skip_locked=True)
                .limit(CLAIM_BATCH * 5)
                .all()
            )
            for note, in_flight in rows:
                if not in_flight:
                    note.state, note.lease_token, note.lease_until = "pending", None, None
                    continue
                # The lease token stays, so a worker that was only slow can still
                # record what really happened.
                note.state = "unknown"
                session.query(SocialNotificationAttempt).filter_by(
                    notification_id=note.id, state="sending"
                ).update(
                    {"state": "unknown", "error_code": "worker_lost", "finished_at": now},
                    synchronize_session=False,
                )
            return len(rows)

    def claim(self) -> tuple[str, list[int]]:
        now = datetime.utcnow()
        lease = str(uuid.uuid4())
        with get_session() as session:
            rows = (
                session.query(SocialNotification)
                .filter(
                    SocialNotification.state == "pending", SocialNotification.next_attempt_at <= now
                )
                .order_by(SocialNotification.next_attempt_at.asc(), SocialNotification.id.asc())
                .limit(CLAIM_BATCH)
                .with_for_update(skip_locked=True)
                .all()
            )
            for note in rows:
                note.state, note.lease_token, note.lease_until = "claimed", lease, now + LEASE
            return lease, [int(note.id) for note in rows]

    async def deliver(self) -> int:
        """Work through the queue. Returns how many rows were settled or put back."""
        gate = asyncio.Semaphore(SEND_CONCURRENCY)

        async def one(note_id: int, lease: str) -> None:
            async with gate:
                try:
                    await self._deliver_one(note_id, lease)
                except Exception as exc:
                    _log_failure("delivery", exc)  # The lease runs out and recover() decides.

        handled = 0
        while handled < MAX_PER_PASS:
            lease, ids = await run_in_db(self.claim)
            full = len(ids) == CLAIM_BATCH
            await asyncio.gather(
                asyncio.sleep(BATCH_SECONDS if full else 0),
                *(one(note_id, lease) for note_id in ids),
            )
            handled += len(ids)
            if not full:
                break
        return handled

    async def _deliver_one(self, note_id: int, lease: str) -> None:
        tried: set[str] = set()
        while True:
            outgoing = await run_in_db(self.begin_attempt, note_id, lease, tried)
            if outgoing is None:
                return
            tried.add(outgoing.channel)
            outcome = await self._send(outgoing)
            await run_in_db(self.finish_attempt, note_id, lease, outgoing.attempt_id, outcome)
            if outcome.status != "failed":
                return

    async def _send(self, outgoing: Outgoing) -> Outcome:
        message = outgoing.message
        try:
            if outgoing.channel == TELEGRAM:
                send = send_telegram(self._bot, outgoing.address, message)
                return await asyncio.wait_for(send, SEND_TIMEOUT_SECONDS)
            result = await asyncio.wait_for(
                self._push(outgoing.address, message.title, message.body, data=message.data),
                SEND_TIMEOUT_SECONDS,
            )
            return Outcome(result.status, result.error_code, result.retryable)
        except Exception as exc:
            # Anything unforeseen may have happened after the message left.
            return Outcome("unknown", type(exc).__name__[:40])

    def begin_attempt(self, note_id: int, lease: str, tried: set[str]) -> Optional[Outgoing]:
        """Check everything again and record the attempt, or settle the row.

        The settings row is locked while the cap is counted and the attempt is
        written, so two workers cannot both take a person's last slot.
        """
        now = datetime.utcnow()
        with get_session() as session:
            note = (
                session.query(SocialNotification)
                .filter_by(id=note_id, lease_token=lease, state="claimed")
                .with_for_update()
                .first()
            )
            if note is None:
                return None  # The lease ran out and someone else has the row.
            if read_switch(session).mode == "off":
                # Turned off in the middle of a pass. The row waits; by the time the
                # feed is back it is sent, or kept in the app if it is too old.
                note.state, note.next_attempt_at = "pending", now + PAUSED_RETRY
                note.lease_token = note.lease_until = None
                return None
            note.lease_until = now + LEASE

            def keep_in_app(reason: str) -> None:
                note.state, note.suppressed_reason = "in_app", reason
                note.lease_token = note.lease_until = None

            person = lock_settings(session, note.user_id)
            user = session.get(User, note.user_id)
            chosen = chosen_channels(person)
            if user is None or user.notifications_enabled is False:
                return keep_in_app("notifications_off")
            if not chosen:
                return keep_in_app("in_app_only")
            if note.read_at is not None:
                return keep_in_app("already_read")

            if note.kind == DIGEST:
                message, reason = self._digest_content(session, note, now)
            else:
                message, reason = self._trade_content(session, note, now)
            if message is None:
                return keep_in_app(reason or "not_visible")
            if in_quiet_hours(person, now):
                return keep_in_app("quiet_hours")

            past = session.query(SocialNotificationAttempt).filter_by(notification_id=note.id).all()
            refused = {a.channel for a in past if a.state == "failed" and not a.retryable}
            addresses: dict[str, Any] = {
                TELEGRAM: user.telegram_id if self._bot is not None else None,
                PUSH: user.push_token,
            }
            reachable = [name for name in chosen if addresses[name] and name not in refused]
            channel = next((name for name in reachable if name not in tried), None)
            if channel is None or len(past) >= MAX_ATTEMPTS:
                if not past:
                    return keep_in_app("unreachable")
                if reachable and len(past) < MAX_ATTEMPTS:
                    # Every channel is only busy. finish_attempt() set the time.
                    note.state = "pending"
                else:
                    note.state = "failed"
                note.lease_token = note.lease_until = None
                return None

            used = (
                session.query(func.count(SocialNotificationAttempt.id))
                .filter(
                    SocialNotificationAttempt.user_id == note.user_id,
                    SocialNotificationAttempt.started_at > now - CAP_WINDOW,
                    SocialNotificationAttempt.state.in_(["sending", "sent", "unknown"]),
                )
                .scalar()
            )
            if int(used or 0) >= person.hourly_cap:
                if note.kind == DIGEST:
                    note.state, note.next_attempt_at = "pending", now + DIGEST_RETRY
                    note.lease_token = note.lease_until = None
                    return None
                keep_in_app("hourly_cap")
                if person.over_cap == DIGEST:
                    note.state = "digest"
                return None

            attempt = SocialNotificationAttempt(
                notification_id=note.id,
                user_id=note.user_id,
                channel=channel,
                state="sending",
                started_at=now,
            )
            session.add(attempt)
            session.flush()
            return Outgoing(int(attempt.id), channel, addresses[channel], message)

    def _trade_content(
        self, session: Session, note: SocialNotification, now: datetime
    ) -> tuple[Optional[AlertMessage], Optional[str]]:
        row = find_visible_root(session, note.user_id, note.root_id)
        if row is None:
            return None, "not_visible"
        event, _profile, preference = row
        if event.occurred_at < now - FRESH_FOR:
            return None, "stale"
        reason = follow_reason(session, note.user_id, event, preference)
        if reason is None:
            return None, "unfollowed"
        note.reason = reason
        card = visible_cards(session, note.user_id, [note.root_id]).get(note.root_id)
        if card is None:
            return None, "not_visible"
        return card_message(note.notification_id, reason, card), None

    def _digest_content(
        self, session: Session, note: SocialNotification, now: datetime
    ) -> tuple[Optional[AlertMessage], Optional[str]]:
        if note.created_at < now - DIGEST_MAX_AGE:
            return None, "stale"
        members = (
            session.query(SocialNotification.root_id)
            .filter(
                SocialNotification.digest_id == note.notification_id,
                SocialNotification.read_at.is_(None),
            )
            .all()
        )
        count = len(visible_cards(session, note.user_id, [root for (root,) in members]))
        if not count:
            return None, "not_visible"
        return digest_message(note.notification_id, count), None

    def finish_attempt(self, note_id: int, lease: str, attempt_id: int, outcome: Outcome) -> None:
        now = datetime.utcnow()
        with get_session() as session:
            attempt = session.get(SocialNotificationAttempt, attempt_id)
            note = (
                session.query(SocialNotification)
                .filter_by(id=note_id, lease_token=lease)
                .with_for_update()
                .first()
            )
            if attempt is None or note is None:
                return
            attempt.state, attempt.error_code = outcome.status, outcome.error_code
            attempt.retryable, attempt.finished_at = outcome.retryable, now
            if outcome.status == "failed":
                # begin_attempt() picks the next channel or settles the row.
                note.next_attempt_at = now + max(outcome.retry_after or RETRY_DELAY, RETRY_DELAY)
                return
            note.state, note.channel = outcome.status, attempt.channel
            note.lease_token = note.lease_until = None
            if outcome.status == "sent":
                note.sent_at = now
            if outcome.status == "sent" and note.kind != DIGEST:
                note.latency_ms = int((now - note.published_at).total_seconds() * 1000)

    # -- digests and upkeep ------------------------------------------------

    def build_digests(self) -> int:
        """Turn alerts held back by the cap into one summary per person."""
        now = datetime.utcnow()
        with get_session() as session:
            due = [
                user_id
                for (user_id,) in session.query(SocialNotification.user_id)
                .filter(SocialNotification.state == DIGEST)
                .group_by(SocialNotification.user_id)
                .having(func.min(SocialNotification.created_at) <= now - DIGEST_AFTER)
                .limit(FOLLOWER_BATCH)
            ]
        built = 0
        for user_id in due:
            with get_session() as session:
                lock_settings(session, user_id)
                members = (
                    session.query(SocialNotification)
                    .filter_by(user_id=user_id, state=DIGEST)
                    .with_for_update()
                    .all()
                )
                if not members:
                    continue  # Another worker made this one.
                digest_id = str(uuid.uuid4())
                for member in members:
                    member.state, member.digest_id = "in_app", digest_id
                session.add(
                    SocialNotification(
                        notification_id=digest_id,
                        root_id=digest_id,
                        user_id=user_id,
                        kind=DIGEST,
                        reason=DIGEST,
                        state="pending",
                        next_attempt_at=now,
                        published_at=now,
                        created_at=now,
                    )
                )
                built += 1
        return built

    def prune(self) -> int:
        """Drop alerts past ``KEEP_FOR``. The trades stay in the event stream."""
        try:
            with get_session() as session:
                old = [
                    row_id
                    for (row_id,) in session.query(SocialNotification.id)
                    .filter(SocialNotification.created_at < datetime.utcnow() - KEEP_FOR)
                    .order_by(SocialNotification.created_at.asc())
                    .limit(5000)
                ]
                if old:
                    for model, column in (
                        (SocialNotificationAttempt, SocialNotificationAttempt.notification_id),
                        (SocialNotification, SocialNotification.id),
                    ):
                        session.query(model).filter(column.in_(old)).delete(
                            synchronize_session=False
                        )
                return len(old)
        except Exception as exc:
            _log_failure("prune", exc)
            return 0


social_notifier = SocialNotifier()
