"""Prove that a Solana swap whose broadcast reply was lost can never land. [MONEY-PATH]

A Solana transaction is only valid while its blockhash is recent: once the chain
is past the blockhash's ``lastValidBlockHeight`` no node will execute it. The
height is recorded with the signature BEFORE the send, in
``SwapTransaction.route_data``, so tx_poller can later tell "never landed" from
"not found yet" and settle the row instead of leaving it UNKNOWN for good.

A transaction with a durable nonce does not expire. Never record a height for one.
"""

import asyncio
import json
import logging
from typing import Optional

from bot.models.swap import SwapTransaction
from bot.services.rpc_manager import rpc_manager
from bot.services.swap_nonce import _active_swap
from bot.utils.http_client import get_session
from database.db import get_session as get_db_session
from database.db import run_in_db

logger = logging.getLogger(__name__)

# Key in `SwapTransaction.route_data` holding {signature: last valid block height}.
SOLANA_EXPIRY_KEY = "solana_last_valid_block_height"

_BLOCKHASH_LIFETIME = 150  # blocks, about a minute
# How far past the height the finalized chain must be. One more blockhash lifetime
# covers a height that was reported a little low and a node that serves signatures
# behind its own height.
_MARGIN_BLOCKS = 150
_BLOCK_SEARCH_SLOTS = 20  # some slots have no block

_RPC_TIMEOUT = 10.0
_NO_ANSWER = object()


def _route_data_dict(route_data: Optional[str]) -> dict:
    """`SwapTransaction.route_data` as a dict; empty if absent or not an object."""
    try:
        parsed = json.loads(route_data or "{}")
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _is_height(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


async def record_last_valid_height(signature: str, height: Optional[int]) -> None:
    """Store the signature's expiry on the active swap row, BEFORE sending.

    Never raises: without a record the row behaves as it did before heights were
    recorded, and stays UNKNOWN until the signature is found.
    """
    swap_id = _active_swap.get()
    if swap_id is None or not _is_height(height):
        return

    def _work():
        with get_db_session() as session:
            db_tx = session.query(SwapTransaction).filter(SwapTransaction.id == swap_id).first()
            if db_tx:
                route_data = _route_data_dict(db_tx.route_data)
                route_data[SOLANA_EXPIRY_KEY] = {signature: height}
                db_tx.route_data = json.dumps(route_data)

    try:
        await run_in_db(_work)
    except Exception as e:
        logger.warning(
            "Could not record the expiry of %s for swap %s (continuing to broadcast): %s",
            signature,
            swap_id,
            e,
        )


def recorded_last_valid_height(route_data: Optional[str], signature: str) -> Optional[int]:
    """The height recorded for `signature`, or None if it has none."""
    heights = _route_data_dict(route_data).get(SOLANA_EXPIRY_KEY)
    height = heights.get(signature) if isinstance(heights, dict) else None
    return height if _is_height(height) else None


async def _rpc_result(rpc_url: str, method: str, params: list) -> object:
    """The reply's `result`, or `_NO_ANSWER` for an error or anything unreadable."""

    async def _do():
        http_session = await get_session()
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        async with http_session.post(rpc_url, json=payload) as response:
            if response.status != 200:
                return _NO_ANSWER
            data = await response.json()
        if not isinstance(data, dict) or data.get("error") or "result" not in data:
            return _NO_ANSWER
        return data["result"]

    try:
        return await asyncio.wait_for(_do(), timeout=_RPC_TIMEOUT)
    except Exception as e:
        # Type only: aiohttp messages can carry the RPC URL and its key.
        logger.debug("Solana RPC %s failed: %s", method, type(e).__name__)
        return _NO_ANSWER


async def _signature_status(rpc_url: str, signature: str) -> object:
    """The signature's status with the full history searched: None if the node says
    "not found", `_NO_ANSWER` if it says nothing usable."""
    result = await _rpc_result(
        rpc_url, "getSignatureStatuses", [[signature], {"searchTransactionHistory": True}]
    )
    value = result.get("value") if isinstance(result, dict) else None
    return value[0] if isinstance(value, list) and len(value) == 1 else _NO_ANSWER


async def _finds_older_signature(rpc_url: str, slot: int) -> bool:
    """True if the node's history search finds a transaction from just after `slot`."""
    finalized = {"commitment": "finalized"}
    blocks = await _rpc_result(rpc_url, "getBlocks", [slot, slot + _BLOCK_SEARCH_SLOTS, finalized])
    if not isinstance(blocks, list) or not blocks:
        return False
    config = {
        **finalized,
        "transactionDetails": "signatures",
        "maxSupportedTransactionVersion": 0,
        "rewards": False,
    }
    block = await _rpc_result(rpc_url, "getBlock", [blocks[0], config])
    signatures = block.get("signatures") if isinstance(block, dict) else None
    if not isinstance(signatures, list) or not signatures:
        return False
    return isinstance(await _signature_status(rpc_url, signatures[0]), dict)


async def expired_without_landing(signature: str, last_valid_height: int) -> bool:
    """True only if `signature` never landed and its expiry rules out that it will.

    The caller treats True as "no funds moved, a retry is safe", so everything short
    of proof is False. An endpoint counts only if its FINALIZED chain is past the
    expiry (plus a margin), its history reaches back to before the transaction was
    signed (a node that has pruned those blocks also answers "not found"), and it
    then returns an explicit null for the signature with the full history searched.

    Two such endpoints must agree. Every configured endpoint counts towards that,
    also one that errors or is parked: it proves nothing, but it doesn't turn the
    other one's word into proof either. Where only one is configured, it must also
    find a transaction older than this one.
    """
    urls = list(dict.fromkeys(rpc_manager.get_all_urls("solana")))
    needed = 1 if len(urls) == 1 else 2
    agreed = 0
    for rpc_url in urls:
        epoch = await _rpc_result(rpc_url, "getEpochInfo", [{"commitment": "finalized"}])
        height = epoch.get("blockHeight") if isinstance(epoch, dict) else None
        slot = epoch.get("absoluteSlot") if isinstance(epoch, dict) else None
        if not _is_height(height) or not _is_height(slot):
            continue
        if height <= last_valid_height + _MARGIN_BLOCKS:
            return False
        # Blocks since signing, doubled because some slots have no block.
        before_signing = slot - 2 * (height - last_valid_height + _BLOCKHASH_LIFETIME)
        oldest_slot = await _rpc_result(rpc_url, "getFirstAvailableBlock", [])
        if not isinstance(oldest_slot, int) or oldest_slot > before_signing:
            continue
        status = await _signature_status(rpc_url, signature)
        if status is _NO_ANSWER:
            continue
        if status is not None:
            return False
        if needed == 1 and not await _finds_older_signature(rpc_url, before_signing):
            continue
        agreed += 1
        if agreed == needed:
            return True
    logger.info(
        "Solana transaction %s not found, but only %d of the %d nodes needed can prove it",
        signature,
        agreed,
        needed,
    )
    return False
