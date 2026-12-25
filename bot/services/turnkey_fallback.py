"""
Fallback signing service with circuit breaker for Turnkey outages.

When Turnkey is down, signs transactions locally using KMS-encrypted backup keys.
When Turnkey answers and refuses, that is final: the backup key is not used.
"""

import logging
import time
from enum import Enum
from typing import Optional

from bot.services.turnkey_client import is_turnkey_refusal
from bot.services.turnkey_client import TurnkeyAPIError
from bot.utils.envelope_crypto import run_key_op


def _zeroize_str(value: str) -> None:
    """Best-effort, NOT a guarantee: Python ``str`` is immutable, so this cannot
    erase the original key string or copies derived from it (they live until GC).
    Treat it as defense-in-depth only.

    Delegates to wallet.py's implementation, imported lazily so this module
    (which wallet.py itself imports from inside its signing functions) stays
    free of an import cycle. Guarded so it can never raise into a signing
    path: the key must be scrubbed even when signing throws.
    """
    try:
        from bot.services.wallet import _zeroize_str as _impl

        _impl(value)
    except Exception:  # pragma: no cover - never break signing to scrub
        pass


logger = logging.getLogger(__name__)


class CircuitState(str, Enum):
    CLOSED = "closed"  # Normal — using Turnkey
    OPEN = "open"  # Turnkey down — using local backup
    HALF_OPEN = "half_open"  # Testing if Turnkey recovered


class CircuitBreaker:
    """
    Circuit breaker for Turnkey API calls.

    CLOSED → OPEN after `threshold` consecutive failures.
    OPEN → HALF_OPEN after `recovery_timeout` seconds.
    HALF_OPEN → CLOSED after `success_threshold` consecutive successes.
    HALF_OPEN → OPEN on any failure.
    """

    def __init__(self, threshold: int = 3, recovery_timeout: int = 300, success_threshold: int = 2):
        self.threshold = threshold
        self.recovery_timeout = recovery_timeout
        self.success_threshold = success_threshold
        self._state = CircuitState.CLOSED
        self._failure_count = 0
        self._success_count = 0
        self._last_failure_time: float = 0

    @property
    def state(self) -> CircuitState:
        if self._state == CircuitState.OPEN:
            if time.time() - self._last_failure_time >= self.recovery_timeout:
                self._state = CircuitState.HALF_OPEN
                self._success_count = 0
                logger.info("Circuit breaker → HALF_OPEN (testing Turnkey)")
        return self._state

    @property
    def is_open(self) -> bool:
        return self.state == CircuitState.OPEN

    def record_failure(self):
        self._failure_count += 1
        self._last_failure_time = time.time()
        if self._state == CircuitState.HALF_OPEN:
            self._state = CircuitState.OPEN
            logger.warning("Circuit breaker → OPEN (Turnkey still failing)")
        elif self._failure_count >= self.threshold:
            self._state = CircuitState.OPEN
            logger.warning(f"Circuit breaker → OPEN after {self._failure_count} failures")

    def record_success(self):
        if self._state == CircuitState.HALF_OPEN:
            self._success_count += 1
            if self._success_count >= self.success_threshold:
                self._state = CircuitState.CLOSED
                self._failure_count = 0
                logger.info("Circuit breaker → CLOSED (Turnkey recovered)")
        else:
            self._failure_count = 0

    def reset(self):
        self._state = CircuitState.CLOSED
        self._failure_count = 0
        self._success_count = 0


# Global circuit breaker instance
_circuit_breaker: Optional[CircuitBreaker] = None


def get_circuit_breaker() -> CircuitBreaker:
    global _circuit_breaker
    if _circuit_breaker is None:
        from bot.config.settings import settings

        _circuit_breaker = CircuitBreaker(
            threshold=getattr(settings, "turnkey_circuit_breaker_threshold", 3),
            recovery_timeout=getattr(settings, "turnkey_circuit_breaker_recovery_seconds", 300),
        )
    return _circuit_breaker


def should_use_fallback() -> bool:
    """Check if we should use fallback signing (local backup keys)."""
    from bot.config.settings import settings

    mode = getattr(settings, "turnkey_fallback_mode", "auto")

    if mode == "disabled":
        return False
    if mode == "manual":
        return True
    # auto mode — use circuit breaker
    return get_circuit_breaker().is_open


async def sign_evm_with_fallback(wallet_service, wallet, transaction: dict) -> str:
    """
    Sign an EVM transaction with Turnkey fallback.

    Tries Turnkey first; on an outage, falls back to local signing using backup key.
    """
    from bot.config.settings import settings
    from bot.services.wallet import InvalidTransactionError

    if not getattr(settings, "turnkey_fallback_enabled", True):
        # Not sign_evm_transaction: that routes back here (infinite recursion).
        return await wallet_service._sign_evm_via_turnkey(wallet, transaction)

    if not wallet.is_turnkey_wallet:
        return await run_key_op(wallet_service._sign_evm_local, wallet, transaction)

    if should_use_fallback():
        return await run_key_op(_sign_evm_local, wallet_service, wallet, transaction)

    try:
        result = await wallet_service._sign_evm_via_turnkey(wallet, transaction)
        get_circuit_breaker().record_success()
        return result
    except InvalidTransactionError:
        # The tx itself is unsignable (e.g. missing chainId), not a Turnkey outage:
        # never trip the breaker or retry with the local key, which would sign it.
        # Turnkey misconfiguration (ValueError from the client) still falls back.
        raise
    except (TurnkeyAPIError, Exception) as e:
        if is_turnkey_refusal(e):
            # A refusal is an answer, not an outage: no backup key, no breaker trip.
            logger.warning(f"Turnkey refused EVM signing: {e}")
            raise
        get_circuit_breaker().record_failure()
        logger.warning(f"Turnkey EVM signing failed, trying backup: {e}")
        if wallet.encrypted_private_key and wallet.encrypted_private_key != "turnkey_managed":
            return await run_key_op(_sign_evm_local, wallet_service, wallet, transaction)
        raise


async def sign_typed_data_with_fallback(wallet_service, wallet, typed_data: dict) -> str:
    """Sign EIP-712 typed data with Turnkey fallback."""
    from bot.config.settings import settings

    if not getattr(settings, "turnkey_fallback_enabled", True):
        return await wallet_service.sign_typed_data(wallet, typed_data)

    if not wallet.is_turnkey_wallet:
        return await run_key_op(wallet_service._sign_typed_data_local, wallet, typed_data)

    if should_use_fallback():
        return await run_key_op(_sign_typed_data_local, wallet_service, wallet, typed_data)

    try:
        result = await wallet_service._sign_typed_data_via_turnkey(wallet, typed_data)
        get_circuit_breaker().record_success()
        return result
    except (TurnkeyAPIError, Exception) as e:
        if is_turnkey_refusal(e):
            # A refusal is an answer, not an outage: no backup key, no breaker trip.
            logger.warning(f"Turnkey refused typed data signing: {e}")
            raise
        get_circuit_breaker().record_failure()
        logger.warning(f"Turnkey typed data signing failed, trying backup: {e}")
        if wallet.encrypted_private_key and wallet.encrypted_private_key != "turnkey_managed":
            return await run_key_op(_sign_typed_data_local, wallet_service, wallet, typed_data)
        raise


async def sign_solana_with_fallback(wallet_service, wallet, transaction_bytes: bytes) -> bytes:
    """Sign a Solana transaction with Turnkey fallback."""
    from bot.config.settings import settings

    if not getattr(settings, "turnkey_fallback_enabled", True):
        return await wallet_service.sign_solana_transaction(wallet, transaction_bytes)

    if not wallet.is_turnkey_wallet:
        return await run_key_op(wallet_service._sign_solana_local, wallet, transaction_bytes)

    if should_use_fallback():
        return await run_key_op(_sign_solana_local, wallet_service, wallet, transaction_bytes)

    try:
        result = await wallet_service._sign_solana_via_turnkey(wallet, transaction_bytes)
        get_circuit_breaker().record_success()
        return result
    except (TurnkeyAPIError, Exception) as e:
        if is_turnkey_refusal(e):
            # A refusal is an answer, not an outage: no backup key, no breaker trip.
            logger.warning(f"Turnkey refused Solana signing: {e}")
            raise
        get_circuit_breaker().record_failure()
        logger.warning(f"Turnkey Solana signing failed, trying backup: {e}")
        if wallet.encrypted_private_key and wallet.encrypted_private_key != "turnkey_managed":
            return await run_key_op(_sign_solana_local, wallet_service, wallet, transaction_bytes)
        raise


# --- Local signing helpers using backup keys ---


def _get_backup_private_key(wallet) -> str:
    """Decrypt the backup private key from a Turnkey wallet.

    Logged by the backup-key access guard but not capped (enforce=False), so signing
    keeps working for as long as Turnkey is down.
    """
    from bot.services.wallet import decrypt_backup_key

    return decrypt_backup_key(wallet, source="turnkey_fallback", enforce=False)


def _sign_evm_local(wallet_service, wallet, transaction: dict) -> str:
    """Sign EVM transaction using backup key."""
    from eth_account import Account

    private_key = _get_backup_private_key(wallet)
    if not private_key.startswith("0x"):
        private_key = "0x" + private_key

    logger.info(f"Signing EVM tx locally (fallback) for wallet {wallet.address[:10]}...")
    try:
        signed = Account.sign_transaction(transaction, private_key)
        return signed.raw_transaction.hex()
    finally:
        # Best-effort only (str is immutable): this does NOT wipe the key from
        # memory, it just mirrors wallet.py::_sign_evm_local. The plaintext key
        # lives until GC regardless.
        _zeroize_str(private_key)


def _sign_typed_data_local(wallet_service, wallet, typed_data: dict) -> str:
    """Sign EIP-712 typed data using backup key."""
    from eth_account import Account
    from eth_account.messages import encode_typed_data

    private_key = _get_backup_private_key(wallet)
    if not private_key.startswith("0x"):
        private_key = "0x" + private_key

    logger.info(f"Signing typed data locally (fallback) for wallet {wallet.address[:10]}...")
    try:
        account = Account.from_key(private_key)
        encoded_message = encode_typed_data(full_message=typed_data)
        signed = account.sign_message(encoded_message)
        return signed.signature.hex()
    finally:
        _zeroize_str(private_key)


def _sign_solana_local(wallet_service, wallet, transaction_bytes: bytes) -> bytes:
    """Sign Solana transaction using backup key."""
    import json
    import base58
    from solders.keypair import Keypair
    from solders.transaction import VersionedTransaction

    private_key = _get_backup_private_key(wallet)

    key_buf = None
    try:
        try:
            key_buf = bytearray(base58.b58decode(private_key))
        except Exception:
            key_buf = bytearray(json.loads(private_key))

        logger.info(f"Signing Solana tx locally (fallback) for wallet {wallet.address[:10]}...")
        keypair = Keypair.from_bytes(bytes(key_buf))
        tx = VersionedTransaction.from_bytes(transaction_bytes)
        tx.sign([keypair])
        return bytes(tx)
    finally:
        # Wipe the decoded key material in place (bytearray is mutable, unlike
        # the str) and scrub the string form, even if signing raises.
        if key_buf is not None:
            for i in range(len(key_buf)):
                key_buf[i] = 0
        _zeroize_str(private_key)
