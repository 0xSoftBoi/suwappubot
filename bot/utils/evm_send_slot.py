"""One-at-a-time EVM sends per wallet, with a nonce the next send can trust. [MONEY-PATH]

Reading ``eth_getTransactionCount`` at the default ``latest`` tag ignores a
transaction that was broadcast but not mined yet. Two sends from one shared
wallet inside a block time therefore got the same nonce: the node rejects the
second, or the second replaces the first while the first one's row still says
"sent".

``evm_send_slot`` holds a per-wallet lock over the whole
read -> build -> sign -> broadcast window, and remembers which nonces this
process handed to a node, in case the node's ``pending`` view lags behind.
A nonce is remembered only once a broadcast was attempted, so a failure while
building or signing has nothing to give back and cannot leave a gap.

A broadcast that failed without a clear answer is remembered with its hash, and
its nonce is skipped only while some node can show that transaction. If none
can, the nonce is used again. That is the safe way round: two transactions with
one nonce can never both be mined, while a skipped nonce that nothing fills
leaves every later send from the wallet stuck behind it.

Scope: one process. Between processes only the ``pending`` view protects.
"""

import asyncio
import threading
import time
from contextlib import asynccontextmanager
from typing import AsyncIterator, Dict, NamedTuple, Optional, Tuple

from web3 import Web3

# How long a remembered nonce overrides the chain's own pending view.
_SENT_TTL_SECONDS = 120.0
# Other endpoints asked whether they hold a transaction the first node can't show.
_LOOKUP_ENDPOINTS = 3
_WAIT_TIMEOUT_SECONDS = 30.0
_POLL_SECONDS = 0.05

# threading.Lock, not asyncio.Lock: some callers run each send in a fresh event
# loop, and an asyncio.Lock stays bound to the first loop that waited on it.
_guard = threading.Lock()
_locks: Dict[str, threading.Lock] = {}


class _Handed(NamedTuple):
    """A nonce this process handed to a node."""

    expires: float
    # Set when the node gave no clear answer: trust the nonce only while a node
    # can show this transaction. None means a node accepted it.
    unconfirmed_hash: Optional[str]


# (chain, address) -> nonce -> what was sent with it.
# Per chain, because one address has an independent nonce on every chain.
_handed: Dict[Tuple[str, str], Dict[int, _Handed]] = {}


class WalletSendBusyError(RuntimeError):
    """Another send held the wallet for too long. Nothing was broadcast."""


def _any_node_has(web3: Web3, chain_name: str, tx_hash: str) -> bool:
    """True when some endpoint of the chain can show the transaction."""
    from bot.services.rpc_manager import rpc_manager

    def _clients():
        yield web3
        used = getattr(getattr(web3, "provider", None), "endpoint_uri", None)
        others = [u for u in rpc_manager.get_all_urls(chain_name) if u != used]
        for url in others[:_LOOKUP_ENDPOINTS]:
            client = rpc_manager.web3_for_url(chain_name, url)
            client.provider.exception_retry_configuration = None
            yield client

    for client in _clients():
        try:
            if client.eth.get_transaction(tx_hash):
                return True
        except Exception:
            continue  # not found here, or this endpoint could not answer
    return False


class EvmSendSlot:
    """Nonce bookkeeping for the send that currently holds the wallet."""

    def __init__(self, chain_name: str, address: str) -> None:
        self._chain_name = chain_name.lower()
        self._address = Web3.to_checksum_address(address)
        self._key = (self._chain_name, address.lower())

    async def next_nonce(self, web3: Web3) -> int:
        """The first nonce that neither the chain nor a live earlier send uses."""
        nonce = web3.eth.get_transaction_count(self._address, "pending")
        now = time.monotonic()
        handed = {
            n: h for n, h in _handed.get(self._key, {}).items() if n >= nonce and h.expires > now
        }
        _handed[self._key] = handed
        # Step over earlier sends one by one, so a nonce whose transaction no
        # node has is filled by this send even if later nonces are queued.
        while nonce in handed:
            tx_hash = handed[nonce].unconfirmed_hash
            if tx_hash is not None and not await asyncio.to_thread(
                _any_node_has, web3, self._chain_name, tx_hash
            ):
                break
            nonce += 1
        return nonce

    def mark_sent(self, nonce: int) -> None:
        """A node accepted the transaction with this nonce."""
        self._remember(nonce, None)

    def mark_maybe_sent(self, nonce: int, tx_hash: Optional[str]) -> None:
        """The broadcast call failed, but a node may have the transaction."""
        self._remember(nonce, tx_hash or "")

    def _remember(self, nonce: int, unconfirmed_hash: Optional[str]) -> None:
        _handed.setdefault(self._key, {})[nonce] = _Handed(
            time.monotonic() + _SENT_TTL_SECONDS, unconfirmed_hash
        )


@asynccontextmanager
async def evm_send_slot(chain_name: str, address: str) -> AsyncIterator[EvmSendSlot]:
    """Hold the wallet for one send. Raises WalletSendBusyError on timeout."""
    with _guard:
        lock = _locks.setdefault(address.lower(), threading.Lock())

    # Poll instead of blocking in a worker thread: a cancelled wait must not
    # leave a thread behind that later takes the lock with nobody to release it.
    deadline = time.monotonic() + _WAIT_TIMEOUT_SECONDS
    while not lock.acquire(blocking=False):
        if time.monotonic() >= deadline:
            raise WalletSendBusyError(
                "This wallet has a transaction in progress. Try again shortly."
            )
        await asyncio.sleep(_POLL_SECONDS)
    try:
        yield EvmSendSlot(chain_name, address)
    finally:
        lock.release()


def _reset_for_tests() -> None:
    with _guard:
        _locks.clear()
        _handed.clear()
