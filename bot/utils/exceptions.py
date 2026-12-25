"""Structured exception taxonomy for suwappubot.

Using typed error codes instead of bare string messages lets downstream code
(alerting, retry logic, client error responses) make decisions based on error
category rather than parsing human-readable text.
"""

from enum import IntEnum
from typing import Optional, Dict, Any


class ErrorCode(IntEnum):
    # Quote / routing
    PROVIDER_TIMEOUT = 1001
    PROVIDER_RATE_LIMIT = 1002
    NO_ROUTE_FOUND = 1003
    INSUFFICIENT_LIQUIDITY = 1004
    PRICE_IMPACT_TOO_HIGH = 1005

    # Execution
    CHAIN_NOT_SUPPORTED = 2001
    TOKEN_NOT_SUPPORTED = 2002
    INSUFFICIENT_BALANCE = 2003
    INSUFFICIENT_GAS = 2004
    APPROVAL_FAILED = 2005
    TRANSACTION_REVERTED = 2006
    SLIPPAGE_EXCEEDED = 2007
    SIMULATION_FAILED = 2008

    # Wallet / signing
    WALLET_NOT_FOUND = 3001
    SIGNING_FAILED = 3002
    DECRYPTION_FAILED = 3003

    # Infrastructure
    RPC_ERROR = 4001
    DB_ERROR = 4002
    CACHE_ERROR = 4003
    SCREENING_UNAVAILABLE = 4004

    # Generic
    UNKNOWN = 9999


class SwapError(Exception):
    """Raised when a swap operation fails.

    Carries a machine-readable ``code`` so alerting and retry logic can act on
    error category rather than parsing the human-readable ``message``.
    """

    def __init__(
        self,
        message: str,
        code: ErrorCode = ErrorCode.UNKNOWN,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.details: Dict[str, Any] = details or {}

    def __repr__(self) -> str:
        return f"SwapError({self.code.name}={self.code.value}, {self.args[0]!r})"


class SwapBroadcastUnknown(SwapError):
    """A signed swap tx was sent but the node's answer was lost (timeout, 5xx, ...).

    The tx may or may not be live. Callers must NOT re-sign or retry, and must
    NOT fall back to another execution path that broadcasts its own
    transaction; the locally computed ``tx_hash`` lets reconciliation find the
    outcome.

    ``leg`` says WHICH transaction that hash belongs to. Only ``leg == "swap"``
    may be adopted as a swap row's ``tx_hash``. An approval or permit leg gets
    its own label, because stamping an approval's hash onto the swap row would
    be read by tx_poller as the swap itself: the approval mines with status
    0x1 and the row is written COMPLETED for a swap that was never broadcast.
    Same vocabulary as the ``intended_tx_leg`` marker.
    """

    def __init__(self, tx_hash: str, reason: str = "", leg: str = "swap") -> None:
        super().__init__(
            f"Swap broadcast outcome unknown (tx_hash={tx_hash}): the transaction may "
            f"already be on-chain; do not retry. {reason}".strip()
        )
        self.tx_hash = tx_hash
        self.outcome = "unknown"
        self.leg = leg


class ScreeningUnavailableError(SwapError):
    """Sanctions screening could not run, so the swap was not started.

    An outage, not a verdict on any address: nothing was signed or recorded, and
    the same request can be retried once the sanctions list has loaded.
    """

    def __init__(self) -> None:
        super().__init__(
            "Sanctions screening is temporarily unavailable, so nothing was sent. "
            "Please try again in a few minutes.",
            code=ErrorCode.SCREENING_UNAVAILABLE,
        )


class ValidationError(Exception):
    """Error during validation."""


class WalletError(Exception):
    """Error during wallet operations."""


class APIError(Exception):
    """Error from external API."""


class RateLimitError(Exception):
    """Rate limit exceeded."""


class WithdrawalRejected(ValueError):
    """The withdrawal breaks a rule and nothing was sent. The message is for the user."""
