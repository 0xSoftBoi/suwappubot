"""Broadcast a signed EVM transaction without mistaking "no reply" for "not sent". [MONEY-PATH]"""

import logging

from hexbytes import HexBytes
from requests.exceptions import ConnectTimeout, HTTPError
from web3 import Web3
from web3.exceptions import Web3RPCError

logger = logging.getLogger(__name__)

_ALREADY_HELD = (
    "already known",
    "alreadyknown",
    "known transaction",
    "already_exists",
    "already in the pool",
)
# A node also answers these when this very transaction already landed.
_MAY_HAVE_LANDED = ("nonce too low", "replacement transaction underpriced", "timeout", "timed out")


def _never_accepted(error: Exception) -> bool:
    """True only when the error proves no node took the transaction."""
    if isinstance(error, ConnectTimeout):
        return True
    if isinstance(error, HTTPError) and error.response is not None:
        status = error.response.status_code
        return 400 <= status < 500 and status != 408
    text = str(error).lower()
    if "failed to establish a new connection" in text:
        return True
    return isinstance(error, Web3RPCError) and not any(m in text for m in _MAY_HAVE_LANDED)


def broadcast_or_hash(web3: Web3, raw_tx: bytes) -> HexBytes:
    """Send ``raw_tx`` and return its hash.

    Raises only when the transaction was certainly not accepted, so the caller
    may build and send again on another endpoint. When the reply was lost it
    returns the hash anyway (it is keccak of the signed bytes): the caller must
    wait for that receipt, never re-send.
    """
    tx_hash = HexBytes(Web3.keccak(raw_tx))
    try:
        web3.eth.send_raw_transaction(raw_tx)
    except Exception as e:
        held = any(m in str(e).lower() for m in _ALREADY_HELD)
        if not held and _never_accepted(e):
            raise
        logger.warning("Broadcast reply lost for %s, waiting for it: %s", Web3.to_hex(tx_hash), e)
    return tx_hash
