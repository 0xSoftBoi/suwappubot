"""Price fetching service using CoinGecko and caching."""

import asyncio
import logging

import aiohttp
from typing import Optional

from bot.utils.cache import price_cache
from bot.utils.retry import async_retry
from bot.utils.rate_limiter import api_limiter
from bot.utils.performance import track_time, MetricNames
from bot.utils.http_client import get_session as get_http_session

logger = logging.getLogger(__name__)

# Ceiling on one shared background fetch (see PriceService.get_price_within), so
# that an in-flight entry always goes away even if the rate limiter is backed up.
SHARED_FETCH_TIMEOUT = 30.0

# Token to CoinGecko ID mapping
TOKEN_TO_COINGECKO = {
    # Stablecoins
    "USDT": "tether",
    "USDC": "usd-coin",
    "DAI": "dai",
    "BUSD": "binance-usd",
    "FRAX": "frax",
    "TUSD": "true-usd",
    "LUSD": "liquity-usd",
    "PYUSD": "paypal-usd",
    "GHO": "gho",
    "USDD": "usdd",
    "USDP": "paxos-standard",
    "EURC": "euro-coin",
    "CRVUSD": "crvusd",
    "FDUSD": "first-digital-usd",
    "USDe": "ethena-usde",
    # Major tokens
    "BTC": "bitcoin",
    "ETH": "ethereum",
    "WETH": "weth",
    "WBTC": "wrapped-bitcoin",
    "BNB": "binancecoin",
    "WBNB": "wbnb",
    "MATIC": "matic-network",
    "WMATIC": "wmatic",
    "SOL": "solana",
    "ARB": "arbitrum",
    "OP": "optimism",
    # DeFi tokens
    "LINK": "chainlink",
    "UNI": "uniswap",
    "AAVE": "aave",
    "CRV": "curve-dao-token",
    # Meme tokens
    "PEPE": "pepe",
    "SHIB": "shiba-inu",
}

# Assumed to be worth exactly $1, so they are never fetched.
USD_PEGGED = ("USDT", "USDC", "DAI", "BUSD", "TUSD", "PYUSD", "USDP", "FDUSD")


class PriceService:
    """Service for fetching token prices."""

    COINGECKO_API = "https://api.coingecko.com/api/v3"

    def __init__(self):
        # One running fetch per (event loop, token); see get_price_within.
        self._inflight: dict[tuple[asyncio.AbstractEventLoop, str], asyncio.Task] = {}

    async def _get_session(self) -> aiohttp.ClientSession:
        return await get_http_session()

    async def close(self):
        # Shared session is managed by bot.utils.http_client; nothing to close here.
        pass

    async def get_price(self, token: str) -> Optional[float]:
        """Get USD price for a single token."""
        cache_key = f"price_{token.upper()}"

        # Check cache
        cached_price = await price_cache.get(cache_key)
        if cached_price is not None:
            return cached_price

        # Stablecoins - assume $1
        if token.upper() in USD_PEGGED:
            await price_cache.set(cache_key, 1.0)
            return 1.0

        # Fetch from CoinGecko
        coingecko_id = TOKEN_TO_COINGECKO.get(token.upper())
        if not coingecko_id:
            return None

        try:
            price = await self._fetch_coingecko_price(coingecko_id)
            if price:
                await price_cache.set(cache_key, price)
            return price
        except Exception:
            return None

    async def get_price_within(self, token: str, timeout: float) -> Optional[float]:
        """Like get_price, but wait at most ``timeout`` seconds, then return None.

        A plain ``wait_for(get_price(...))`` cancels the fetch when it times out,
        so while the oracle is slow the cache never fills and every caller waits
        the full timeout again. Here the fetch keeps running after the caller
        gives up and fills the cache, and callers for the same token share it.
        """
        loop = asyncio.get_running_loop()
        key = (loop, token.upper())
        task = self._inflight.get(key)
        if task is None or task.done():
            # A loop closed with a fetch still running never ran its callback.
            for stale in [k for k in self._inflight if k[0].is_closed()]:
                del self._inflight[stale]
            task = loop.create_task(self._fetch_shared(token))
            self._inflight[key] = task

            def _forget(done: asyncio.Task) -> None:
                if self._inflight.get(key) is done:
                    del self._inflight[key]

            task.add_done_callback(_forget)

        try:
            return await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        except asyncio.TimeoutError:
            return None

    async def _fetch_shared(self, token: str) -> Optional[float]:
        """get_price for a task that may outlive its callers: bounded, never raises."""
        try:
            return await asyncio.wait_for(self.get_price(token), timeout=SHARED_FETCH_TIMEOUT)
        except Exception as e:
            logger.debug("Shared price fetch for %s failed: %s", token, type(e).__name__)
            return None

    async def get_prices(self, tokens: list[str]) -> dict[str, Optional[float]]:
        """Get USD prices for multiple tokens."""
        results = {}
        tokens_to_fetch = []

        # Check cache first
        for token in tokens:
            token_upper = token.upper()
            cache_key = f"price_{token_upper}"
            cached_price = await price_cache.get(cache_key)

            if cached_price is not None:
                results[token_upper] = cached_price
            elif token_upper in USD_PEGGED:
                results[token_upper] = 1.0
                await price_cache.set(cache_key, 1.0)
            else:
                tokens_to_fetch.append(token_upper)

        # Fetch remaining from CoinGecko
        if tokens_to_fetch:
            coingecko_ids = [
                TOKEN_TO_COINGECKO.get(t) for t in tokens_to_fetch if t in TOKEN_TO_COINGECKO
            ]

            if coingecko_ids:
                fetched = await self._fetch_multiple_prices(coingecko_ids)

                # Map back to token symbols
                for token in tokens_to_fetch:
                    cg_id = TOKEN_TO_COINGECKO.get(token)
                    if cg_id and cg_id in fetched:
                        results[token] = fetched[cg_id]
                        await price_cache.set(f"price_{token}", fetched[cg_id])
                    else:
                        results[token] = None

        return results

    async def fetch_prices_by_id(self, coingecko_ids: list[str]) -> dict[str, float]:
        """USD prices keyed by CoinGecko id, uncached. Empty when the provider fails."""
        try:
            return await self._fetch_multiple_prices(coingecko_ids)
        except Exception:
            return {}

    @async_retry(max_attempts=3, delay=1.0)
    @track_time(MetricNames.API_COINGECKO)
    async def _fetch_coingecko_price(self, coingecko_id: str) -> Optional[float]:
        """Fetch price from CoinGecko."""
        # Apply rate limiting (CoinGecko free tier: 10-30 calls/min)
        await api_limiter.wait_and_acquire("coingecko")

        session = await self._get_session()

        url = f"{self.COINGECKO_API}/simple/price"
        params = {
            "ids": coingecko_id,
            "vs_currencies": "usd",
        }

        async with session.get(url, params=params) as resp:
            if resp.status == 200:
                data = await resp.json()
                return data.get(coingecko_id, {}).get("usd")
            return None

    @async_retry(max_attempts=3, delay=1.0)
    @track_time(MetricNames.API_COINGECKO)
    async def _fetch_multiple_prices(self, coingecko_ids: list[str]) -> dict[str, float]:
        """Fetch multiple prices from CoinGecko in one call."""
        # Apply rate limiting
        await api_limiter.wait_and_acquire("coingecko")

        session = await self._get_session()

        url = f"{self.COINGECKO_API}/simple/price"
        params = {
            "ids": ",".join(coingecko_ids),
            "vs_currencies": "usd",
        }

        async with session.get(url, params=params) as resp:
            if resp.status == 200:
                data = await resp.json()
                return {
                    cg_id: info.get("usd")
                    for cg_id, info in data.items()
                    if info.get("usd") is not None
                }
            return {}

    async def get_token_change_24h(self, token: str) -> Optional[float]:
        """Get 24h price change percentage for a token."""
        coingecko_id = TOKEN_TO_COINGECKO.get(token.upper())
        if not coingecko_id:
            return None

        cache_key = f"change_24h_{token.upper()}"
        cached = await price_cache.get(cache_key)
        if cached is not None:
            return cached

        try:
            session = await self._get_session()

            url = f"{self.COINGECKO_API}/simple/price"
            params = {
                "ids": coingecko_id,
                "vs_currencies": "usd",
                "include_24hr_change": "true",
            }

            async with session.get(url, params=params) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    change = data.get(coingecko_id, {}).get("usd_24h_change")
                    if change is not None:
                        await price_cache.set(cache_key, change, ttl=300)  # 5 min cache
                    return change
            return None
        except Exception:
            return None


# Global instance
price_service = PriceService()
