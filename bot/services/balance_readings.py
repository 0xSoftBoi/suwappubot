"""The last balances really read from each chain, shared between services.

python-worker's balance refresher reads every wallet about once a minute and
saves the result here (Redis). The terminal portfolio in python-api and the
hourly snapshotter value wallets from these readings instead of scanning every
chain again, which would use up the RPC quota that swaps need.

Only an answer from the chain is saved. A failed call leaves the chain (or the
token) out, so "could not read" is never mistaken for "holds nothing".
"""

from typing import Dict, List, NamedTuple, Set

from bot.config.chains import CHAINS
from bot.utils.redis_cache import redis_cache

# Readers decide how old a reading may be; this only bounds storage.
_TTL_SECONDS = 86400


class ChainReading(NamedTuple):
    read_at: float  # unix seconds
    balances: Dict[str, float]  # symbol -> amount, zeros left out
    unread: List[str]  # symbols on this chain whose balance could not be read


def normalize_address(address: str, chain_type: str) -> str:
    """Hex addresses are case-insensitive; Solana and Tron ones are not."""
    return address.lower() if chain_type in ("evm", "starknet") else address


def chains_for(chain_type: str) -> Set[str]:
    """Every chain a wallet of this type can hold tokens on."""
    return {
        name
        for name, chain in CHAINS.items()
        if chain.chain_type.value == chain_type and not chain.is_testnet
    }


def _key(address: str, chain_type: str) -> str:
    return f"balances:read:{chain_type}:{normalize_address(address, chain_type)}"


async def load_readings(address: str, chain_type: str) -> Dict[str, ChainReading]:
    """The newest reading per chain. Never does RPC."""
    stored = await redis_cache.get(_key(address, chain_type))
    return {chain: ChainReading(*reading) for chain, reading in (stored or {}).items()}


async def save_readings(address: str, chain_type: str, readings: Dict[str, ChainReading]) -> None:
    """Add readings, keeping the stored ones for chains that were not read now."""
    if not readings:
        return
    merged = {**await load_readings(address, chain_type), **readings}
    await redis_cache.set(
        _key(address, chain_type),
        {chain: list(reading) for chain, reading in merged.items()},
        ttl_seconds=_TTL_SECONDS,
    )
