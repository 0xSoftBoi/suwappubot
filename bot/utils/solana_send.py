"""Building and broadcasting the Solana transfers the server signs. [MONEY-PATH]"""

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Optional

from solana.exceptions import SolanaRpcException
from solana.rpc.async_api import AsyncClient
from solana.rpc.core import RPCException
from solders.instruction import Instruction
from solders.pubkey import Pubkey
from solders.rpc.errors import (
    InvalidParamsMessage,
    InvalidRequestMessage,
    MethodNotFoundMessage,
    MinContextSlotNotReachedMessage,
    NodeUnhealthyMessage,
    RpcCustomErrorFieldless,
    SendTransactionPreflightFailureMessage,
    UnsupportedTransactionVersionMessage,
)
from solders.system_program import ID as SYSTEM_PROGRAM_ID
from solders.transaction_status import TransactionErrorFieldless
from spl.token.constants import TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID
from spl.token.instructions import (
    create_idempotent_associated_token_account,
    get_associated_token_address,
    transfer_checked,
)
from spl.token.models import TransferCheckedParams

# Errors with which a node answers sendTransaction before it forwards anything.
_REFUSALS = (
    InvalidParamsMessage,
    InvalidRequestMessage,
    MethodNotFoundMessage,
    MinContextSlotNotReachedMessage,
    NodeUnhealthyMessage,
    SendTransactionPreflightFailureMessage,
    UnsupportedTransactionVersionMessage,
)
_FIELDLESS_REFUSALS = (
    RpcCustomErrorFieldless.TransactionSignatureVerificationFailure,
    RpcCustomErrorFieldless.TransactionSignatureLenMismatch,
)


class SolanaReplyUnreadable(RuntimeError):
    """The node answered, but not with anything that says what it did."""


class _Client(AsyncClient):
    """AsyncClient whose failures can all be caught with ``except Exception``.

    solders panics on an error reply that lacks the ``data`` it expects, such as
    HTTP 200 with -32005 "rate limited". pyo3 raises a panic as a BaseException,
    which would kill the background task or the batch that made the call.
    """

    def __init__(self, url: str) -> None:
        super().__init__(url, max_transport_retries=0)
        make_request = self._provider.make_request

        async def without_panics(body: Any, parser: Any) -> Any:
            try:
                return await make_request(body, parser)
            except BaseException as e:
                if type(e).__name__ != "PanicException":
                    raise
                raise SolanaReplyUnreadable("The Solana node sent an unreadable reply") from None

        self._provider.make_request = without_panics  # type: ignore[method-assign]


@asynccontextmanager
async def solana_client(url: Optional[str] = None) -> AsyncIterator[AsyncClient]:
    """RPC client for every Solana call around a send. The library's silent second
    attempt is off: after a lost first reply, a refusal of the second would not
    mean nothing was sent."""
    from bot.services.rpc_manager import rpc_manager

    async with _Client(url or rpc_manager.get_rpc_url("solana")) as client:
        try:
            yield client
        except SolanaRpcException as e:
            # Drop the chained HTTP error: it carries the RPC URL and its key.
            cause = type(e.__cause__).__name__
            raise RuntimeError(f"Could not reach the Solana network ({cause})") from None


def solana_refusal_reason(exc: Exception) -> Optional[str]:
    """Why the node refused a transaction, or None if it may have reached the network.

    Only valid for a client from ``solana_client``.
    """
    if isinstance(exc, RPCException):
        error = exc.args[0] if exc.args else None
        if (
            isinstance(error, SendTransactionPreflightFailureMessage)
            and error.data.err == TransactionErrorFieldless.AlreadyProcessed
        ):
            return None  # these very bytes are on-chain
        if isinstance(error, _REFUSALS):
            return error.message
        if isinstance(error, RpcCustomErrorFieldless) and error in _FIELDLESS_REFUSALS:
            return str(error)
        return None
    # The gateway turned the request away (auth, rate limit).
    status = getattr(getattr(exc.__cause__, "response", None), "status_code", None)
    return f"HTTP {status}" if status in (401, 403, 429) else None


async def spl_transfer_instructions(
    client: AsyncClient,
    *,
    sender: Pubkey,
    mint: Pubkey,
    recipient: Pubkey,
    amount_raw: int,
    decimals: int,
) -> list[Instruction]:
    """Instructions that move ``amount_raw`` of ``mint`` from ``sender`` to ``recipient``.

    A recipient that never held the token gets its token account created first; the
    sender pays the rent (about 0.002 SOL). Raises ValueError, before anything is
    signed, for a destination from which the tokens could not be moved again.
    """
    if amount_raw <= 0:
        raise ValueError("Amount is too small to send")

    mint_account, recipient_account = (await client.get_multiple_accounts([mint, recipient])).value
    token_programs = (TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID)
    if mint_account is None or mint_account.owner not in token_programs:
        raise ValueError("Token not found on Solana")
    if recipient_account is not None and recipient_account.owner in token_programs:
        raise ValueError("That is a token address, not a wallet address")

    program_id = mint_account.owner
    source = get_associated_token_address(sender, mint, program_id)
    dest = get_associated_token_address(recipient, mint, program_id)

    instructions = []
    if (await client.get_account_info(dest)).value is None:
        # Never create a token account for an address that no key can sign for.
        is_wallet = (
            recipient_account.owner == SYSTEM_PROGRAM_ID
            if recipient_account is not None
            else recipient.is_on_curve()
        )
        if not is_wallet:
            raise ValueError("That address is not a wallet and can't receive this token")
        instructions.append(
            create_idempotent_associated_token_account(sender, recipient, mint, program_id)
        )
    # transfer_checked makes the network verify the mint and its decimals.
    instructions.append(
        transfer_checked(
            TransferCheckedParams(
                program_id=program_id,
                source=source,
                mint=mint,
                dest=dest,
                owner=sender,
                amount=amount_raw,
                decimals=decimals,
            )
        )
    )
    return instructions
