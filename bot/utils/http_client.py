"""Shared HTTP client with connection pooling for faster API calls."""

import aiohttp
import logging
from typing import Any, AsyncGenerator, Callable, Dict, Tuple, TypeVar
import asyncio

logger = logging.getLogger(__name__)
T = TypeVar("T")

try:
    import orjson

    def _json_serialize(obj):
        return orjson.dumps(obj).decode()

    def _json_deserialize(s):
        return orjson.loads(s)

    HAS_ORJSON = True
except ImportError:
    import json

    _json_serialize = json.dumps
    _json_deserialize = json.loads
    HAS_ORJSON = False

# One pooled session per running event loop. An aiohttp session only works on the
# loop that created it, and signing helpers (savings, vault, morpho, polymarket)
# call into this module from a short-lived asyncio.run() loop on a worker thread.
# Sharing across loops breaks those calls, and a session created on a temporary
# loop would be unusable for every later caller. Long-lived loops keep one pool.
_sessions: Dict[asyncio.AbstractEventLoop, Tuple[AsyncGenerator, aiohttp.ClientSession]] = {}


def _new_session() -> aiohttp.ClientSession:
    # Configure aggressive connection pool
    connector = aiohttp.TCPConnector(
        limit=200,  # Max connections (increased)
        limit_per_host=50,  # Max per host (increased)
        ttl_dns_cache=600,  # DNS cache for 10 min
        keepalive_timeout=120,  # Keep connections alive longer
        enable_cleanup_closed=True,
        force_close=False,  # Reuse connections
        use_dns_cache=True,
    )

    timeout = aiohttp.ClientTimeout(
        total=20,  # Reduced total timeout
        connect=3,  # Faster connection timeout
        sock_read=15,  # Faster read timeout
    )

    return aiohttp.ClientSession(
        connector=connector,
        timeout=timeout,
        raise_for_status=False,
        json_serialize=_json_serialize if HAS_ORJSON else None,
        # Unrelated callers and users share this session, so a cookie set in one
        # response must never be replayed on someone else's request.
        cookie_jar=aiohttp.DummyCookieJar(),
    )


async def _session_scope() -> AsyncGenerator[aiohttp.ClientSession, None]:
    """Own a session for the lifetime of the running loop.

    An async generator because asyncio.run() finalizes those (shutdown_asyncgens)
    before closing the loop, which is the only hook that lets a temporary loop
    close its sockets without every caller having to remember to.
    """
    session = _new_session()
    try:
        yield session
    finally:
        await session.close()


async def get_session() -> aiohttp.ClientSession:
    """Get or create the running loop's shared session with connection pooling.

    Callers must not close it, and should pass per-request ``timeout``/``headers``.
    """
    loop = asyncio.get_running_loop()
    entry = _sessions.get(loop)
    if entry is not None and not entry[1].closed:
        return entry[1]

    # Drop loops that have ended (their sessions were closed with them).
    for stale in [known for known in list(_sessions) if known.is_closed()]:
        _sessions.pop(stale, None)

    # Runs to the yield without suspending, so concurrent tasks cannot race here.
    scope = _session_scope()
    session = await anext(scope)
    _sessions[loop] = (scope, session)
    return session


async def close_session():
    """Close the running loop's shared session (call on shutdown)."""
    entry = _sessions.pop(asyncio.get_running_loop(), None)
    if entry is not None:
        await entry[0].aclose()


async def fetch_json(url: str, **kwargs) -> dict:
    """Fetch JSON from URL using shared session."""
    session = await get_session()
    async with session.get(url, **kwargs) as response:
        return await response.json()


async def post_json(url: str, json_data: dict = None, **kwargs) -> dict:
    """POST JSON to URL using shared session."""
    session = await get_session()
    async with session.post(url, json=json_data, **kwargs) as response:
        return await response.json()


# ---------------------------------------------------------------------------
# Retry helper
# ---------------------------------------------------------------------------

# HTTP status codes that are transient and worth retrying.
_RETRYABLE_STATUSES = {429, 500, 502, 503, 504}


async def with_retry(
    fn: Callable[[], Any],
    *,
    max_attempts: int = 3,
    base_delay: float = 1.0,
    label: str = "request",
) -> Any:
    """Retry ``fn`` with exponential backoff on transient errors.

    Retries on ``ConnectionError``, ``asyncio.TimeoutError``, and HTTP
    responses whose status codes are in ``_RETRYABLE_STATUSES``.  Raises
    immediately on any other exception (e.g. 4xx validation errors).

    Usage::

        async def _do():
            async with session.post(url, json=body) as r:
                if r.status not in (200, 201):
                    raise aiohttp.ClientResponseError(
                        r.request_info, r.history, status=r.status
                    )
                return await r.json()

        data = await with_retry(_do, label="CoW quote")
    """
    last_exc: Exception = RuntimeError("no attempts made")
    for attempt in range(1, max_attempts + 1):
        try:
            return await fn()
        except aiohttp.ClientResponseError as exc:
            if exc.status not in _RETRYABLE_STATUSES or attempt == max_attempts:
                raise
            last_exc = exc
        except (ConnectionError, asyncio.TimeoutError, aiohttp.ClientConnectionError) as exc:
            if attempt == max_attempts:
                raise
            last_exc = exc

        delay = base_delay * (2 ** (attempt - 1))
        logger.warning(
            "%s failed (attempt %d/%d), retrying in %.1fs: %s",
            label,
            attempt,
            max_attempts,
            delay,
            last_exc,
        )
        await asyncio.sleep(delay)
    raise last_exc
