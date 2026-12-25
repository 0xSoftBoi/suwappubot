"""Turn raw wallet balances into portfolio rows and dollar values."""

import logging
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Set, Tuple

from bot.config.chains import CHAINS
from bot.config.tokens import NATIVE_TOKEN_ADDRESS, TOKENS, get_token_decimals
from bot.services.price_service import TOKEN_TO_COINGECKO, price_service

logger = logging.getLogger(__name__)

# Native-coin sentinel expected by the webapp's isNativeToken() allowlist.
# Empty string is treated as "native" client-side and is used consistently
# for every chain's native asset (ETH/BNB/POL/SOL/...).
NATIVE_ADDRESS_SENTINEL = ""
# Explicit placeholder for ERC-20-like tokens whose contract address we do
# NOT have in bot/config/tokens.py for a given chain. This is intentionally
# NOT a valid address (and NOT the native sentinel) so the webapp's
# isAddress()-based send gate stays disabled for it.
UNKNOWN_ADDRESS_PLACEHOLDER = "0x..."
# Addresses/markers in bot/config/tokens.py that actually mean "this is the
# chain's native asset", not a real ERC-20 contract. Some TOKENS entries
# (e.g. BTC on citrea, which is really native cBTC) resolve to one of
# these for a given chain. The webapp's isNativeToken() allowlist accepts
# the zero address as native too, so shipping it verbatim would both
# mislabel the row AND double-count the same underlying native balance
# (once from the chain's native_token key, once from this TOKENS entry).
NATIVE_ADDRESS_MARKERS = {
    NATIVE_TOKEN_ADDRESS.lower(),  # 0x000...000
    "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    "native",
}


@dataclass(frozen=True)
class Holding:
    symbol: str
    address: str
    chain: str
    balance: float
    decimals: Optional[int]


def holdings_from_balances(balances: Dict[str, Dict[str, float]]) -> List[Holding]:
    """Flatten {chain: {symbol: balance}} into rows with real token addresses."""
    holdings: List[Holding] = []
    for chain_name, chain_tokens in balances.items():
        chain_config = CHAINS.get(chain_name)
        for symbol, balance in chain_tokens.items():
            if balance <= 0:
                continue
            if chain_config and symbol == chain_config.native_token:
                address = NATIVE_ADDRESS_SENTINEL
                decimals = chain_config.native_decimals
            else:
                token_config = TOKENS.get(symbol.upper())
                token_address = token_config.addresses.get(chain_name) if token_config else None
                if token_address and token_address.lower() in NATIVE_ADDRESS_MARKERS:
                    # This TOKENS entry is actually the chain's native asset under
                    # a different symbol (e.g. BTC == native cBTC on citrea). Its
                    # balance already arrives under the chain's native_token key,
                    # so emitting this row too would double-count it.
                    continue
                elif token_address:
                    address = token_address
                    decimals = get_token_decimals(symbol, chain_name)
                else:
                    # No known contract address for this token on this chain —
                    # keep the send gate disabled client-side.
                    address = UNKNOWN_ADDRESS_PLACEHOLDER
                    decimals = None
            holdings.append(Holding(symbol, address, chain_name, balance, decimals))
    return holdings


# Symbols this process has priced at least once.
_priced_before: Set[str] = set()


async def get_usd_prices(symbols: Iterable[str]) -> Tuple[Dict[str, float], Set[str]]:
    """Price symbols in one batched lookup.

    Returns (prices, failed), both keyed by upper-case symbol. ``failed`` holds
    the symbols we normally can price but got nothing for this time:
    price_service answers a provider error with None instead of raising, and a
    caller that records values must not mistake that for a worthless token.
    Symbols with no working price source are in neither.
    """
    wanted = sorted({s.upper() for s in symbols})
    if not wanted:
        return {}, set()
    try:
        raw = await price_service.get_prices(wanted)
    except Exception as e:
        logger.warning("Portfolio price lookup failed: %s", e)
        raw = {}
    prices = {s: float(p) for s, p in raw.items() if p is not None}
    _priced_before.update(prices)

    # Stablecoins are pinned at exactly 1.0 without a request, so only another
    # price proves the provider answered. When it did, an id it leaves out is a
    # delisted coin rather than an outage, unless we have priced it before.
    provider_answered = any(p != 1.0 for p in prices.values())
    failed = {
        s
        for s in wanted
        if s not in prices
        and s in TOKEN_TO_COINGECKO
        and (s in _priced_before or not provider_answered)
    }
    return prices, failed
