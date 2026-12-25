"""Event-loop lag sampler for the long-running monolith (python-worker, python-api).

Lag is how late the loop wakes a task that asked to sleep for a fixed time. It
stays near zero while the loop is free and rises by however long a synchronous
call held the loop, so it is the direct signal for blocking work that per-call
latency numbers can only hint at.

Costs two timer wakeups a second and a few KB. python-worker has no public URL,
so in worker mode the numbers are also published to Redis, the same way its
build fingerprint is, and python-api reports both.
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from typing import Any, Deque, Dict, Optional

from bot.config.settings import settings
from bot.utils.performance import percentile

logger = logging.getLogger(__name__)

SAMPLE_INTERVAL_SECONDS = 0.5
WINDOW_SAMPLES = 600  # ~5 minutes when the loop is healthy

# Warn when at least half of the last ~10 s of samples were late by this much.
# One long stall is not a warning: it shows up in max_ms instead.
HIGH_LAG_MS = 100.0
HIGH_LAG_SAMPLES = 20
WARNING_COOLDOWN_SECONDS = 600.0

WORKER_KEY = "service:worker:event_loop"
PUBLISH_INTERVAL_SECONDS = 60.0
PUBLISH_TTL_SECONDS = 180  # a stopped worker reads as null, not as its last value


class LoopLagMonitor:
    """Samples the lag of the event loop it was started on."""

    def __init__(self) -> None:
        self._task: Optional[asyncio.Task] = None
        self._samples: Deque[float] = deque(maxlen=WINDOW_SAMPLES)
        self._recent_high: Deque[bool] = deque(maxlen=HIGH_LAG_SAMPLES)
        self._last_warning: Optional[float] = None

    async def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._loop(), name="loop_lag_monitor")

    async def stop(self) -> None:
        if self._task is None:
            return
        self._task.cancel()
        await asyncio.gather(self._task, return_exceptions=True)
        self._task = None

    async def _loop(self) -> None:
        clock = asyncio.get_running_loop().time
        last_publish = clock()
        while True:
            before = clock()
            await asyncio.sleep(SAMPLE_INTERVAL_SECONDS)
            now = clock()
            self._record(max(0.0, now - before - SAMPLE_INTERVAL_SECONDS) * 1000, now)
            if not settings.run_telegram_bot and now - last_publish >= PUBLISH_INTERVAL_SECONDS:
                last_publish = now
                await self._publish()

    def _record(self, lag_ms: float, now: float) -> None:
        self._samples.append(lag_ms)
        self._recent_high.append(lag_ms >= HIGH_LAG_MS)
        if sum(self._recent_high) * 2 < HIGH_LAG_SAMPLES:
            return
        if self._last_warning is not None and now - self._last_warning < WARNING_COOLDOWN_SECONDS:
            return
        self._last_warning = now
        stats = self.snapshot()
        logger.warning(
            "Event loop lag is staying high: %d of the last %d samples were over %.0fms "
            "(p95=%.0fms p99=%.0fms max=%.0fms). Something is blocking the loop.",
            sum(self._recent_high),
            len(self._recent_high),
            HIGH_LAG_MS,
            stats["p95_ms"],
            stats["p99_ms"],
            stats["max_ms"],
        )

    async def _publish(self) -> None:
        try:
            from bot.utils.redis_cache import redis_cache

            await redis_cache.set(WORKER_KEY, self.snapshot(), ttl_seconds=PUBLISH_TTL_SECONDS)
        except Exception as e:  # visibility only, never worth stopping the sampler for
            logger.debug(f"Could not publish event loop lag: {e}")

    def snapshot(self) -> Dict[str, Any]:
        """This process's lag over the last ~5 minutes."""
        ordered = sorted(self._samples)
        return {
            "samples": len(ordered),
            "p95_ms": round(percentile(ordered, 95), 1),
            "p99_ms": round(percentile(ordered, 99), 1),
            "max_ms": round(ordered[-1], 1) if ordered else 0,
        }

    async def report(self) -> Dict[str, Any]:
        """This process's lag plus the worker's (null if it has not published)."""
        from bot.utils.redis_cache import redis_cache

        return {**self.snapshot(), "worker": await redis_cache.get(WORKER_KEY)}


loop_lag_monitor = LoopLagMonitor()
