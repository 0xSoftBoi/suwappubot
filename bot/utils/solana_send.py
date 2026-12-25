"""Building and broadcasting the Solana transfers the server signs. [MONEY-PATH]"""

import logging
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Optional

from solana.exceptions import SolanaRpcException
from solana.rpc.async_api import AsyncClient
from solana.rpc.commitment import Finalized
from solana.rpc.core import RPCException
from solders.account import Account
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
from solders.signature import Signature
from solders.system_program import ID as SYSTEM_PROGRAM_ID
from solders.system_program import TransferParams, transfer
from solders.transaction_status import TransactionDetails, TransactionErrorFieldless
from spl.token.constants import TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID
from spl.token.instructions import (
    create_idempotent_associated_token_account,
    get_associated_token_address,
    transfer_checked,
)
from spl.token.models import TransferCheckedParams

from bot.utils.exceptions import WithdrawalRejected

logger = logging.getLogger(__name__)

# In the notes of a withdrawal that paid for the recipient's token account.
FUNDED_ACCOUNT_NOTE = "solana_token_account_funded"
_EXPIRY_NOTE = "solana_last_valid_block_height:"
_TOKEN_PROGRAMS = (TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID)
_TOKEN_ACCOUNT_OWNER = slice(32, 64)  # after the mint, same in both programs
_BLOCKHASH_LIFETIME = 150  # blocks
# One more lifetime, for a height reported a little low or a node that lags.
_EXPIRY_MARGIN = 150
_BLOCK_SEARCH_SLOTS = 20  # some slots have no block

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


def expiry_note(last_valid_block_height: int) -> str:
    """What to write into a withdrawal row's notes so that it can expire."""
    return f"{_EXPIRY_NOTE}{last_valid_block_height}"


def noted_expiry(notes: Optional[str]) -> Optional[int]:
    """The height ``expiry_note`` wrote, or None."""
    for line in (notes or "").splitlines():
        height = line.removeprefix(_EXPIRY_NOTE)
        if height != line and height.isdecimal():
            return int(height)
    return None


async def _finds_older_signature(client: AsyncClient, slot: int) -> bool:
    """True if the node's history search finds a transaction from just after ``slot``."""
    blocks = (await client.get_blocks(slot, slot + _BLOCK_SEARCH_SLOTS)).value
    if not blocks:
        return False
    block = (
        await client.get_block(
            blocks[0],
            max_supported_transaction_version=0,
            transaction_details=TransactionDetails.Signatures,
            rewards=False,
            commitment=Finalized,
        )
    ).value
    if block is None or not block.signatures:
        return False
    known = await client.get_signature_statuses(
        [block.signatures[0]], search_transaction_history=True
    )
    return known.value[0] is not None


async def can_never_land(signature: str, last_valid_block_height: int) -> bool:
    """True only if ``signature`` is not on-chain and its blockhash has expired.

    The caller refunds on True, so everything short of proof is False. An endpoint
    counts only if its finalized chain is past the expiry by ``_EXPIRY_MARGIN`` and
    its history reaches back to before the transaction was signed (a node that has
    pruned those blocks also answers "not found").

    Two such endpoints must agree. Every configured endpoint counts towards that,
    also one that errors or is parked: it proves nothing, but it doesn't turn the
    other one's word into proof either. Where only one is configured, it must also
    find a transaction older than this one.
    """
    from bot.services.rpc_manager import rpc_manager

    urls = list(dict.fromkeys(rpc_manager.get_all_urls("solana")))
    needed = 1 if len(urls) == 1 else 2
    agreed = 0
    for url in urls:
        try:
            async with solana_client(url) as client:
                epoch = (await client.get_epoch_info(Finalized)).value
                if epoch.block_height <= last_valid_block_height + _EXPIRY_MARGIN:
                    return False
                # Blocks since signing, doubled because some slots have no block.
                age = epoch.block_height - last_valid_block_height + _BLOCKHASH_LIFETIME
                before_signing = epoch.absolute_slot - 2 * age
                if (await client.get_first_available_block()).value > before_signing:
                    continue
                status = (
                    await client.get_signature_statuses(
                        [Signature.from_string(signature)], search_transaction_history=True
                    )
                ).value[0]
                if status is not None:
                    return False
                if needed == 1 and not await _finds_older_signature(client, before_signing):
                    continue
        except Exception as e:
            # Type only: HTTP errors carry the RPC URL and its key.
            logger.warning("Solana expiry check of %s failed: %s", signature, type(e).__name__)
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


def _check_wallet(address: Pubkey, account: Optional[Account]) -> None:
    """Raise WithdrawalRejected unless ``address`` can move what it is sent. An address
    without an account yet must at least be one that a key can sign for."""
    if account is None:
        is_wallet = address.is_on_curve()
    else:
        is_wallet = account.owner == SYSTEM_PROGRAM_ID and not account.executable
    if is_wallet:
        return
    if account is not None and account.owner in _TOKEN_PROGRAMS:
        raise WithdrawalRejected("That is a token address, not a wallet address")
    raise WithdrawalRejected("That address is not a wallet, so what it receives could be lost")


async def sol_transfer_instructions(
    client: AsyncClient, *, sender: Pubkey, recipient: Pubkey, lamports: int
) -> list[Instruction]:
    """Instructions that move SOL. Raises like ``spl_transfer_instructions``."""
    if lamports <= 0:
        raise WithdrawalRejected("Amount is too small to send")
    _check_wallet(recipient, (await client.get_account_info(recipient)).value)
    return [transfer(TransferParams(from_pubkey=sender, to_pubkey=recipient, lamports=lamports))]


async def spl_transfer_instructions(
    client: AsyncClient,
    *,
    sender: Pubkey,
    mint: Pubkey,
    recipient: Pubkey,
    amount_raw: int,
    decimals: int,
) -> tuple[list[Instruction], bool]:
    """Instructions that move ``amount_raw`` of ``mint`` from ``sender`` to ``recipient``,
    and whether they open a token account at the sender's expense.

    A recipient that never held the token gets its token account created first; the
    sender pays the rent (about 0.002 SOL). Raises WithdrawalRejected, before anything
    is signed, for a destination from which the tokens could not be moved again.

    The account is created only if it is missing now. If it is closed before the
    transfer lands, the transfer fails; creating it anyway would pay that rent without
    the caller's limits on it.
    """
    if amount_raw <= 0:
        raise WithdrawalRejected("Amount is too small to send")

    mint_account, recipient_account = (await client.get_multiple_accounts([mint, recipient])).value
    if mint_account is None or mint_account.owner not in _TOKEN_PROGRAMS:
        raise WithdrawalRejected("Token not found on Solana")
    _check_wallet(recipient, recipient_account)

    program_id = mint_account.owner
    source = get_associated_token_address(sender, mint, program_id)
    dest = get_associated_token_address(recipient, mint, program_id)

    instructions = []
    dest_account = (await client.get_account_info(dest)).value
    opens_account = dest_account is None
    if dest_account is not None and dest_account.data[_TOKEN_ACCOUNT_OWNER] != bytes(recipient):
        # Token accounts can be handed over to another owner.
        raise WithdrawalRejected("That wallet no longer controls its account for this token")
    if opens_account:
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
    return instructions, opens_account
