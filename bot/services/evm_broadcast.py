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
from typing import List, Optional

from hexbytes import HexBytes
from web3 import Web3

from bot.services.hot_wallet import PostBroadcastAmbiguous

logger = logging.getLogger(__name__)

RESEND_ENDPOINTS = 3
RESEND_TIMEOUT_SECONDS = 10
LOOKUP_SECONDS = 20

# The node already holds this exact transaction.
_ALREADY_KNOWN = (
    "already known",
    "alreadyknown",
    "known transaction",
    "already_exists",
    "already in the pool",
)

# Replies that prove this transaction was refused. Deliberately short: anything
# not listed counts as "may have been sent". "nonce too low" and "replacement
# transaction underpriced" are left out because an earlier copy of this same
# transaction can cause both.
_DEFINITE_REJECTIONS = (
    "insufficient funds",
    "intrinsic gas too low",
    "max fee per gas less than block base fee",
    "exceeds block gas limit",
    "invalid sender",
    "invalid chain id",
)


def is_definite_rejection(error: Optional[BaseException]) -> bool:
    """True only when the node's reply proves the transaction was not accepted."""
    text = str(error or "").lower()
    if "transaction underpriced" in text:
        return "replacement transaction underpriced" not in text
    return any(m in text for m in _DEFINITE_REJECTIONS)


def _is_already_known(error: BaseException) -> bool:
    text = str(error).lower()
    return any(m in text for m in _ALREADY_KNOWN)


def _other_endpoints(web3: Web3, chain: str) -> List[Web3]:
    from bot.services.rpc_manager import rpc_manager

    used = str(getattr(getattr(web3, "provider", None), "endpoint_uri", ""))
    urls = [u for u in rpc_manager.get_all_urls(chain) if u != used][:RESEND_ENDPOINTS]
    return [
        Web3(Web3.HTTPProvider(u, request_kwargs={"timeout": RESEND_TIMEOUT_SECONDS})) for u in urls
    ]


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

    - Accepted, or already held by the node: returns the hash.
    - Refused for a reason that proves nothing was sent: the node's error is
      re-raised, and the caller may build a new transaction.
    - Anything else: the same signed bytes go to the chain's other endpoints and
      the hash is looked up. If it still can't be seen, raises
      ``PostBroadcastAmbiguous`` carrying the hash. The caller must not sign a
      replacement and must not report the payment as failed.
    """
    local_hash = HexBytes(Web3.keccak(raw))
    try:
        return web3.eth.send_raw_transaction(raw)
    except Exception as e:
        if _is_already_known(e):
            return local_hash
        if is_definite_rejection(e):
            raise
        first_error = e

    logger.warning(
        "No clear answer to a %s broadcast, resending the same signed tx %s (%s)",
        chain,
        local_hash.hex(),
        type(first_error).__name__,
    )
    others = _other_endpoints(web3, chain)
    for w3 in others:
        try:
            w3.eth.send_raw_transaction(raw)
            return local_hash
        except Exception as e:
            if _is_already_known(e):
                return local_hash

    if _is_visible([web3, *others], local_hash):
        return local_hash

    logger.error("Broadcast outcome unknown on %s: tx %s", chain, local_hash.hex())
    raise PostBroadcastAmbiguous(
        f"Broadcast outcome unknown on {chain} (tx may already be on-chain)",
        tx_hash=Web3.to_hex(local_hash),
    ) from first_error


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
