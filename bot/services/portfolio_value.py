"""Turn wallet balances into portfolio rows and dollar values.

Two rules keep the totals honest. A chain that could not be read is reported as
unread, never as empty. A token without a price is reported as unpriced, never
as worth $0.
"""

import asyncio
import logging
import time
from collections import defaultdict
from typing import Dict, Iterable, List, NamedTuple, Optional, Set, Tuple

from bot.config.chains import CHAINS
from bot.config.tokens import NATIVE_TOKEN_ADDRESS, TOKENS, get_token_decimals
from bot.services.balance_readings import (
    ChainReading,
    chains_for,
    load_readings,
    normalize_address,
)
from bot.services.price_service import TOKEN_TO_COINGECKO, USD_PEGGED, price_service
from bot.utils.redis_cache import redis_cache

logger = logging.getLogger(__name__)

WalletRef = Tuple[str, str]  # (address, chain_type)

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


# CoinGecko ids, by upper-case registry symbol. The additions were checked
# against the coin's CoinGecko page (its API id, and the contract address where
# it has one). A symbol that is not listed is shown as having no price. They
# live here because price_service also feeds fees and spending limits.
COINGECKO_IDS: Dict[str, str] = {
    **{symbol.upper(): coin_id for symbol, coin_id in TOKEN_TO_COINGECKO.items()},
    # "matic-network" has had no price since MATIC became POL, 1:1.
    "MATIC": "polygon-ecosystem-token",
    # Native coins
    "APE": "apecoin",
    "AVAX": "avalanche-2",
    "BERA": "berachain-bera",
    "FLOW": "flow",
    "FLR": "flare-networks",
    "FTM": "fantom",
    "HYPE": "hyperliquid",
    "KAIA": "kaia",
    "MNT": "mantle",
    "RBTC": "rootstock",
    "S": "sonic-3",
    "SEI": "sei-network",
    "STRK": "starknet",
    "TRX": "tron",
    "XDAI": "xdai",
    "XPL": "plasma",
    # Stablecoins and staked dollars
    "SUSDE": "ethena-staked-usde",
    "USDG": "global-dollar",
    "USDT0": "usdt0",
    # Wrapped BTC and staked ETH
    "BTCB": "binance-bitcoin",
    "CBBTC": "coinbase-wrapped-btc",
    "CBETH": "coinbase-wrapped-staked-eth",
    "RETH": "rocket-pool-eth",
    "STETH": "staked-ether",
    "TBTC": "tbtc",
    "WSTETH": "wrapped-steth",
    # DeFi tokens
    "COMP": "compound-governance-token",
    "ENA": "ethena",
    "LDO": "lido-dao",
    "MANTA": "manta-network",
    "MKR": "maker",
    "MORPHO": "morpho",
    "PENDLE": "pendle",
    "SNX": "havven",
    "SUSHI": "sushi",
    "ZK": "zksync",
}
# Native coins that share a symbol with another token. Fraxtal's gas coin is the
# renamed FXS, not the FRAX dollar.
_NATIVE_COINGECKO_IDS = {"fraxtal": "frax-share"}
_ALL_COINGECKO_IDS = sorted({*COINGECKO_IDS.values(), *_NATIVE_COINGECKO_IDS.values()})


class Holding(NamedTuple):
    symbol: str
    address: str
    chain: str
    balance: float
    decimals: Optional[int]

    @property
    def is_native(self) -> bool:
        return self.address == NATIVE_ADDRESS_SENTINEL


def _symbol_preference(symbol: str) -> Tuple[bool, bool]:
    """Sort key for registry symbols that share one contract.

    A symbol with a price wins. "BTC" comes last: the registry uses it for each
    chain's default wrapper, so CBBTC, TBTC or BTCB names the token better.
    """
    return symbol.upper() not in COINGECKO_IDS, symbol == "BTC"


def _build_contract_symbols() -> Dict[Tuple[str, str], str]:
    """(chain, contract) -> the one symbol that contract is listed under."""
    aliases: Dict[Tuple[str, str], List[str]] = defaultdict(list)
    for symbol, token in TOKENS.items():
        for chain, address in token.addresses.items():
            aliases[(chain, _contract_key(address))].append(symbol)
    return {contract: min(symbols, key=_symbol_preference) for contract, symbols in aliases.items()}


def _contract_key(address: str) -> str:
    return address.lower() if address.lower().startswith("0x") else address


_CONTRACT_SYMBOLS = _build_contract_symbols()


def holdings_from_balances(balances: Dict[str, Dict[str, float]]) -> List[Holding]:
    """Flatten one wallet's {chain: {symbol: balance}} into one row per contract.

    Several registry symbols can point at one contract (USDT and USDT0 on
    Arbitrum), and some balance readers report all of them. They are the same
    money, so they become a single row.
    """
    holdings: Dict[Tuple[str, str], Holding] = {}
    for chain_name, chain_tokens in balances.items():
        chain_config = CHAINS.get(chain_name)
        for symbol, balance in chain_tokens.items():
            if balance <= 0:
                continue
            if chain_config and symbol == chain_config.native_token:
                address = NATIVE_ADDRESS_SENTINEL
                decimals = chain_config.native_decimals
            else:
                # Some registry keys are mixed case (stETH, USDe).
                token_config = TOKENS.get(symbol) or TOKENS.get(symbol.upper())
                token_address = token_config.addresses.get(chain_name) if token_config else None
                if token_address and token_address.lower() in NATIVE_ADDRESS_MARKERS:
                    # This TOKENS entry is actually the chain's native asset under
                    # a different symbol (e.g. BTC == native cBTC on citrea). Its
                    # balance already arrives under the chain's native_token key,
                    # so emitting this row too would double-count it.
                    continue
                elif token_address:
                    address = token_address
                    symbol = _CONTRACT_SYMBOLS[(chain_name, _contract_key(token_address))]
                    decimals = get_token_decimals(symbol, chain_name)
                else:
                    # No known contract address for this token on this chain —
                    # keep the send gate disabled client-side.
                    address = UNKNOWN_ADDRESS_PLACEHOLDER
                    decimals = None
            # Unknown tokens have no address to tell them apart by.
            key = (chain_name, symbol if decimals is None else _contract_key(address))
            holdings[key] = Holding(symbol, address, chain_name, balance, decimals)
    return list(holdings.values())


# --- Prices -----------------------------------------------------------------

# One request covers every id for every user, at most this often.
_PRICE_TTL_SECONDS = 60
# Wait between attempts while the provider is failing.
_PRICE_RETRY_SECONDS = 30
# How long the last prices may stand in for a failing provider.
_PRICE_MAX_AGE_SECONDS = 600
_PRICE_TIMEOUT_SECONDS = 6

_prices: Dict[str, float] = {}
_prices_at = float("-inf")
_prices_tried_at = float("-inf")
_price_lock = asyncio.Lock()


async def _usd_prices() -> Optional[Dict[str, float]]:
    """{CoinGecko id: USD price}, or None while the provider is unavailable."""
    global _prices, _prices_at, _prices_tried_at
    async with _price_lock:
        now = time.monotonic()
        if (
            now - _prices_at >= _PRICE_TTL_SECONDS
            and now - _prices_tried_at >= _PRICE_RETRY_SECONDS
        ):
            _prices_tried_at = now
            try:
                fetched = await asyncio.wait_for(
                    price_service.fetch_prices_by_id(_ALL_COINGECKO_IDS), _PRICE_TIMEOUT_SECONDS
                )
            except asyncio.TimeoutError:
                fetched = {}
            if fetched:
                _prices, _prices_at = fetched, now
            else:
                logger.warning("Portfolio prices: the price provider did not answer")
        return _prices if now - _prices_at < _PRICE_MAX_AGE_SECONDS else None


class PricedHoldings(NamedTuple):
    rows: List[Tuple[Holding, Optional[float]]]  # USD value, None when unpriced
    # The provider is down, so some None above is an outage and not a missing listing.
    prices_missing: bool


async def price_holdings(holdings: List[Holding]) -> PricedHoldings:
    prices = await _usd_prices() if holdings else {}
    rows: List[Tuple[Holding, Optional[float]]] = []
    prices_missing = False
    for h in holdings:
        symbol = h.symbol.upper()
        coin_id = COINGECKO_IDS.get(symbol)
        if h.is_native:
            coin_id = _NATIVE_COINGECKO_IDS.get(h.chain, coin_id)
        if symbol in USD_PEGGED:
            price: Optional[float] = 1.0
        else:
            price = (prices or {}).get(coin_id) if coin_id else None
            prices_missing |= bool(coin_id) and prices is None
        rows.append((h, None if price is None else h.balance * price))
    return PricedHoldings(rows, prices_missing)


# --- Reading a user's wallets -----------------------------------------------

# Older readings than this are read again, and count as unread if that fails.
_MAX_READING_AGE_SECONDS = 600
# A wallet is read live at most this often, whether or not that worked.
_LIVE_READ_INTERVAL_SECONDS = 300
# Wallets read live per request. The rest wait for a later request or the worker.
_MAX_LIVE_READS = 3
_LIVE_READ_TIMEOUT_SECONDS = 8


class WalletsRead(NamedTuple):
    holdings: List[Holding]
    unread_chains: Set[str]  # chains where some balance could not be read
    read_at: Optional[float]  # unix time of the oldest reading used; None if nothing was read


def _current(readings: Dict[str, ChainReading]) -> Dict[str, ChainReading]:
    oldest = time.time() - _MAX_READING_AGE_SECONDS
    return {chain: r for chain, r in readings.items() if r.read_at >= oldest}


async def read_wallets(wallets: Iterable[WalletRef]) -> WalletsRead:
    """What these wallets hold, from saved readings plus a small live top-up.

    python-worker keeps the readings fresh, so normally this makes no RPC call.
    Only chains it has no recent reading for are read here.
    """
    from bot.services.wallet import WalletService

    unique = list({(normalize_address(a, t), t): (a, t) for a, t in wallets}.values())
    current = {ref: _current(await load_readings(*ref)) for ref in unique}

    live: Dict[WalletRef, Set[str]] = {}
    for ref in unique:
        missing = chains_for(ref[1]) - current[ref].keys()
        if not missing or len(live) >= _MAX_LIVE_READS:
            continue
        cooldown_key = f"balances:live-read:{ref[1]}:{normalize_address(*ref)}"
        if await redis_cache.get(cooldown_key):
            continue
        await redis_cache.set(cooldown_key, 1, ttl_seconds=_LIVE_READ_INTERVAL_SECONDS)
        live[ref] = missing
    if live:
        service = WalletService()
        tasks = [
            asyncio.create_task(service.read_chains_once(*ref, chains))
            for ref, chains in live.items()
        ]
        done, pending = await asyncio.wait(tasks, timeout=_LIVE_READ_TIMEOUT_SECONDS)
        for task in pending:
            task.cancel()
        for task in done:
            if task.exception():
                logger.warning("Live balance read failed: %s", type(task.exception()).__name__)
        for ref in live:
            current[ref] = _current(await load_readings(*ref))

    amounts: Dict[Tuple[str, str, str], Holding] = {}
    unread: Set[str] = set()
    read_at: Optional[float] = None
    for ref in unique:
        readings = current[ref]
        unread |= chains_for(ref[1]) - readings.keys()
        for chain, reading in readings.items():
            read_at = reading.read_at if read_at is None else min(read_at, reading.read_at)
            if unread_symbols(chain, reading):
                unread.add(chain)
        for h in holdings_from_balances({c: r.balances for c, r in readings.items()}):
            key = (h.chain, h.symbol, h.address)
            held = amounts[key].balance if key in amounts else 0.0
            amounts[key] = h._replace(balance=held + h.balance)
    return WalletsRead(list(amounts.values()), unread, read_at)


def unread_symbols(chain: str, reading: ChainReading) -> List[str]:
    """Unread symbols, minus those whose contract was read under another symbol."""

    def contract(symbol: str) -> str:
        token = TOKENS.get(symbol)
        return _contract_key(token.addresses.get(chain, symbol)) if token else symbol

    held = {contract(symbol) for symbol in reading.balances}
    return [symbol for symbol in reading.unread if contract(symbol) not in held]
