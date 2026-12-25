"""One-at-a-time EVM sends per wallet, with a nonce the next send can trust. [MONEY-PATH]

Reading ``eth_getTransactionCount`` at the default ``latest`` tag ignores a
transaction that was broadcast but not mined yet. Two sends from one shared
wallet inside a block time therefore got the same nonce: the node rejects the
second, or the second replaces the first while the first one's row still says
"sent".

``evm_send_slot`` holds a per-wallet lock over the whole
read -> build -> sign -> broadcast window, and remembers the last nonce this
process handed to a node, in case the node's ``pending`` view lags behind.
The nonce is remembered only once a broadcast was attempted, so a failure
while building or signing has nothing to give back and cannot leave a gap.

Scope: one process. Between processes only the ``pending`` view protects.
"""

import asyncio
import threading
import time
from contextlib import asynccontextmanager
from typing import AsyncIterator, Dict, Tuple

from web3 import Web3

# How long the remembered nonce overrides the chain's own pending view.
_SENT_TTL_SECONDS = 120.0
# After an ambiguous broadcast the transaction may never have arrived. Give the
# pending view a moment to show it, then believe the chain: trusting the memory
# for longer would build later sends on a nonce gap that nothing fills.
_MAYBE_SENT_TTL_SECONDS = 20.0
_WAIT_TIMEOUT_SECONDS = 30.0
_POLL_SECONDS = 0.05
# Node answers that prove the transaction never entered a mempool.
_NEVER_ACCEPTED = ("insufficient funds", "intrinsic gas too low")

# threading.Lock, not asyncio.Lock: some callers run each send in a fresh event
# loop, and an asyncio.Lock stays bound to the first loop that waited on it.
_guard = threading.Lock()
_locks: Dict[str, threading.Lock] = {}
# (chain, address) -> (last nonce handed to a node, monotonic expiry).
# Per chain, because one address has an independent nonce on every chain.
_last_sent: Dict[Tuple[str, str], Tuple[int, float]] = {}


class WalletSendBusyError(RuntimeError):
    """Another send held the wallet for too long. Nothing was broadcast."""


class EvmSendSlot:
    """Nonce bookkeeping for the send that currently holds the wallet."""

    def __init__(self, chain_name: str, address: str) -> None:
        self._address = Web3.to_checksum_address(address)
        self._key = (chain_name.lower(), address.lower())

    def next_nonce(self, web3: Web3) -> int:
        nonce = web3.eth.get_transaction_count(self._address, "pending")
        last = _last_sent.get(self._key)
        if last is not None and time.monotonic() < last[1]:
            nonce = max(nonce, last[0] + 1)
        return nonce

    def mark_sent(self, nonce: int) -> None:
        """A node accepted the transaction with this nonce."""
        _last_sent[self._key] = (nonce, time.monotonic() + _SENT_TTL_SECONDS)

    def mark_maybe_sent(self, nonce: int, error: BaseException) -> None:
        """The broadcast call failed, but a node may have the transaction."""
        if any(marker in str(error).lower() for marker in _NEVER_ACCEPTED):
            return
        _last_sent[self._key] = (nonce, time.monotonic() + _MAYBE_SENT_TTL_SECONDS)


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
        _last_sent.clear()
