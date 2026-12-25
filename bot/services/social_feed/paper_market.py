"""Prices and costs for paper trades.

Uses the sources the app already has: DexScreener for price and liquidity, and
the public KyberSwap and Jupiter price endpoints for a real quote. A quote asked
for here has no wallet attached and never turns into a transaction.

When a real quote is available its output already contains price impact and pool
fees. When it is not, ``model_loss`` stands in and the result says so. Nothing is
guessed when the price or the liquidity is missing: the trade is refused.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime
from decimal import ROUND_DOWN, Decimal, InvalidOperation, localcontext
from typing import Optional

import aiohttp

from bot.config.tokens import TOKENS, get_token_address, get_token_decimals
from bot.services.jupiter_api import JupiterAPI
from bot.services.kyberswap_api import KYBERSWAP_NATIVE_TOKEN, KyberSwapAPI
from bot.services.market_data import DEXSCREENER_CHAIN, GECKO_NETWORK
from bot.services.social_feed.actions import REASONS, registry_symbol
from bot.utils.http_client import get_session as get_http_session
from bot.utils.money import d, from_atomic, q_usd, quantize, to_atomic
from bot.utils.rate_limiter import TokenBucket, api_limiter

logger = logging.getLogger(__name__)

PRICE_URL = "https://api.dexscreener.com/latest/dex/tokens/{address}"
PRICE_SOURCE = "dexscreener"
FETCH_TIMEOUT_SECONDS = 6
# Real trades use the same quote services and the same allowance there. A paper
# quote that finds this small share used up goes straight to the model.
_quote_share = TokenBucket(rate=1, capacity=5)
QUOTE_TIMEOUT_SECONDS = 5

UNIT_PLACES = 18
PRICE_PLACES = 18
ZERO = Decimal(0)
ONE = Decimal(1)

# Used only without a real quote: pool fee and spread, on top of the impact of
# trading against half the pool as if it held no concentrated liquidity. That
# overstates the cost in most pools, which is the safe direction for a rehearsal.
MODEL_SPREAD = Decimal("0.005")
# A quote this much better than the market price means one of the two is wrong.
MAX_QUOTE_ADVANTAGE = Decimal("0.03")

# Native coins have no pool of their own, so their wrapped token is priced.
_NATIVE = {
    "0x0000000000000000000000000000000000000000",
    "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    "0x0000000000000000000000000000000000001010",
}
_WRAPPED_NATIVE = {"bsc": "WBNB", "polygon": "WMATIC"}


class Refused(Exception):
    """A paper trade that can't go ahead. ``code`` is a key of ``REASONS``."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(REASONS[code])


@dataclass(frozen=True)
class MarketPrice:
    price: Decimal
    liquidity: Decimal
    source: str
    at: datetime


@dataclass(frozen=True)
class RouteQuote:
    """What a real route would pay out, before our fee."""

    out: Decimal
    gas_usd: Optional[Decimal]
    source: str


@dataclass(frozen=True)
class Priced:
    units: Decimal
    cash: Decimal  # spent on a buy, received from a sell, after every cost
    fill_price: Decimal
    fee: Decimal
    impact: Decimal
    network_fee: Optional[Decimal]
    basis: str  # quote | model
    quote_source: Optional[str]
    impact_rate: Decimal
    market: MarketPrice


def _positive(value) -> Optional[Decimal]:
    try:
        number = d(value)
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() and number > 0 else None


async def _fetch_pairs(address: str) -> list[dict]:
    await api_limiter.wait_and_acquire("dexscreener")
    session = await get_http_session()
    async with session.get(
        PRICE_URL.format(address=address),
        headers={"User-Agent": "suwappu-market-data/1.0"},
        timeout=aiohttp.ClientTimeout(total=FETCH_TIMEOUT_SECONDS),
    ) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status}")
        return (await resp.json()).get("pairs") or []


def _priced_address(chain: str, address: str) -> Optional[str]:
    if address.lower() in _NATIVE:
        return get_token_address(_WRAPPED_NATIVE.get(chain, "WETH"), chain)
    return address


def _same_address(a: str, b: str) -> bool:
    # Only hex addresses ignore case. Two Solana mints can differ by case alone.
    return a.lower() == b.lower() if a.startswith("0x") else a == b


async def fetch_price(chain: str, address: str) -> MarketPrice:
    """The price now, from the deepest pool on this chain. Never cached."""
    chain = chain.lower()
    chain_id = DEXSCREENER_CHAIN.get(GECKO_NETWORK.get(chain, ""))
    lookup = _priced_address(chain, address)
    if not chain_id or not lookup:
        raise Refused("price_unavailable")
    try:
        pairs = await _fetch_pairs(lookup)
    except Exception as exc:
        logger.warning("[social_paper] price lookup failed: %s", type(exc).__name__)
        raise Refused("price_unavailable") from exc

    priced = []
    for pair in pairs:
        # The same address can be another token on another chain, and priceUsd is
        # the price of the base token only.
        if (pair.get("chainId") or "").lower() != chain_id:
            continue
        if not _same_address((pair.get("baseToken") or {}).get("address") or "", lookup):
            continue
        # A pool nobody traded in for a day only has an old price.
        day = (pair.get("txns") or {}).get("h24") or {}
        if int(day.get("buys") or 0) + int(day.get("sells") or 0) == 0:
            continue
        price = _positive(pair.get("priceUsd"))
        if price is not None:
            priced.append((price, _positive((pair.get("liquidity") or {}).get("usd"))))
    if not priced:
        raise Refused("price_unavailable")
    deep = [(price, liquidity) for price, liquidity in priced if liquidity is not None]
    if not deep:
        raise Refused("liquidity_unknown")
    price, liquidity = max(deep, key=lambda pair: pair[1])
    return MarketPrice(
        price=quantize(price, PRICE_PLACES),
        liquidity=q_usd(liquidity),
        source=PRICE_SOURCE,
        at=datetime.utcnow(),
    )


def _decimals(chain: str, address: str) -> Optional[int]:
    """Decimals of a listed token. None when unknown, since a guess would misprice."""
    symbol = registry_symbol(chain, address)
    return get_token_decimals(symbol, chain) if symbol.upper() in _LISTED else None


_LISTED = frozenset(symbol.upper() for symbol in TOKENS)


async def _route_quote(
    chain: str, address: str, side: str, amount: Decimal
) -> Optional[RouteQuote]:
    chain = chain.lower()
    dollars = get_token_address("USDC", chain)
    decimals = _decimals(chain, address)
    if not dollars or decimals is None:
        return None
    dollar_decimals = get_token_decimals("USDC", chain)
    buying = side == "buy"
    raw_in = to_atomic(amount, dollar_decimals if buying else decimals)
    out_decimals = decimals if buying else dollar_decimals
    if raw_in <= 0:
        return None

    if chain == "solana":
        source, target = (dollars, address) if buying else (address, dollars)
        quote = await JupiterAPI().get_quote(source, target, str(raw_in))
        out, gas, name = quote.out_amount, None, "jupiter"
    else:
        kyber = KyberSwapAPI()
        slug = kyber.get_chain_slug(chain)
        if not kyber.is_configured or not slug:
            return None
        token = KYBERSWAP_NATIVE_TOKEN if address.lower() in _NATIVE else address
        source, target = (dollars, token) if buying else (token, dollars)
        quote = await kyber.get_quote(slug, source, target, str(raw_in))
        out, gas, name = quote.to_amount, _positive(quote.gas_usd), "kyberswap"
    received = from_atomic(out, out_decimals)
    return RouteQuote(out=received, gas_usd=gas, source=name) if received > 0 else None


async def route_quote(chain: str, address: str, side: str, amount: Decimal) -> Optional[RouteQuote]:
    """A real quote for this size, or None when there is none in time."""
    if not await _quote_share.acquire():
        return None
    try:
        return await asyncio.wait_for(
            _route_quote(chain, address, side, amount), QUOTE_TIMEOUT_SECONDS
        )
    except Exception as exc:
        logger.info("[social_paper] no route quote, using the model: %s", type(exc).__name__)
        return None


def model_loss(value_usd: Decimal, liquidity: Decimal) -> Decimal:
    """Share of the value lost to the pool, for a trade of ``value_usd``."""
    with localcontext() as ctx:
        ctx.prec = 60
        half = liquidity / 2
        return min(ONE, value_usd / (half + value_usd) + MODEL_SPREAD)


async def price_buy(
    chain: str, address: str, cash: Decimal, market: MarketPrice, fee_rate: Decimal
) -> Priced:
    """Price a buy that costs exactly ``cash``, with every cost inside it."""
    fee = q_usd(cash * fee_rate)
    swapped = cash - fee
    quote = await route_quote(chain, address, "buy", swapped)
    gas = q_usd(quote.gas_usd) if quote and quote.gas_usd is not None else None
    spent = swapped - (gas or ZERO)
    if spent <= 0:
        raise Refused("costs_exceed_amount")
    with localcontext() as ctx:
        ctx.prec = 60
        if quote:
            units = quote.out * spent / swapped
        else:
            units = spent * (ONE - model_loss(spent, market.liquidity)) / market.price
        units = units.quantize(ONE.scaleb(-UNIT_PLACES), rounding=ROUND_DOWN)
        if units <= 0:
            raise Refused("costs_exceed_amount")
        impact = spent - units * market.price
        return _result(units, cash, spent / units, fee, impact, spent, gas, quote, market)


async def price_sell(
    chain: str, address: str, units: Decimal, market: MarketPrice, fee_rate: Decimal
) -> Priced:
    """Price a sell of exactly ``units``. ``cash`` is what is left after costs."""
    quote = await route_quote(chain, address, "sell", units)
    gas = q_usd(quote.gas_usd) if quote and quote.gas_usd is not None else None
    with localcontext() as ctx:
        ctx.prec = 60
        value = units * market.price
        gross = quote.out if quote else value * (ONE - model_loss(value, market.liquidity))
        fee = q_usd(gross * fee_rate)
        cash = q_usd(gross - fee - (gas or ZERO))
        if cash <= 0:
            raise Refused("costs_exceed_amount")
        return _result(units, cash, gross / units, fee, value - gross, value, gas, quote, market)


def _result(units, cash, fill_price, fee, impact, value, gas, quote, market) -> Priced:
    rate = impact / value
    if rate < -MAX_QUOTE_ADVANTAGE:
        raise Refused("price_unreliable")
    return Priced(
        units=units,
        cash=cash,
        fill_price=quantize(fill_price, PRICE_PLACES),
        fee=fee,
        impact=q_usd(impact),
        network_fee=gas,
        basis="quote" if quote else "model",
        quote_source=quote.source if quote else None,
        impact_rate=rate,
        market=market,
    )
