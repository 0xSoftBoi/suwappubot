"""Pending wallet sign-in challenges (SIWE / Sign-In-With-Solana).

A challenge is written when the wallet asks for a message to sign and taken exactly once
when the signature comes back. Records live in Redis, so a redeploy does not drop a sign-in
that is in flight and any replica can finish what another one started.

When Redis is absent, or a write to it fails, the record is kept in this process instead.
Sign-in then still works, with the limits process memory has: a restart drops the pending
challenges held there and another replica cannot see them (the user signs again). It is
never less strict: each nonce lives in exactly one of the two stores, so falling back
cannot make a nonce usable twice.
"""

import hashlib
import logging
import secrets
import time
from typing import Any, Callable, Dict, Optional, Tuple

from bot.utils.redis_cache import redis_cache

logger = logging.getLogger(__name__)

CHALLENGE_TTL_SECONDS = 600

# Bound on the in-process fallback. Every record has the same TTL, so insertion order is
# expiry order and the first entry is always the next one to expire.
MAX_LOCAL_CHALLENGES = 10_000

_local: Dict[str, Dict[str, Any]] = {}


class ChallengeStoreUnavailable(Exception):
    """Redis could not answer, so whether the challenge is unused cannot be known."""


def _key(nonce: str) -> str:
    # Hashed so that the nonce never reaches a log line or a Redis key listing, and so that
    # a client-supplied nonce of any length or alphabet maps to a fixed-size key.
    return "wallet_auth:challenge:" + hashlib.sha256(nonce.encode("utf-8", "replace")).hexdigest()


def purge_expired() -> int:
    """Drop expired records from the in-process fallback. Redis expires its own."""
    now = time.time()
    expired = [key for key, record in _local.items() if now > record["expires_at"]]
    for key in expired:
        _local.pop(key, None)
    return len(expired)


async def issue(build: Callable[[str], Dict[str, Any]]) -> Tuple[str, Dict[str, Any]]:
    """Store the record ``build(nonce)`` returns under a fresh nonce; return both.

    The record must be JSON-serialisable and carry ``expires_at`` (epoch seconds).
    """
    # EIP-4361 / SIWS require an alphanumeric nonce. token_urlsafe() may emit '-'/'_'.
    nonce = secrets.token_hex(16)
    record = build(nonce)
    if await redis_cache.set_shared(_key(nonce), record, ttl_seconds=CHALLENGE_TTL_SECONDS):
        return nonce, record

    # A write that timed out may still have reached Redis. Use a new nonce for the local
    # copy so that no nonce can ever be taken once from each store.
    nonce = secrets.token_hex(16)
    record = build(nonce)
    if len(_local) >= MAX_LOCAL_CHALLENGES:
        purge_expired()
        while len(_local) >= MAX_LOCAL_CHALLENGES:
            _local.pop(next(iter(_local)))
    _local[_key(nonce)] = record
    return nonce, record


async def take(nonce: str) -> Optional[Dict[str, Any]]:
    """Atomically remove and return the record for ``nonce``.

    None when the nonce is unknown, already used or expired. Concurrent callers never both
    get the record: Redis uses GETDEL and the local pop has no await in it. Raises
    ChallengeStoreUnavailable when Redis fails, because the answer is then unknown.
    """
    key = _key(nonce)
    record = _local.pop(key, None)
    if record is None:
        try:
            record = await redis_cache.get_del(key)
        except Exception as exc:
            raise ChallengeStoreUnavailable(type(exc).__name__) from exc
    if not isinstance(record, dict):
        return None
    if time.time() > record["expires_at"]:
        logger.warning("Auth verification failed: challenge expired")
        return None
    return record
