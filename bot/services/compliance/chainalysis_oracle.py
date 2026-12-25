"""Chainalysis on-chain Sanctions Oracle client: free, keyless, unmetered.

Chainalysis publishes a public ``SanctionsList`` contract that answers
``isSanctioned(address) -> bool`` from the OFAC designations it tracks. Reading
it is one ``eth_call`` on RPC endpoints we already have.

Verified on-chain 2026-11-20 (``eth_getCode`` plus a listed probe address) at the
single address below on ethereum, polygon, bsc, avalanche, optimism, arbitrum.
``base`` has no deployment at this address and is deliberately absent from
``ORACLE_CHAINS``: a call there would return ``0x``.

It is a second layer, not the list of record. The same day it returned ``True``
for only 16 of a 25-address sample of the live SDN list, so ``False`` means "not
on Chainalysis's copy", and the SDN feed (``sdn_feed``) has to carry coverage.

Fail-open: any RPC error, timeout, unsupported chain or malformed return is
``None`` ("unknown"), never ``False``. The answer is only as trustworthy as the
RPC endpoint serving it: one that lies with a zero word reads as "not listed".
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Dict, Optional, Tuple

import httpx

logger = logging.getLogger(__name__)

# Same deterministic address on every chain where Chainalysis deployed it.
ORACLE_ADDRESS = "0x40C57923924B5c5c5455c48D93317139ADDaC8fb"

# keccak256("isSanctioned(address)")[:4]
IS_SANCTIONED_SELECTOR = "0xdf592f7d"

# Chains with a verified deployment. NOT a guess: each was confirmed with
# eth_getCode plus a positive probe on 2026-11-20. Adding a chain here
# without that check risks decoding an empty return as "clean".
ORACLE_CHAINS = frozenset({"ethereum", "polygon", "bsc", "avalanche", "optimism", "arbitrum"})

_CACHE_TTL_SECONDS = 24 * 3600
_CACHE_MAX_ENTRIES = 10_000
_REQUEST_TIMEOUT_SECONDS = 3.0


def _short(addr: str) -> str:
    return addr if len(addr) <= 12 else f"{addr[:6]}…{addr[-4:]}"


class ChainalysisSanctionsOracle:
    """Reads the public Chainalysis sanctions oracle over plain ``eth_call``.

    Addresses must arrive already normalized by the caller (the canonical
    form ``AddressComplianceService`` uses). Only EVM ``0x`` addresses are
    answerable; anything else returns ``None``.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # (chain, addr) -> (expires_at, isSanctioned)
        self._cache: Dict[Tuple[str, str], Tuple[float, bool]] = {}
        self._last_error: Optional[str] = None
        self._calls = 0
        self._hits = 0

    # --- helpers ---------------------------------------------------------

    @staticmethod
    def supports(chain: Optional[str]) -> bool:
        return bool(chain) and chain.strip().lower() in ORACLE_CHAINS

    @staticmethod
    def _calldata(address: str) -> str:
        """ABI-encode ``isSanctioned(address)``: selector + 32-byte word."""
        return IS_SANCTIONED_SELECTOR + address[2:].lower().rjust(64, "0")

    def _rpc_url(self, chain: str) -> Optional[str]:
        """Best endpoint from the existing pool. Never raises."""
        try:
            from bot.services.rpc_manager import rpc_manager

            return rpc_manager.get_rpc_url(chain)
        except Exception as exc:  # no endpoint, all circuits open, import issue
            logger.debug("Chainalysis oracle: no RPC for %s: %s", chain, type(exc).__name__)
            self._last_error = f"no_rpc:{chain}"
            return None

    def _failed(self, addr: str, chain: str, url: str, reason: str) -> None:
        """Record a failed lookup and tell the RPC pool, so the next one rotates.

        ``reason`` must never carry the endpoint URL (it holds the API key).
        """
        self._last_error = reason
        logger.warning(
            "Chainalysis oracle lookup failed for %s on %s: %s", _short(addr), chain, reason
        )
        from bot.services.rpc_manager import rpc_manager

        rpc_manager.report_failure(chain, url, reason)

    # --- lookup ----------------------------------------------------------

    async def is_sanctioned(self, address: Optional[str], chain: Optional[str]) -> Optional[bool]:
        """``True``/``False`` from the oracle, or ``None`` when unknown.

        ``None`` covers: non-EVM or empty address, chain without a verified
        deployment, no healthy RPC, timeout, RPC error, and any response
        that does not decode to a full 32-byte word.
        """
        addr = (address or "").strip()
        chain_name = (chain or "").strip().lower()
        if not addr.startswith("0x") or len(addr) != 42:
            return None
        if not self.supports(chain_name):
            return None

        key = (chain_name, addr.lower())
        now = time.time()
        with self._lock:
            cached = self._cache.get(key)
            if cached is not None:
                expires_at, value = cached
                if now < expires_at:
                    return value
                del self._cache[key]

        rpc_url = self._rpc_url(chain_name)
        if not rpc_url:
            return None

        payload = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_call",
            "params": [
                {"to": ORACLE_ADDRESS, "data": self._calldata(addr)},
                "latest",
            ],
        }

        async def _do_call():
            async with httpx.AsyncClient(timeout=_REQUEST_TIMEOUT_SECONDS) as client:
                resp = await client.post(rpc_url, json=payload)
                resp.raise_for_status()
                return resp.json()

        try:
            # httpx timeouts are per-operation; enforce a TOTAL deadline so a
            # slow-loris RPC cannot hang the swap path.
            data = await asyncio.wait_for(_do_call(), timeout=_REQUEST_TIMEOUT_SECONDS)
        except httpx.HTTPStatusError as exc:
            # str(exc) contains the full request URL, key included. Never log it.
            self._failed(addr, chain_name, rpc_url, f"http_{exc.response.status_code}")
            return None
        except Exception as exc:  # network/timeout: fail open
            self._failed(addr, chain_name, rpc_url, type(exc).__name__)
            return None

        if not isinstance(data, dict) or data.get("error"):
            detail = data.get("error") if isinstance(data, dict) else "not an object"
            self._failed(addr, chain_name, rpc_url, f"rpc_error: {str(detail)[:80]}")
            return None

        result = data.get("result")
        # A bare "0x" means the call hit no contract (wrong chain / not
        # deployed). Decoding that as False would be a false negative on a
        # money path, so it is explicitly "unknown".
        if not isinstance(result, str) or len(result) < 66:
            logger.warning(
                "Chainalysis oracle: short/empty result for %s on %s (%r)",
                _short(addr),
                chain_name,
                result,
            )
            self._last_error = "empty_result"
            return None

        # isSanctioned returns exactly one 32-byte word. Anything that is not
        # a whole number of words is malformed -> unknown, never clean.
        word = result[2:] if result.startswith("0x") else ""
        if not word or len(word) % 64:
            self._last_error = "bad_result"
            return None
        try:
            if len(word) == 64:
                # Any non-zero bool word (incl. non-canonical 0x..02) is sanctioned.
                sanctioned = int(word, 16) != 0
            elif int(word, 16) != 0:
                # Multi-word return is not a valid oracle answer, but a
                # non-zero word anywhere must never be read as clean.
                sanctioned = True
            else:
                self._last_error = "bad_result"
                return None
        except ValueError:
            self._last_error = "bad_result"
            return None

        with self._lock:
            if len(self._cache) >= _CACHE_MAX_ENTRIES:
                self._cache.clear()
            self._cache[key] = (time.time() + _CACHE_TTL_SECONDS, sanctioned)
            self._calls += 1
            if sanctioned:
                self._hits += 1
        self._last_error = None
        return sanctioned

    # --- introspection ---------------------------------------------------

    def stats(self) -> dict:
        with self._lock:
            return {
                "oracle_address": ORACLE_ADDRESS,
                "chains": sorted(ORACLE_CHAINS),
                "cache_size": len(self._cache),
                "lookups": self._calls,
                "sanctioned_hits": self._hits,
                "last_error": self._last_error,
            }


# Global instance — mirrors the other compliance singletons.
chainalysis_oracle = ChainalysisSanctionsOracle()
