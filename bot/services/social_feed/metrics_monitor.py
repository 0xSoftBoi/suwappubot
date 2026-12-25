"""Background checks for the social feed: alerts, experiment rollback, retention.

Runs in python-worker next to the publisher. State lives in ``social_metric_states``
and changes through conditional updates, so two workers send one message between
them. If the whole worker is down this cannot report it; ``/health`` watches the
publisher's heartbeat from python-api for that.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta
from functools import partial
from typing import Optional

from sqlalchemy import or_, update
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.models.social_metrics import SocialMetricState
from bot.services.social_feed import metrics
from bot.services.social_feed.metric_events import RETENTION_DAYS, delete_expired, metrics_ready
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 60
IDLE_INTERVAL_SECONDS = 3600  # with the feed off, when only old rows matter
USAGE_EVERY = timedelta(minutes=5)
# An alert that keeps flipping sends at most one message per half hour, and that
# message says how things stand by then.
MIN_NOTICE_GAP = timedelta(minutes=30)
PRUNE_KEY = "job:prune"
PRUNE_EVERY = timedelta(days=1)
PRUNE_BATCH = 5000
PRUNE_BATCHES = 20

TITLES = {
    "feed_stale": "Social feed is not updating",
    "conversion_drop": "Social feed conversion dropped",
    "safety_spike": "Social feed mutes and reports are up",
}


def _ensure(session: Session, key: str, now: datetime) -> None:
    dialect = sqlite if session.get_bind().dialect.name == "sqlite" else postgresql
    session.execute(
        dialect.insert(SocialMetricState)
        .values(key=key, active=False, since=now, notified_active=False)
        .on_conflict_do_nothing()
    )


def set_active(session: Session, key: str, active: bool, now: datetime) -> bool:
    """Record the current answer. True if it changed."""
    _ensure(session, key, now)
    state = SocialMetricState
    changed = session.execute(
        update(state)
        .where(state.key == key, state.active.isnot(active))
        .values(active=active, since=now)
    )
    session.execute(update(state).where(state.key == key).values(checked_at=now))
    return changed.rowcount == 1


def claim_notice(session: Session, key: str, now: datetime) -> bool:
    """True for exactly one caller, when the admins have not been told yet."""
    state = SocialMetricState
    claimed = session.execute(
        update(state)
        .where(
            state.key == key,
            state.active != state.notified_active,
            or_(state.notified_at.is_(None), state.notified_at <= now - MIN_NOTICE_GAP),
        )
        .values(notified_active=state.active, notified_at=now)
    )
    return claimed.rowcount == 1


def claim_job(session: Session, key: str, every: timedelta, now: datetime) -> bool:
    _ensure(session, key, now)
    state = SocialMetricState
    claimed = session.execute(
        update(state)
        .where(state.key == key, or_(state.checked_at.is_(None), state.checked_at <= now - every))
        .values(checked_at=now)
    )
    return claimed.rowcount == 1


def _describe(alert: dict) -> str:
    if alert["name"] == "feed_stale":
        seen = alert["observed"]
        if alert["detail"] == "no_heartbeat":
            return "The publisher has stopped reporting."
        return (
            f"{seen['unpublished']} finished trades are waiting, "
            f"the oldest for {seen['oldestUnpublishedSeconds'] // 60} minutes."
        )
    what = {
        "impression_to_action": "Cards leading to a trade screen",
        "action_to_quote": "Trade screens getting a quote",
    }.get(alert["detail"])
    if what:
        return (
            f"{what}: {alert['observed']:.1%} in the last {alert['window']}, "
            f"normally {alert['baseline']:.1%}."
        )
    return (
        f"{alert['observed']:g} per 1,000 card views in the last {alert['window']}, "
        f"limit {alert['threshold']:g}."
    )


def apply_alerts(session: Session, alerts: list[dict], now: datetime, can_send: bool) -> list[str]:
    """Record each alert and return the messages this process should send.

    A process without a bot must not claim a message, or nobody would send it.
    """
    messages = []
    for alert in alerts:
        key = f"alert:{alert['name']}"
        if alert["name"] == "conversion_drop":
            key += f":{alert['detail']}"
        # Too little data or a deliberate pause says nothing either way, so the last
        # answer stands.
        if alert["status"] in ("ok", "firing"):
            firing = alert["status"] == "firing"
            if set_active(session, key, firing, now):
                logger.warning("[social_metrics] %s is %s", key, "firing" if firing else "over")
            if can_send and claim_notice(session, key, now):
                title = TITLES[alert["name"]]
                messages.append(
                    f"⚠️ {title}. {_describe(alert)}"
                    if firing
                    else f"✅ Recovered: {title.lower()}."
                )
    return messages


def check_experiment(session: Session, now: datetime, can_send: bool) -> list[str]:
    """Mark the running experiment as checked, or roll it back for good."""
    result = metrics.experiment_result(session, now) if metrics_ready() else None
    if result is None:
        return []
    key = result["stateKey"]
    _ensure(session, key, now)
    state = session.get(SocialMetricState, key, populate_existing=True)
    if result["tripped"] and not state.active:
        set_active(session, key, True, now)
        logger.warning("[social_metrics] %s rolled back", key)
    elif not state.active:
        # Only checked_at moves. A rolled-back experiment never comes back by itself.
        session.execute(
            update(SocialMetricState).where(SocialMetricState.key == key).values(checked_at=now)
        )
    if can_send and claim_notice(session, key, now):
        return [
            f"⚠️ Ranking experiment {result['name']} was rolled back. "
            "Everyone has the normal ranking again."
        ]
    return []


def check_feed(
    session: Session, now: datetime, can_send: bool, publisher_age: Optional[float]
) -> list[str]:
    return apply_alerts(session, [metrics.feed_alert(session, now, publisher_age)], now, can_send)


def check_usage(session: Session, now: datetime, can_send: bool) -> list[str]:
    return apply_alerts(session, metrics.usage_alerts(session, now), now, can_send)


def _in_session(check, now: datetime, can_send: bool) -> list[str]:
    with get_session() as session:
        return check(session, now, can_send)


class SocialMetricsMonitor:
    def __init__(self, interval_seconds: int = INTERVAL_SECONDS):
        self._interval = interval_seconds
        self._running = False
        self._task: Optional[asyncio.Task] = None
        self._bot = None
        self._usage_due = datetime.min

    async def start(self, bot=None) -> None:
        # Also runs with the feed off: rows recorded earlier must still be deleted
        # on time. With the flag off that is all it does.
        if self._running:
            return
        self._running = True
        self._bot = bot
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _loop(self) -> None:
        while self._running:
            # First, so the publisher has had time to report after a restart.
            await asyncio.sleep(
                self._interval if settings.SOCIAL_FEED_ENABLED else IDLE_INTERVAL_SECONDS
            )
            await self.run_once()

    async def run_once(self) -> list[str]:
        """One pass. Returns the messages it sent."""
        messages: list[str] = []
        now = datetime.utcnow()
        if settings.SOCIAL_FEED_ENABLED:
            age = await metrics.publisher_age_seconds()
            checks = [partial(check_feed, publisher_age=age)]
            if metrics_ready() and now >= self._usage_due:
                self._usage_due = now + USAGE_EVERY
                checks += [check_usage, check_experiment]
            for check in checks:
                # Separately, so that a failure cannot lose a message that another
                # check has already marked as sent.
                try:
                    messages += await run_in_db(_in_session, check, now, self._bot is not None)
                except Exception:
                    logger.exception("[social_metrics] check failed")
        try:
            await run_in_db(prune, now)
        except Exception:
            logger.exception("[social_metrics] pruning failed")
        for message in messages:
            await self._send(message)
        return messages

    async def _send(self, message: str) -> None:
        from bot.services.support_notifier import post_admin_update

        try:
            await post_admin_update(self._bot, message)
        except Exception:
            logger.exception("[social_metrics] could not notify admins")


def prune(now: datetime) -> int:
    """Delete expired usage rows, a bounded number per pass.

    Claimed once a day. If a pass runs out of batches the claim is given back, so
    the next pass carries on instead of falling a day behind.
    """
    with get_session() as session:
        if not claim_job(session, PRUNE_KEY, PRUNE_EVERY, now):
            return 0
    deleted = 0
    for _ in range(PRUNE_BATCHES):
        with get_session() as session:
            count = delete_expired(session, now, PRUNE_BATCH)
        deleted += count
        if count < PRUNE_BATCH:
            break
    else:
        with get_session() as session:
            session.execute(
                update(SocialMetricState)
                .where(SocialMetricState.key == PRUNE_KEY)
                .values(checked_at=None)
            )
    if deleted:
        logger.info("[social_metrics] deleted %s rows older than %s days", deleted, RETENTION_DAYS)
    return deleted


social_metrics_monitor = SocialMetricsMonitor()
