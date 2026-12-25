"""Live OFAC SDN digital-currency address feed.

``ofac_list.py`` ships no addresses of its own and a ``COMPLIANCE_OFAC_LIST_PATH``
file is static, so without this nothing keeps the blocklist current. This module
pulls the community-maintained daily extraction of the OFAC SDN list's
digital-currency addresses:

    https://github.com/0xB10C/ofac-sanctioned-digital-currency-addresses

One newline-delimited file per ticker at
``.../lists/sanctioned_addresses_<TICKER>.txt``.

OFF by default (``COMPLIANCE_SDN_FEED_ENABLED``), and nothing is downloaded while
``COMPLIANCE_MODE`` is ``disabled``. When on, every process that
screens must run the loop itself: the blocklist lives in process memory. That is
why ``api/main.py`` starts it next to the RPC manager and not inside the
background-services block, which ``python-api`` turns off.

Failure behaviour (see ``docs/architecture/compliance-screening.md``):

* A list that fails to download or parse, or that suddenly shrinks by more than
  half (a truncated or tampered file), keeps its last good copy, and the loop
  retries within minutes instead of waiting for the next daily refresh. There is
  nothing to compare the first download after a process start with.
* The feed is ``degraded`` until every list has loaded once, and again when any
  list's last good copy gets too old. ``compliance_service`` fails closed on
  that in ENFORCE. One bad download alone does not degrade it.
* "Too old" is the time since OUR last good download, not the age of the data.
  The files carry no date, so if the extraction upstream stops being updated but
  still downloads, the feed looks healthy and new listings are missed.
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from typing import Dict, Optional, Set

import httpx

from bot.config.settings import settings
from bot.services.compliance.compliance_service import (
    _is_recognized_address_family,
    _normalize_address,
)

logger = logging.getLogger(__name__)

# OFAC tags each address with a currency, not a chain, so USDT is its own list: on
# 2026-12-25, 86 of its 94 entries (mostly TRON) were on no other list, while
# USDC, ARB, BSC and ETC only repeated ETH entries. Every ticker here is required
# (see ``SdnFeed.degraded``), so add one only if it brings addresses of its own.
TICKERS: tuple[str, ...] = ("ETH", "TRX", "XBT", "SOL", "USDT")

_FETCH_TIMEOUT_SECONDS = 5.0  # per network operation
_FETCH_DEADLINE_SECONDS = 20.0  # whole download of one list
_MAX_RESPONSE_BYTES = 5 * 1024 * 1024
_MAX_LIST_ENTRIES = 100_000

_RETRY_MIN_SECONDS = 60.0
_RETRY_MAX_SECONDS = 30 * 60.0
# Last good download this recent still counts as "screened against the real list".
_MAX_STALE_SECONDS = 72 * 3600.0
# A list with less than this share of its last good copy counts as a bad download.
_MIN_KEPT_SHARE = 0.5


def _parse_lines(text: str) -> Set[str]:
    """Parse address-per-line text (``#`` comments, blank lines skipped) into
    the same normalized keys ``compliance_service`` screens with.

    Uses the service's own family check, not ``ofac_list``'s narrower one, so
    Bitcoin bech32 entries are kept. Families the service cannot screen (legacy
    ``1…``/``3…`` Bitcoin) are dropped; a recipient of that shape is already
    refused as unscreenable in ENFORCE.
    """
    out: Set[str] = set()
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        token = line.split(",")[0].split()
        if token and _is_recognized_address_family(token[0]):
            out.add(_normalize_address(token[0]))
    return out


async def _fetch_ticker_text(base_url: str, ticker: str) -> Optional[str]:
    """Fetch raw list text for one ticker. Returns ``None`` on any error,
    non-200 response, or a body larger than ``_MAX_RESPONSE_BYTES``.
    """

    async def _download(url: str) -> Optional[str]:
        async with httpx.AsyncClient(timeout=_FETCH_TIMEOUT_SECONDS) as client:
            async with client.stream("GET", url) as resp:
                if resp.status_code != 200:
                    logger.warning("SDN feed %s: HTTP %s", ticker, resp.status_code)
                    return None
                body = bytearray()
                async for chunk in resp.aiter_bytes():
                    body += chunk
                    if len(body) > _MAX_RESPONSE_BYTES:
                        logger.warning("SDN feed %s: response too large, aborting", ticker)
                        return None
        return body.decode("utf-8", errors="replace")

    try:
        return await asyncio.wait_for(
            _download(base_url.format(ticker=ticker)), timeout=_FETCH_DEADLINE_SECONDS
        )
    except Exception as exc:  # network/timeout/bad URL template: never crash the loop
        logger.warning("SDN feed %s: fetch failed: %s", ticker, type(exc).__name__)
        return None


class SdnFeed:
    """Holds the last good copy of each OFAC list and publishes their union to
    the live ``compliance_service`` blocklist.
    """

    def __init__(self) -> None:
        self._sets: Dict[str, Set[str]] = {}
        self._loaded_at: Dict[str, float] = {}  # ticker -> monotonic time of last good download
        self.last_refresh_at: Optional[datetime] = None
        self.last_count: int = 0
        self.last_error: Optional[str] = None

    @property
    def interval_seconds(self) -> float:
        hours = getattr(settings, "compliance_sdn_feed_interval_hours", 24)
        return max(1, int(hours)) * 3600.0

    @property
    def degraded(self) -> bool:
        """True when the feed is on and some list was never loaded, or its last
        good download was too long ago. Says nothing about how current the data
        in that download was.
        """
        if not getattr(settings, "compliance_sdn_feed_enabled", False):
            return False
        max_age = max(_MAX_STALE_SECONDS, 2 * self.interval_seconds)
        now = time.monotonic()
        return any(
            ticker not in self._loaded_at or now - self._loaded_at[ticker] > max_age
            for ticker in TICKERS
        )

    async def refresh(self) -> int:
        """Fetch every list and publish the union of the last good copies.

        Returns the number of unique addresses published.
        """
        base_url = settings.compliance_sdn_feed_base_url
        failed: list[str] = []
        for ticker in TICKERS:
            text = await _fetch_ticker_text(base_url, ticker)
            parsed = _parse_lines(text) if text is not None else set()
            # 200 OK with no addresses is a broken page, not an empty sanctions
            # list, so it never overwrites a good copy.
            # Same for one that lost most of its addresses.
            had = len(self._sets.get(ticker, ()))
            if not parsed or len(parsed) > _MAX_LIST_ENTRIES or len(parsed) < had * _MIN_KEPT_SHARE:
                if text is not None:
                    logger.warning(
                        "SDN feed %s: rejecting list with %d addresses (last good copy: %d)",
                        ticker,
                        len(parsed),
                        had,
                    )
                failed.append(ticker)
                continue
            self._sets[ticker] = parsed
            self._loaded_at[ticker] = time.monotonic()

        merged: Set[str] = set().union(*self._sets.values())

        from bot.services.compliance.compliance_service import compliance_service

        compliance_service.set_feed_blocklist(merged)

        self.last_refresh_at = datetime.now(timezone.utc)
        self.last_count = len(merged)
        self.last_error = "fetch failed for: " + ", ".join(failed) if failed else None
        if failed:
            logger.warning(
                "SDN feed refresh: %d/%d list(s) failed (%s), using their last good copy; "
                "%d address(es) live, degraded=%s",
                len(failed),
                len(TICKERS),
                ", ".join(failed),
                len(merged),
                self.degraded,
            )
        else:
            logger.info(
                "SDN feed refresh: %d sanctioned address(es) from %d list(s)",
                len(merged),
                len(TICKERS),
            )
        return len(merged)

    def stats(self) -> dict:
        return {
            "tickers": list(TICKERS),
            "last_refresh_at": (self.last_refresh_at.isoformat() if self.last_refresh_at else None),
            "last_count": self.last_count,
            "last_error": self.last_error,
            "degraded": self.degraded,
        }


# Global instance, like the other compliance singletons.
sdn_feed = SdnFeed()


def _feed_wanted() -> bool:
    """The feed is on and something screens against it."""
    from bot.services.compliance.compliance_service import compliance_service

    return bool(getattr(settings, "compliance_sdn_feed_enabled", False)) and (
        compliance_service.enabled
    )


async def run_sdn_feed_loop() -> None:
    """Refresh now, then every ``compliance_sdn_feed_interval_hours``; after a
    failed refresh, retry on a 1 to 30 minute backoff. No-op unless
    ``compliance_sdn_feed_enabled`` and ``compliance_mode`` is not ``disabled``.
    """
    if not _feed_wanted():
        return

    retry = _RETRY_MIN_SECONDS
    while True:
        try:
            await sdn_feed.refresh()
            ok = sdn_feed.last_error is None
        except Exception as exc:  # defensive: the loop must outlive any single bug
            logger.error("SDN feed loop: unexpected error: %s", exc)
            ok = False

        if ok:
            retry = _RETRY_MIN_SECONDS
            delay = sdn_feed.interval_seconds
        else:
            delay = retry
            retry = min(retry * 2, _RETRY_MAX_SECONDS)
        await asyncio.sleep(delay)


_task: Optional[asyncio.Task] = None


def start_sdn_feed() -> None:
    """Start the refresh loop once in this process. No-op when the feed is off
    or ``compliance_mode`` is ``disabled``."""
    global _task
    if _feed_wanted() and (_task is None or _task.done()):
        _task = asyncio.create_task(run_sdn_feed_loop())


def stop_sdn_feed() -> None:
    if _task is not None:
        _task.cancel()
