"""Live OFAC SDN digital-currency feed: fetch, merge into the compliance
blocklist, fail-open on a single list's failure, comment/blank-line parsing,
and disabled-flag no-op for the background loop.
"""

import importlib
import os

os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test-token")
os.environ.setdefault("ENCRYPTION_KEY", "test-encryption-key")
os.environ.setdefault("DATABASE_URL", "sqlite:///test.db")

import pytest  # noqa: E402

from bot.config.settings import settings  # noqa: E402
from bot.services.compliance.compliance_service import AddressComplianceService  # noqa: E402

# NB: the package __init__ re-exports a singleton named `sdn_feed`, which
# SHADOWS the submodule of the same name (same gotcha documented in
# test_compliance_tron.py for `compliance_service`) — go through importlib to
# get the actual module so we can monkeypatch its module-level fetch helper.
sdn_feed_module = importlib.import_module("bot.services.compliance.sdn_feed")
compliance_service_module = importlib.import_module("bot.services.compliance.compliance_service")

CLEAN_ETH = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
CLEAN_TRX_HEX = "0x4444444444444444444444444444444444444444"


@pytest.fixture()
def feed(monkeypatch):
    """A fresh SdnFeed wired to a fresh (enforce-mode) compliance service."""
    monkeypatch.setattr(settings, "compliance_mode", "enforce", raising=False)
    monkeypatch.setattr(settings, "compliance_blocklist", "", raising=False)
    monkeypatch.setattr(settings, "compliance_allowlist", "", raising=False)
    monkeypatch.setattr(settings, "compliance_ofac_list_path", "", raising=False)
    service = AddressComplianceService()
    # SdnFeed.refresh() does a lazy `from ...compliance_service import
    # compliance_service` inside the method body — patching the module
    # attribute makes that lazy import resolve to our test instance.
    monkeypatch.setattr(compliance_service_module, "compliance_service", service, raising=False)
    return sdn_feed_module.SdnFeed(), service


def _filler(ticker):
    """A distinct valid EVM address per ticker (every list must be non-empty)."""
    return "0x" + format(abs(hash(ticker)) % (16**8), "08x") * 5 + "\n"


# --- parsing -----------------------------------------------------------


def test_parse_lines_handles_comments_and_blanks():
    text = "# header\n\n" + CLEAN_ETH + "\n   \n# trailing comment\nnot-an-address\n"
    parsed = sdn_feed_module._parse_lines(text)
    assert parsed == {CLEAN_ETH.lower()}


def test_parse_lines_empty_text_is_empty_set():
    assert sdn_feed_module._parse_lines("") == set()
    assert sdn_feed_module._parse_lines("# only comments\n\n") == set()


# --- refresh / merge -----------------------------------------------------


async def test_refresh_merges_into_blocklist_and_blocks_in_enforce(feed, monkeypatch):
    f, service = feed

    async def fake_fetch(base_url, ticker):
        if ticker == "TRX":
            return f"{CLEAN_TRX_HEX}\n"
        return _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", fake_fetch)
    count = await f.refresh()

    assert count == len(sdn_feed_module.TICKERS)
    assert f.last_error is None
    assert f.degraded is False
    result = service.screen(recipient=CLEAN_TRX_HEX)
    assert result.allowed is False
    assert result.blocked[0].source == "ofac"


async def test_fail_open_keeps_previous_set_on_next_fetch_failure(feed, monkeypatch):
    f, service = feed

    async def fetch_ok(base_url, ticker):
        if ticker == "ETH":
            return CLEAN_ETH + "\n"
        return _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", fetch_ok)
    count1 = await f.refresh()
    assert count1 == len(sdn_feed_module.TICKERS)
    assert f.last_error is None

    async def fetch_eth_fails(base_url, ticker):
        if ticker == "ETH":
            return None  # simulates HTTP error / timeout
        return _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", fetch_eth_fails)
    count2 = await f.refresh()

    # ETH's previously-fetched set is retained (fail-open), not dropped.
    assert count2 == len(sdn_feed_module.TICKERS)
    assert f.last_error is not None and "ETH" in f.last_error
    result = service.screen(recipient=CLEAN_ETH)
    assert result.allowed is False


async def test_all_fetches_fail_leaves_blocklist_unchanged(feed, monkeypatch):
    f, service = feed
    before = service.stats()["blocklist"]

    async def fetch_all_fail(base_url, ticker):
        return None

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", fetch_all_fail)
    count = await f.refresh()

    assert count == 0
    assert f.last_error is not None
    assert service.stats()["blocklist"] == before


# --- disabled flag = no-op for the background loop ------------------------


async def test_run_loop_noop_when_disabled(monkeypatch):
    monkeypatch.setattr(settings, "compliance_sdn_feed_enabled", False, raising=False)
    called = False

    async def fake_refresh(self):
        nonlocal called
        called = True
        return 0

    monkeypatch.setattr(sdn_feed_module.SdnFeed, "refresh", fake_refresh)
    await sdn_feed_module.run_sdn_feed_loop()

    assert called is False


# --- H2 / H1 -------------------------------------------------------------


def _enable(monkeypatch):
    monkeypatch.setattr(settings, "compliance_sdn_feed_enabled", True, raising=False)


async def test_delisted_address_is_released_on_next_refresh(feed, monkeypatch):
    f, service = feed

    async def with_addr(base_url, ticker):
        return CLEAN_ETH + "\n" if ticker == "ETH" else _filler(ticker)

    async def without_addr(base_url, ticker):
        return _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", with_addr)
    await f.refresh()
    assert service.screen(recipient=CLEAN_ETH).allowed is False

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", without_addr)
    await f.refresh()
    assert service.screen(recipient=CLEAN_ETH).allowed is True
    # reload() must keep the feed layer, not discard it
    service.reload()
    assert service.screen(recipient=_filler("ETH").strip()).allowed is False


async def test_200_with_garbage_is_rejected_and_degrades_only_once_stale(feed, monkeypatch):
    f, service = feed
    _enable(monkeypatch)

    async def good(base_url, ticker):
        return CLEAN_ETH + "\n" if ticker == "ETH" else _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", good)
    await f.refresh()
    assert f.degraded is False

    async def garbage(base_url, ticker):
        return "<html>oops</html>" if ticker == "ETH" else _filler(ticker)

    monkeypatch.setattr(sdn_feed_module, "_fetch_ticker_text", garbage)
    await f.refresh()
    assert "ETH" in f.last_error
    # The last good ETH list is kept and is still recent enough to vouch for, so
    # one bad download must not stop every swap and withdrawal in ENFORCE.
    assert service.is_sanctioned(CLEAN_ETH) is True
    assert f.degraded is False
    # Once that copy is too old, the feed is degraded and ENFORCE fails closed.
    f._loaded_at["ETH"] -= sdn_feed_module._MAX_STALE_SECONDS + 1
    assert f.degraded is True


async def test_never_succeeded_feed_is_degraded_and_fails_closed(feed, monkeypatch):
    f, service = feed
    _enable(monkeypatch)
    monkeypatch.setattr(sdn_feed_module, "sdn_feed", f)
    assert f.degraded is True
    res = service.screen(recipient="0x" + "12" * 20)
    assert res.allowed is False
    assert res.blocked[0].source == "degraded_list"


async def test_disabled_feed_is_never_degraded(feed, monkeypatch):
    f, _ = feed
    monkeypatch.setattr(settings, "compliance_sdn_feed_enabled", False, raising=False)
    assert f.degraded is False


async def test_fetch_ticker_text_bad_placeholder_returns_none():
    assert await sdn_feed_module._fetch_ticker_text("http://x/{ticker}/{other}", "ETH") is None
