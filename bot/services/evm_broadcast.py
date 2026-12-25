"""Send one signed EVM transaction, and never lose track of which one it was.

``eth_sendRawTransaction`` can fail after the node has already taken the
transaction: the read times out, the connection drops, a gateway answers 5xx.
The hash is keccak of the signed bytes, so it is known before the send, and
sending the SAME bytes again is harmless because they carry the same nonce.
Building and signing a fresh transaction is not: if the first one was mined,
the fresh one gets the next nonce and both go through.

Swaps follow this rule in ``SwapEngine._send_raw_swap_tx``. This module gives
the other blocking send paths the same behaviour.
"""

import logging
import time
from typing import List, NamedTuple, Optional

import requests
from hexbytes import HexBytes
from web3 import HTTPProvider, Web3
from web3.exceptions import TransactionNotFound

from bot.services.hot_wallet import PostBroadcastAmbiguous

logger = logging.getLogger(__name__)

RESEND_ENDPOINTS = 3
RESEND_TIMEOUT_SECONDS = 10
LOOKUP_SECONDS = 20
# Blocks on top of a transaction before its outcome is treated as settled.
SETTLED_DEPTH = 12

# The node already holds this exact transaction.
_ALREADY_KNOWN = (
    "already known",
    "alreadyknown",
    "known transaction",
    "already_exists",
    "already in the pool",
)

# Replies that prove this transaction can't be accepted by any node right now.
# Deliberately short: anything not listed counts as "may have been sent".
_DEFINITE_REJECTIONS = (
    "insufficient funds",
    "intrinsic gas too low",
    "max fee per gas less than block base fee",
    "exceeds block gas limit",
    "invalid sender",
    "invalid chain id",
)

# Another transaction holds this nonce. An earlier copy of this same transaction
# causes the same replies, so they prove a refusal only while no earlier attempt
# is unaccounted for.
_NONCE_TAKEN = ("nonce too low", "replacement transaction underpriced")

# The endpoint turned the request away without looking at the transaction.
_RATE_LIMITED = ("too many requests", "rate limit", "rate-limit")


def is_definite_rejection(error: Optional[BaseException]) -> bool:
    """True only when the node's reply proves the transaction was not accepted."""
    text = str(error or "").lower()
    if "transaction underpriced" in text:
        return "replacement transaction underpriced" not in text
    return any(m in text for m in _DEFINITE_REJECTIONS)


def _turned_away(error: BaseException) -> bool:
    """True when the endpoint refused the request itself (429 and other 4xx)."""
    if isinstance(error, requests.HTTPError):
        status = getattr(error.response, "status_code", None)
        return status is not None and 400 <= status < 500 and status != 408
    text = str(error).lower()
    return any(m in text for m in _RATE_LIMITED)


def _is_already_known(error: BaseException) -> bool:
    text = str(error).lower()
    return any(m in text for m in _ALREADY_KNOWN)


def _client(url: str, request_kwargs: Optional[dict] = None) -> Web3:
    """A client that sends each request once.

    web3 repeats a failed ``eth_sendRawTransaction`` up to five times by itself.
    Then the error that comes out can be about a repeat ("429", "nonce too low")
    while the first copy was accepted, and no reply could be read as a refusal.
    """
    from bot.services.rpc_manager import _HTTP_SESSION

    return Web3(
        HTTPProvider(
            url,
            request_kwargs=request_kwargs or {"timeout": RESEND_TIMEOUT_SECONDS},
            session=_HTTP_SESSION,
            exception_retry_configuration=None,
        )
    )


def _without_retry(web3: Web3) -> Web3:
    provider = getattr(web3, "provider", None)
    if not isinstance(provider, HTTPProvider):
        return web3
    return _client(str(provider.endpoint_uri), dict(provider._request_kwargs or {}))


def _other_endpoints(web3: Web3, chain: str) -> List[Web3]:
    from bot.services.rpc_manager import rpc_manager

    used = str(getattr(getattr(web3, "provider", None), "endpoint_uri", ""))
    urls = [u for u in rpc_manager.get_all_urls(chain) if u != used][:RESEND_ENDPOINTS]
    return [_client(u) for u in urls]


def _is_visible(web3s: List[Web3], tx_hash: HexBytes) -> bool:
    deadline = time.monotonic() + LOOKUP_SECONDS
    for _ in range(4):
        for w3 in web3s:
            if time.monotonic() > deadline:
                return False
            try:
                if w3.eth.get_transaction(tx_hash):
                    return True
            except Exception:
                continue
        time.sleep(1.0)
    return False


def broadcast_signed_tx(web3: Web3, raw: bytes, chain: str) -> HexBytes:
    """Broadcast ``raw`` and return its hash. Blocking; call from a worker thread.

    - Accepted, or already held by a node: returns the hash.
    - Every reply proves a refusal: the first node's error is re-raised, nothing
      was sent, and the caller may build a new transaction.
    - Anything else: the same signed bytes go to the chain's other endpoints and
      the hash is looked up. If it still can't be seen, raises
      ``PostBroadcastAmbiguous`` carrying the hash. The caller must not sign a
      replacement and must not report the payment as failed.
    """
    local_hash = HexBytes(Web3.keccak(raw))
    first = _without_retry(web3)
    others: Optional[List[Web3]] = None
    first_error: Optional[Exception] = None
    maybe_sent = False

    queue = [first]
    while queue:
        try:
            queue.pop(0).eth.send_raw_transaction(raw)
            return local_hash
        except Exception as e:
            if _is_already_known(e):
                return local_hash
            first_error = first_error or e
            taken = any(m in str(e).lower() for m in _NONCE_TAKEN)
            if not maybe_sent and (taken or is_definite_rejection(e)):
                raise
            if not _turned_away(e) and not taken and not is_definite_rejection(e):
                maybe_sent = True
        if others is None:
            logger.warning(
                "No clear answer to a %s broadcast, resending the same signed tx %s (%s)",
                chain,
                local_hash.hex(),
                type(first_error).__name__,
            )
            others = _other_endpoints(web3, chain)
            queue.extend(others)

    if not maybe_sent:
        raise first_error
    if _is_visible([first, *others], local_hash):
        return local_hash

    logger.error("Broadcast outcome unknown on %s: tx %s", chain, local_hash.hex())
    raise PostBroadcastAmbiguous(
        f"Broadcast outcome unknown on {chain} (tx may already be on-chain)",
        tx_hash=Web3.to_hex(local_hash),
    ) from first_error


class SignedTx(NamedTuple):
    """What identifies a signed transaction, known before it is broadcast."""

    tx_hash: str
    sender: str
    nonce: int


def tx_outcome(chain: str, tx: SignedTx) -> str:
    """What became of a transaction, read from the chain. Blocking.

    - ``"success"`` / ``"reverted"``: a receipt, SETTLED_DEPTH blocks deep.
    - ``"replaced"``: a different transaction used its nonce that deep, so this
      one can never be mined. Two endpoints must agree when the chain has two,
      because a node that is missing old receipts would look the same.
    - ``"pending"``: none of these is proven yet. It may still be mined.
    """
    from bot.services.rpc_manager import rpc_manager

    clients = [_client(u) for u in rpc_manager.get_all_urls(chain)[: RESEND_ENDPOINTS + 1]]
    replaced_votes = 0
    for w3 in clients:
        try:
            settled = w3.eth.block_number - SETTLED_DEPTH
            used = w3.eth.get_transaction_count(Web3.to_checksum_address(tx.sender), settled)
            try:
                receipt = w3.eth.get_transaction_receipt(HexBytes(tx.tx_hash))
            except TransactionNotFound:
                receipt = None
        except Exception as e:
            logger.warning("Could not read %s on %s: %s", tx.tx_hash, chain, type(e).__name__)
            continue
        if receipt:
            if receipt["blockNumber"] > settled:
                return "pending"
            return "success" if receipt["status"] == 1 else "reverted"
        if used > tx.nonce:
            replaced_votes += 1
    return "replaced" if replaced_votes >= max(1, min(2, len(clients))) else "pending"


def unconfirmed_message(label: str, tx_hash: Optional[str], explorer: str = "basescan") -> str:
    """User-facing text for a send that may or may not have gone through."""
    if tx_hash:
        return (
            f"We sent a transaction for your {label} but couldn't confirm the result. "
            f"It may still go through. Check {tx_hash} on {explorer} before trying "
            "again, or it could happen twice."
        )
    return (
        f"Part of your {label} went through but a later step didn't finish. "
        f"Check your wallet on {explorer} before trying again."
    )
