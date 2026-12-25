"""Hot wallet management service for custodial operations."""

import asyncio
import logging
import math
import os
from typing import Any, Optional, Tuple
from decimal import Decimal, localcontext
from datetime import datetime, timedelta, timezone
from web3 import Web3
from eth_account import Account
import aiohttp
import base58
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError

from bot.config.settings import settings
from bot.services.rpc_manager import rpc_manager
from bot.config.chains import apply_min_gas_price, get_chain_by_name
from bot.config.tokens import get_token_address, NATIVE_TOKEN_ADDRESS
from bot.utils.encryption import encrypt_private_key
from bot.utils.envelope_crypto import (
    encrypt_private_key_v2,
    encode_for_db,
    get_private_key_with_auto_migrate,
    SCHEME_LEGACY_FERNET_V1,
    SCHEME_KMS_AESGCM_V2,
)
from bot.models.custodial import (
    HotWallet,
    CustodialBalance,
    CustodialTransaction,
    TransactionType,
    TransactionStatus,
)
from database.db import get_session
from bot.utils.http_client import get_session as get_http_session

logger = logging.getLogger(__name__)

# Marker written into CustodialTransaction.notes by withdraw surfaces whose
# funding source is the USER's OWN on-chain wallet rather than a custodial
# ledger balance (today: the WhatsApp custodial_flow withdraw).
#
# Those surfaces never call reserve_custodial_balance — there is no ledger
# debit backing the send — so the withdraw reconciler must NOT credit the
# custodial balance when it resolves one of their rows as never-confirmed.
# Doing so would hand the user funds that were never reserved. Marked rows
# still transition PENDING -> FAILED; only the ledger credit is skipped.
SELF_CUSTODY_NO_LEDGER_REFUND = "self_custody:no_ledger_refund"


class WithdrawalsPausedError(RuntimeError):
    """Raised when a withdrawal is attempted while the kill-switch is off."""


def _assert_withdrawals_enabled() -> None:
    """Shared server-side kill-switch for ALL withdraw surfaces (web + bot).

    Enforced here, inside send_native_token/send_token, so every caller
    (terminal API route, Telegram bot handler, future surfaces) honors the
    same TERMINAL_WITHDRAW_ENABLED toggle without needing to duplicate the
    check at each call site. Set TERMINAL_WITHDRAW_ENABLED=false to pause
    withdrawals instantly without a redeploy (deposits are unaffected).
    """
    enabled = os.getenv("TERMINAL_WITHDRAW_ENABLED", "true").strip().lower() not in (
        "false",
        "0",
        "no",
        "off",
    )
    if not enabled:
        raise WithdrawalsPausedError(
            "Withdrawals are temporarily paused. Please try again shortly."
        )


class ComplianceBlockedError(RuntimeError):
    """Raised when a withdrawal recipient fails sanctions screening."""


def _assert_recipient_compliant(
    to_address: str, chain_name: str, token_address: Optional[str] = None
) -> None:
    """Sanctions-screen a withdrawal recipient before any funds move.

    Placed beside the withdrawal kill-switch, inside send_native_token/send_token,
    so EVERY withdraw surface (terminal API route, Telegram handler, future ones)
    is covered without duplicating the check per call site.

    Previously ``compliance_service.screen`` had exactly ONE call site —
    ``SwapEngine.execute_swap`` — so withdrawals, the most obvious
    funds-leave-the-platform path, were screened by nothing on every chain.

    Only ``to_address`` (the actual recipient) is screened — ``token_address``
    is accepted for the caller's context/logging but deliberately NOT passed
    to ``compliance_service.screen``. A token *contract* address is not where
    funds end up, so screening it as if it were a recipient produced no
    compliance value and only risked false blocks on legitimate token
    contracts.

    Behaviour follows ``COMPLIANCE_MODE``:
      * ``DISABLED`` — skips entirely (today's default).
      * ``MONITOR``  — logs violations but allows the withdrawal, AND fails
        OPEN on screener *errors* (an outage in the screener must not become
        an outage in the product when we're not even enforcing yet).
      * ``ENFORCE``  — raises on a real blocklist hit, AND fails CLOSED on
        screener errors: if the screener itself is unavailable/throws while
        enforcement is on, we cannot prove the recipient is clean, so the
        withdrawal is blocked rather than silently let through.
    """
    from bot.services.compliance import compliance_service

    if not compliance_service.enabled:
        return
    try:
        result = compliance_service.screen(
            recipient=to_address,
            chain=chain_name,
        )
    except Exception as e:  # noqa: BLE001 — screener failure itself, not a verdict
        mode = getattr(compliance_service, "mode", None)
        if mode is not None and getattr(mode, "value", None) == "enforce":
            logger.error(
                "Compliance screening errored for %s on %s while ENFORCE is active — "
                "failing CLOSED: %s",
                to_address,
                chain_name,
                e,
            )
            raise ComplianceBlockedError(
                "Compliance screening is temporarily unavailable; withdrawal blocked "
                "until it recovers."
            ) from e
        logger.warning("Compliance screening errored for %s on %s: %s", to_address, chain_name, e)
        return

    if not result.allowed:
        raise ComplianceBlockedError(result.reason or "Recipient failed compliance screening.")


class WithdrawalRefused(RuntimeError):
    """A withdrawal was refused before anything was debited or sent.

    ``code`` is a stable machine-readable reason; ``str(exc)`` is safe to show
    to the user.
    """

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# A PENDING withdrawal younger than this blocks the user from opening another
# one. Same window as WhatsApp's UNRESOLVED_WITHDRAW_BLOCK_MINUTES.
UNRESOLVED_WITHDRAWAL_BLOCK = timedelta(minutes=30)

# How long an unconfirmed withdrawal keeps the hot wallet's next nonce reserved.
UNCONFIRMED_NONCE_WINDOW = timedelta(minutes=10)


class PostBroadcastAmbiguous(RuntimeError):
    """Raised when the actual node broadcast call (send_raw_transaction /
    send_transaction) itself failed or threw AFTER the transaction may
    already have been accepted/propagated by the node (read timeout, dropped
    HTTP response, "already known", transient 5xx, etc).

    This is intentionally distinct from every other failure in the send path
    (nonce fetch, gas estimation, signing) which fail BEFORE anything is ever
    broadcast and are therefore safe to refund. Callers MUST NOT refund the
    reservation or release/delete an idempotency placeholder when they catch
    this — the reconciler (bot/services/withdraw_reconciler.py) is the only
    thing allowed to resolve it, by checking real chain state.
    """

    def __init__(self, message: str, tx_hash: Optional[str] = None):
        super().__init__(message)
        self.tx_hash = tx_hash


def quantize_to_decimals(amount: Decimal, decimals: int) -> Decimal:
    """Floor ``amount`` to the token's on-chain precision (ROUND_DOWN), so the
    ledger debit and the on-chain integer amount (``int(amount * 10**decimals)``)
    always agree exactly. Rounding DOWN (never up) ensures we never send more
    on-chain than we reserved in the ledger."""
    from decimal import ROUND_DOWN

    if decimals is None:
        return amount
    quantum = Decimal(1).scaleb(-decimals)
    return amount.quantize(quantum, rounding=ROUND_DOWN)


class HotWalletService:
    """Service for managing hot wallets and custodial balances."""

    def _get_web3(self, chain_name: str) -> Web3:
        """Get Web3 instance for a chain via RPCManager."""
        from bot.services.rpc_manager import rpc_manager

        return rpc_manager.get_web3(chain_name)

    # === Hot Wallet Management ===

    async def create_hot_wallet(
        self,
        name: str,
        chain_type: str,
        is_deposit_wallet: bool = True,
        is_gas_payer: bool = False,
    ) -> HotWallet:
        """
        Create a new hot wallet.

        Routes to Turnkey if configured, otherwise creates local wallet.
        """
        # Check if Turnkey is configured
        if settings.wallet_provider == "turnkey":
            return await self._create_turnkey_hot_wallet(
                name, chain_type, is_deposit_wallet, is_gas_payer
            )

        # Local hot wallet creation
        return self._create_local_hot_wallet(name, chain_type, is_deposit_wallet, is_gas_payer)

    def _create_local_hot_wallet(
        self,
        name: str,
        chain_type: str,
        is_deposit_wallet: bool,
        is_gas_payer: bool,
    ) -> HotWallet:
        """Create a local hot wallet with encrypted private key."""
        if chain_type == "evm":
            account = Account.create()
            address = account.address
            private_key = account.key.hex()
        elif chain_type == "solana":
            from solders.keypair import Keypair

            keypair = Keypair()
            address = str(keypair.pubkey())
            private_key = base58.b58encode(bytes(keypair)).decode()
        else:
            raise ValueError(f"Unsupported chain type: {chain_type}")

        # Use envelope encryption (v2) or legacy based on settings
        use_v2 = settings.wallet_encryption_scheme == SCHEME_KMS_AESGCM_V2

        if use_v2:
            encrypted = encrypt_private_key_v2(private_key)
            db_fields = encode_for_db(encrypted)
        else:
            db_fields = {
                "encrypted_private_key": encrypt_private_key(private_key, settings.encryption_key),
                "encryption_scheme": SCHEME_LEGACY_FERNET_V1,
                "kms_wrapped_dek": None,
                "aesgcm_nonce": None,
                "kms_key_id": None,
                "key_version": 1,
            }

        with get_session() as session:
            wallet = HotWallet(
                name=name,
                chain_type=chain_type,
                address=address,
                encrypted_private_key=db_fields["encrypted_private_key"],
                encryption_scheme=db_fields["encryption_scheme"],
                kms_wrapped_dek=db_fields.get("kms_wrapped_dek"),
                aesgcm_nonce=db_fields.get("aesgcm_nonce"),
                kms_key_id=db_fields.get("kms_key_id"),
                key_version=db_fields.get("key_version", 1),
                wallet_provider="local",
                is_deposit_wallet=is_deposit_wallet,
                is_gas_payer=is_gas_payer,
            )
            session.add(wallet)
            session.flush()
            wallet_id = wallet.id

        return self.get_hot_wallet_by_id(wallet_id)

    async def _create_turnkey_hot_wallet(
        self,
        name: str,
        chain_type: str,
        is_deposit_wallet: bool,
        is_gas_payer: bool,
    ) -> HotWallet:
        """Create a hot wallet via Turnkey (in main organization)."""
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()

        # Create wallet in main organization (for hot wallets)
        turnkey_wallet = await client.create_wallet(
            wallet_name=f"hot_{name}_{chain_type}",
            chain_type=chain_type,
            organization_id=None,  # Use parent org
        )

        if not turnkey_wallet.address:
            raise RuntimeError("Turnkey hot wallet creation failed: no address returned")

        with get_session() as session:
            wallet = HotWallet(
                name=name,
                chain_type=chain_type,
                address=turnkey_wallet.address,
                # For Turnkey wallets, use a placeholder to satisfy NOT NULL constraints if they exist
                encrypted_private_key="turnkey_managed",
                encryption_scheme="turnkey",
                wallet_provider="turnkey",
                turnkey_wallet_id=turnkey_wallet.wallet_id,
                turnkey_account_id=turnkey_wallet.account_id,
                is_deposit_wallet=is_deposit_wallet,
                is_gas_payer=is_gas_payer,
            )
            session.add(wallet)
            session.flush()
            wallet_id = wallet.id

        logger.info(f"Created Turnkey hot wallet: {turnkey_wallet.address}")
        return self.get_hot_wallet_by_id(wallet_id)

    def import_hot_wallet(
        self,
        name: str,
        chain_type: str,
        private_key: str,
        is_deposit_wallet: bool = True,
        is_gas_payer: bool = False,
    ) -> HotWallet:
        """Import an existing wallet as hot wallet with KMS envelope encryption (v2)."""
        if chain_type == "evm":
            if not private_key.startswith("0x"):
                private_key = "0x" + private_key
            account = Account.from_key(private_key)
            address = account.address
        elif chain_type == "solana":
            from solders.keypair import Keypair

            key_bytes = base58.b58decode(private_key)
            keypair = Keypair.from_bytes(key_bytes)
            address = str(keypair.pubkey())
        else:
            raise ValueError(f"Unsupported chain type: {chain_type}")

        # Use envelope encryption (v2) or legacy based on settings
        use_v2 = settings.wallet_encryption_scheme == SCHEME_KMS_AESGCM_V2

        if use_v2:
            encrypted = encrypt_private_key_v2(private_key)
            db_fields = encode_for_db(encrypted)
        else:
            db_fields = {
                "encrypted_private_key": encrypt_private_key(private_key, settings.encryption_key),
                "encryption_scheme": SCHEME_LEGACY_FERNET_V1,
                "kms_wrapped_dek": None,
                "aesgcm_nonce": None,
                "kms_key_id": None,
                "key_version": 1,
            }

        with get_session() as session:
            wallet = HotWallet(
                name=name,
                chain_type=chain_type,
                address=address,
                encrypted_private_key=db_fields["encrypted_private_key"],
                encryption_scheme=db_fields["encryption_scheme"],
                kms_wrapped_dek=db_fields.get("kms_wrapped_dek"),
                aesgcm_nonce=db_fields.get("aesgcm_nonce"),
                kms_key_id=db_fields.get("kms_key_id"),
                key_version=db_fields.get("key_version", 1),
                is_deposit_wallet=is_deposit_wallet,
                is_gas_payer=is_gas_payer,
            )
            session.add(wallet)
            session.flush()
            wallet_id = wallet.id

        return self.get_hot_wallet_by_id(wallet_id)

    def get_hot_wallet_by_id(self, wallet_id: int) -> Optional[HotWallet]:
        """Get hot wallet by ID."""
        with get_session() as session:
            return session.query(HotWallet).filter(HotWallet.id == wallet_id).first()

    # Every wallet provisioned for internal use carries this prefix. It is a
    # SAFETY boundary, not decoration: swap_engine (Tempo fee sponsor) and
    # tempo_keychain / treasury_vault_service select operational wallets by
    # EXACT NAME, so an internal wallet that happened to be called
    # "tempo-sponsor" would be picked up and used to move real money. Reserving
    # a prefix no operational lookup uses makes that collision impossible rather
    # than unlikely.
    INTERNAL_PREFIX = "internal/"

    # A hard ceiling on how many internal wallets may be live at once. This is a
    # policy, not a resource limit: every live wallet is a key someone must
    # remember exists, and a funded one nobody remembers is how testnet float
    # turns into lost float. Hitting the cap is the signal to retire something,
    # not to raise the cap.
    INTERNAL_WALLET_CAP = 12

    async def provision_internal_wallet(
        self,
        label: str,
        chain_type: str = "evm",
        purpose: Optional[str] = None,
        owner: Optional[str] = None,
        ttl_days: Optional[int] = 30,
    ) -> Tuple[HotWallet, bool]:
        """Get-or-create the internal wallet for ``label``. Returns (wallet, created).

        Deliberately idempotent rather than erroring on a name clash. Asking for
        "the robinhood-testnet-deployer" twice should hand back the same wallet
        both times — a caller that has to catch "already exists" and then look the
        wallet up separately is a caller that will eventually just append a "-2"
        and mint a duplicate. Re-provisioning also renews the TTL, so the thing
        you are actively using does not expire out from under you.

        Both operational roles are forced False, so nothing routes here: deposits
        go to the wallet flagged is_deposit_wallet, gas to is_gas_payer, and this
        is neither. Turnkey holds the key; it does nothing until someone signs
        with it on purpose.
        """
        label = (label or "").strip().strip("/")
        if not label:
            raise ValueError("a label is required")
        if "/" in label:
            raise ValueError("label cannot contain '/' — it is reserved for the namespace")
        if len(label) > 48:
            raise ValueError("label too long (max 48)")
        if chain_type not in ("evm", "solana"):
            raise ValueError("chain_type must be 'evm' or 'solana'")

        name = f"{self.INTERNAL_PREFIX}{label}"
        expires_at = (
            datetime.utcnow() + timedelta(days=ttl_days) if ttl_days and ttl_days > 0 else None
        )

        with get_session() as session:
            existing = (
                session.query(HotWallet)
                .filter(HotWallet.name == name, HotWallet.is_active == True)  # noqa: E712
                .first()
            )
            if existing:
                # Reuse. Renew the lease and refresh the metadata rather than
                # minting a second wallet for the same job. Only touch the expiry
                # when a TTL was actually asked for — otherwise a caller that
                # omits ttl_days would silently strip the lease off a live wallet.
                if expires_at is not None:
                    existing.expires_at = expires_at
                if purpose:
                    existing.purpose = purpose
                if owner:
                    existing.owner = owner
                session.flush()
                wallet_id = existing.id
                return self.get_hot_wallet_by_id(wallet_id), False

            # A retired wallet keeps its name so the audit trail stays readable.
            # Reviving it would resurrect a key someone deliberately decommissioned,
            # so require a distinct label instead.
            retired = session.query(HotWallet).filter(HotWallet.name == name).first()
            if retired is not None:
                # retired_at may be NULL for a wallet deactivated by some other
                # path; formatting None with a date spec raises TypeError, which
                # would surface as a 500 instead of this message.
                when = f"{retired.retired_at:%Y-%m-%d}" if retired.retired_at else "at some point"
                raise ValueError(
                    f"'{name}' was retired {when} "
                    f"({retired.retired_reason or 'no reason given'}). "
                    "Pick a different label — retired keys are not revived."
                )

            live = (
                session.query(HotWallet)
                .filter(
                    HotWallet.name.like(f"{self.INTERNAL_PREFIX}%"),
                    HotWallet.is_active == True,  # noqa: E712
                )
                .count()
            )
            if live >= self.INTERNAL_WALLET_CAP:
                raise ValueError(
                    f"{live} internal wallets are already live (cap {self.INTERNAL_WALLET_CAP}). "
                    "Retire one before provisioning another — run an audit to see "
                    "which are idle."
                )

        wallet = await self.create_hot_wallet(
            name=name,
            chain_type=chain_type,
            is_deposit_wallet=False,
            is_gas_payer=False,
        )

        with get_session() as session:
            row = session.query(HotWallet).filter(HotWallet.id == wallet.id).first()
            row.purpose = purpose
            row.owner = owner
            row.expires_at = expires_at
            session.flush()

        logger.info(
            "Provisioned internal wallet %s (%s) for %s, expires %s",
            name,
            wallet.address,
            owner or "unattributed",
            expires_at.isoformat() if expires_at else "never",
        )
        return self.get_hot_wallet_by_id(wallet.id), True

    def get_internal_wallet(self, label_or_name: str) -> Optional[HotWallet]:
        """Look up a live internal wallet by bare label or fully-qualified name."""
        raw = (label_or_name or "").strip()
        name = raw if raw.startswith(self.INTERNAL_PREFIX) else f"{self.INTERNAL_PREFIX}{raw}"
        with get_session() as session:
            return (
                session.query(HotWallet)
                .filter(HotWallet.name == name, HotWallet.is_active == True)  # noqa: E712
                .first()
            )

    def list_internal_wallets(self, include_retired: bool = False) -> list:
        """Every internally-provisioned wallet, as plain dicts."""
        now = datetime.utcnow()
        with get_session() as session:
            q = session.query(HotWallet).filter(
                HotWallet.name.like(f"{self.INTERNAL_PREFIX}%"),
            )
            if not include_retired:
                q = q.filter(HotWallet.is_active == True)  # noqa: E712
            rows = q.order_by(HotWallet.created_at).all()
            return [
                {
                    "id": w.id,
                    "name": w.name,
                    "label": w.name[len(self.INTERNAL_PREFIX) :],  # noqa: E203
                    "chain_type": w.chain_type,
                    "address": w.address,
                    "purpose": w.purpose,
                    "owner": w.owner,
                    "created_at": w.created_at,
                    "expires_at": w.expires_at,
                    "expired": bool(w.expires_at and w.expires_at < now and w.is_active),
                    "retired_at": w.retired_at,
                    "retired_reason": w.retired_reason,
                    "is_active": w.is_active,
                }
                for w in rows
            ]

    # Chains an internal wallet is checked against before retirement. Retiring a
    # funded wallet is how float gets lost: Turnkey keeps the key, but nothing in
    # our DB points at the wallet any more, so the balance is only recoverable by
    # someone who thinks to go looking.
    INTERNAL_SWEEP_CHAINS = (
        "ethereum",
        "base",
        "arbitrum",
        "optimism",
        "polygon",
        "robinhood",
    )

    # Networks internal wallets get funded on that are deliberately NOT in CHAINS
    # (not user-selectable, tooling only). rpc_manager will not serve these, so
    # get_hot_wallet_balance cannot see them at all — they are probed directly.
    # Omitting this is not a missing row in a list, it is a chain the guard is
    # blind to in principle, which is worse.
    @staticmethod
    def _internal_probe_networks() -> dict:
        from bot.config.chains import ROBINHOOD_TESTNET

        return {"robinhood_testnet": ROBINHOOD_TESTNET}

    async def _probe_native_balance(self, address: str, rpc_url: str) -> Decimal:
        """Native balance from a bare RPC URL, for networks outside CHAINS."""

        def _call() -> Decimal:
            w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 10}))
            wei = w3.eth.get_balance(Web3.to_checksum_address(address))
            return Decimal(wei) / Decimal(10**18)

        return await asyncio.to_thread(_call)

    async def check_internal_wallet_funds(
        self, wallet: HotWallet, chains: Optional[Tuple[str, ...]] = None
    ) -> dict:
        """What an internal wallet holds, and — just as important — where we looked.

        Returns {"balances": {...}, "checked": [...], "unreachable": {...}}.

        Coverage is part of the answer. A guard that reports "no funds" without
        saying which chains it consulted invites the reader to hear "empty", and
        the whole point of this check is to stop someone abandoning a funded
        wallet. A chain that fails to answer is reported as unreachable rather
        than as zero, because "we could not check" and "it is empty" must not
        look the same to the code deciding whether to let go of a key.
        """
        balances: dict = {}
        unreachable: dict = {}
        checked: list = []

        if wallet.chain_type == "solana":
            checked.append("solana")
            try:
                native, tokens = await self.get_hot_wallet_balance(wallet, "solana")
                held = {k: v for k, v in (tokens or {}).items() if v > 0}
                if native > 0 or held:
                    balances["solana"] = {"native": native, "tokens": held}
            except Exception as e:  # noqa: BLE001
                unreachable["solana"] = str(e)
            return {"balances": balances, "checked": checked, "unreachable": unreachable}

        targets = chains or self.INTERNAL_SWEEP_CHAINS

        async def _one(chain: str):
            try:
                native, tokens = await self.get_hot_wallet_balance(wallet, chain)
                held = {k: v for k, v in (tokens or {}).items() if v > 0}
                return (
                    chain,
                    ({"native": native, "tokens": held} if (native > 0 or held) else None),
                    None,
                )
            except Exception as e:  # noqa: BLE001
                return chain, None, str(e)

        async def _one_probe(name: str, cfg: dict):
            try:
                native = await self._probe_native_balance(wallet.address, cfg["rpc_url"])
                return name, ({"native": native, "tokens": {}} if native > 0 else None), None
            except Exception as e:  # noqa: BLE001
                return name, None, str(e)

        # Concurrent: an audit over the full roster is otherwise dozens of
        # sequential RPC round trips inside a chat handler.
        tasks = [_one(c) for c in targets]
        if chains is None:
            tasks += [_one_probe(n, c) for n, c in self._internal_probe_networks().items()]

        for chain, held, err in await asyncio.gather(*tasks):
            checked.append(chain)
            if err is not None:
                unreachable[chain] = err
            elif held is not None:
                balances[chain] = held

        return {"balances": balances, "checked": checked, "unreachable": unreachable}

    async def sweep_internal_wallet(
        self,
        label_or_name: str,
        chain: str,
        to_address: str,
        gas_buffer: Decimal = Decimal("1.25"),
    ) -> dict:
        """Move an internal wallet's native balance out, leaving only gas behind.

        This exists because retire refuses while funds remain, and telling someone
        to "sweep it first" without giving them a sweep leaves exactly one usable
        exit: force, which abandons the money. A guard whose only escape hatch is
        the lossy one is not a guard.

        Native only, deliberately. ERC-20s need a per-token approval-free transfer
        and native gas to move at all; sweeping them blind is how you strand a
        token balance by spending the gas that would have moved it. Tokens are
        reported so a human can decide.
        """
        wallet = self.get_internal_wallet(label_or_name)
        if wallet is None:
            raise ValueError(f"no live internal wallet named '{label_or_name}'")
        if not to_address:
            raise ValueError("a destination is required — sweeps never pick their own")
        if wallet.chain_type != "evm":
            raise ValueError("sweep currently supports EVM wallets only")

        web3 = self._get_web3(chain)
        address = Web3.to_checksum_address(wallet.address)
        balance_wei = await asyncio.to_thread(web3.eth.get_balance, address)
        gas_price = await asyncio.to_thread(lambda: web3.eth.gas_price)
        gas_price = apply_min_gas_price(chain, gas_price)

        # A plain value transfer is 21000. The buffer covers a gas-price tick
        # between quoting and broadcast; without it the sweep reverts for funds
        # and leaves the wallet un-retirable anyway.
        reserve_wei = int(Decimal(gas_price * 21000) * gas_buffer)
        send_wei = balance_wei - reserve_wei

        if send_wei <= 0:
            return {
                "swept": False,
                "reason": (
                    f"balance {Decimal(balance_wei) / Decimal(10**18)} does not cover "
                    f"gas reserve {Decimal(reserve_wei) / Decimal(10**18)}"
                ),
                "balance": Decimal(balance_wei) / Decimal(10**18),
            }

        amount = Decimal(send_wei) / Decimal(10**18)
        tx_hash = await self.send_native_token(wallet, chain, to_address, amount)
        logger.info(
            "Swept %s from internal wallet %s on %s to %s (tx %s)",
            amount,
            wallet.name,
            chain,
            to_address,
            tx_hash,
        )
        return {
            "swept": True,
            "name": wallet.name,
            "chain": chain,
            "to": to_address,
            "amount": amount,
            "tx_hash": tx_hash,
        }

    async def retire_internal_wallet(
        self,
        label_or_name: str,
        reason: str,
        retired_by: Optional[str] = None,
        force: bool = False,
        chains: Optional[Tuple[str, ...]] = None,
    ) -> dict:
        """Decommission an internal wallet. Refuses if it still holds anything.

        Retirement is a DB-side operation: is_active goes False, so every
        operational lookup stops seeing it. The Turnkey key is deliberately NOT
        deleted — that is irreversible, and if a balance surfaces later on a chain
        we did not check, the key is the only way to recover it. Turnkey wallets
        cost nothing to leave in place.

        ``force`` records the retirement anyway. It exists because a wallet
        holding dust on a chain with a dead RPC should not be permanently
        un-retirable, but it is never the default: the balances found are written
        into the reason so the record says what was abandoned.
        """
        reason = (reason or "").strip()
        if not reason:
            raise ValueError("a reason is required — a retired wallet with no reason is a mystery")

        wallet = self.get_internal_wallet(label_or_name)
        if wallet is None:
            raise ValueError(f"no live internal wallet named '{label_or_name}'")

        funds = await self.check_internal_wallet_funds(wallet, chains)
        funded = funds["balances"]
        errored = funds["unreachable"]
        checked = funds["checked"]

        if (funded or errored) and not force:
            return {
                "retired": False,
                "name": wallet.name,
                "address": wallet.address,
                "funded_on": funded,
                "unreachable": errored,
                "checked": checked,
                "message": (
                    "Not retired — sweep the balance out first, or pass force to "
                    "retire anyway and accept losing track of it."
                ),
            }

        note = reason
        if funded:
            residue = ", ".join(
                f"{c}:{v['native']}" + (f"+{len(v['tokens'])} tokens" if v.get("tokens") else "")
                for c, v in funded.items()
            )
            note = f"{reason} [FORCED, abandoned: {residue}]"[:200]
        elif errored:
            note = f"{reason} [FORCED, unverified: {','.join(errored)}]"[:200]

        with get_session() as session:
            row = session.query(HotWallet).filter(HotWallet.id == wallet.id).first()
            row.is_active = False
            row.retired_at = datetime.utcnow()
            row.retired_reason = note
            row.retired_by = retired_by
            session.flush()

        logger.info("Retired internal wallet %s (%s): %s", wallet.name, wallet.address, note)
        return {
            "retired": True,
            "name": wallet.name,
            "address": wallet.address,
            "reason": note,
            "funded_on": funded,
            "unreachable": errored,
            "checked": checked,
        }

    async def audit_internal_wallets(self, chains: Optional[Tuple[str, ...]] = None) -> dict:
        """What is live, what has overrun its TTL, and what is still holding funds.

        This is the report that keeps the roster small: anything expired and empty
        is a free retirement, and anything expired and funded needs a sweep before
        it becomes forgotten float.
        """
        live = [w for w in self.list_internal_wallets() if w["is_active"]]
        report = {
            "live": len(live),
            "cap": self.INTERNAL_WALLET_CAP,
            "headroom": max(0, self.INTERNAL_WALLET_CAP - len(live)),
            "retire_now": [],
            "needs_sweep": [],
            "in_use": [],
            "checked": [],
        }

        for entry in live:
            wallet = self.get_hot_wallet_by_id(entry["id"])
            if wallet is None:
                continue
            funds = await self.check_internal_wallet_funds(wallet, chains)
            held = funds["balances"]
            report["checked"] = funds["checked"]
            row = {
                "label": entry["label"],
                "address": entry["address"],
                "purpose": entry["purpose"],
                "owner": entry["owner"],
                "expired": entry["expired"],
                "funded_on": held,
                "unreachable": funds["unreachable"],
            }
            if held:
                report["needs_sweep" if entry["expired"] else "in_use"].append(row)
            elif entry["expired"]:
                report["retire_now"].append(row)
            else:
                report["in_use"].append(row)

        return report

    def get_deposit_wallet(self, chain_type: str) -> Optional[HotWallet]:
        """Get the primary deposit wallet for a chain type."""
        with get_session() as session:
            return (
                session.query(HotWallet)
                .filter(
                    HotWallet.chain_type == chain_type,
                    HotWallet.is_deposit_wallet == True,  # noqa: E712
                    HotWallet.is_active == True,  # noqa: E712
                )
                .first()
            )

    DEPOSIT_PREFIX = "deposit/u"

    def get_user_deposit_wallet(self, user_id: int, chain_type: str) -> Optional[HotWallet]:
        """The user's own deposit address, or None if not minted yet."""
        with get_session() as session:
            return (
                session.query(HotWallet)
                .filter(
                    HotWallet.deposit_user_id == user_id,
                    HotWallet.chain_type == chain_type,
                    HotWallet.is_active == True,  # noqa: E712
                )
                .first()
            )

    async def get_or_create_user_deposit_wallet(self, user_id: int, chain_type: str) -> HotWallet:
        """Get-or-create THIS user's deposit address for a chain family.

        One address per (user, family) — an EVM address receives on every EVM
        network, so this is the whole EVM side. Never reassigned and never
        retired: a deposit can arrive years later against an address the user
        saved, and it must still credit the right person.

        Both operational role flags stay False. These hold user funds only
        between arrival and sweep; deposits route to the wallet flagged
        is_deposit_wallet and gas to is_gas_payer, and this is neither.
        """
        if chain_type not in ("evm", "solana"):
            raise ValueError("chain_type must be 'evm' or 'solana'")

        existing = self.get_user_deposit_wallet(user_id, chain_type)
        if existing is not None:
            return existing

        wallet = await self.create_hot_wallet(
            name=f"{self.DEPOSIT_PREFIX}{user_id}/{chain_type}",
            chain_type=chain_type,
            is_deposit_wallet=False,
            is_gas_payer=False,
        )
        try:
            with get_session() as session:
                row = session.query(HotWallet).filter(HotWallet.id == wallet.id).first()
                row.deposit_user_id = user_id
                row.purpose = "user deposit address"
                session.flush()
        except Exception:
            # UNIQUE(deposit_user_id, chain_type) means a concurrent first-load
            # already claimed this user's address. Theirs wins; ours is left
            # unclaimed rather than becoming a second address we would then
            # have to watch forever.
            logger.warning(
                "Deposit address race for user %s/%s — reusing winner", user_id, chain_type
            )
            winner = self.get_user_deposit_wallet(user_id, chain_type)
            if winner is None:
                raise
            return winner

        logger.info("Minted deposit address for user %s on %s", user_id, chain_type)
        return self.get_hot_wallet_by_id(wallet.id)

    def list_user_deposit_wallets(self, chain_type: str = "evm") -> list:
        """Every live per-user deposit address, as (user_id, address) pairs.

        The watcher's address set. Read fresh each pass so an address minted
        mid-run is watched on the next one.
        """
        with get_session() as session:
            rows = (
                session.query(HotWallet.deposit_user_id, HotWallet.address)
                .filter(
                    HotWallet.deposit_user_id.isnot(None),
                    HotWallet.chain_type == chain_type,
                    HotWallet.is_active == True,  # noqa: E712
                )
                .all()
            )
            return [(int(uid), addr) for uid, addr in rows if uid is not None and addr]

    def get_gas_payer_wallet(self, chain_type: str) -> Optional[HotWallet]:
        """Get the gas payer wallet for a chain type."""
        with get_session() as session:
            return (
                session.query(HotWallet)
                .filter(
                    HotWallet.chain_type == chain_type,
                    HotWallet.is_gas_payer == True,  # noqa: E712
                    HotWallet.is_active == True,  # noqa: E712
                )
                .first()
            )

    def get_private_key(self, wallet: HotWallet, auto_migrate: bool = True) -> str:
        """
        Decrypt and return private key.

        Handles both legacy (Fernet) and v2 (KMS + AES-GCM) encryption schemes.
        Optionally auto-migrates legacy wallets to v2 on first access.

        Note: Turnkey wallets do not have accessible private keys.

        Args:
            wallet: HotWallet object
            auto_migrate: Whether to migrate legacy wallets to v2

        Returns:
            Decrypted private key string

        Raises:
            ValueError: If wallet is a Turnkey wallet
        """
        # Turnkey wallets don't have local private keys
        if wallet.is_turnkey_wallet:
            raise ValueError(
                "Cannot access private key for Turnkey hot wallet. "
                "Use send_native_token or send_token instead."
            )

        with get_session() as session:
            # Re-attach wallet to session for potential migration update
            wallet = session.merge(wallet)
            return get_private_key_with_auto_migrate(
                wallet_row=wallet,
                session=session,
                auto_migrate=auto_migrate,
            )

    # === Balance Management ===

    def get_custodial_balance(
        self,
        user_id: int,
        chain: str,
        token_symbol: str,
    ) -> Decimal:
        """Get user's custodial balance for a token."""
        with get_session() as session:
            balance = (
                session.query(CustodialBalance)
                .filter(
                    CustodialBalance.user_id == user_id,
                    CustodialBalance.chain == chain,
                    CustodialBalance.token_symbol == token_symbol,
                )
                .first()
            )

            if balance:
                return Decimal(balance.balance)
            return Decimal("0")

    def get_all_custodial_balances(self, user_id: int) -> dict[str, dict[str, Decimal]]:
        """Get all custodial balances for a user."""
        with get_session() as session:
            balances = (
                session.query(CustodialBalance)
                .filter(
                    CustodialBalance.user_id == user_id,
                )
                .all()
            )

            result: dict[str, dict[str, Decimal]] = {}
            for bal in balances:
                if bal.chain not in result:
                    result[bal.chain] = {}
                result[bal.chain][bal.token_symbol] = Decimal(bal.balance)

            return result

    def update_custodial_balance(
        self,
        user_id: int,
        chain: str,
        token_symbol: str,
        amount: Decimal,
        operation: str = "add",  # "add" or "subtract"
        session: Optional[Any] = None,
    ) -> Decimal:
        """Update custodial balance. Returns new balance.

        ``session`` lets a caller move the balance inside a transaction it
        already owns. The deposit watcher needs this: the ledger row that makes
        a credit idempotent and the credit itself must commit together, or a
        crash between them either double-credits on retry or loses the money.
        Omit it and this opens (and commits) its own session as before.
        """
        token_address = get_token_address(token_symbol, chain) or NATIVE_TOKEN_ADDRESS

        if session is not None:
            return self._apply_custodial_balance(
                session, user_id, chain, token_symbol, token_address, amount, operation
            )

        with get_session() as owned:
            return self._apply_custodial_balance(
                owned, user_id, chain, token_symbol, token_address, amount, operation
            )

    def _apply_custodial_balance(
        self,
        session,
        user_id: int,
        chain: str,
        token_symbol: str,
        token_address: str,
        amount: Decimal,
        operation: str,
    ) -> Decimal:
        """The balance move itself, against a caller-supplied session."""
        balance = (
            session.query(CustodialBalance)
            .filter(
                CustodialBalance.user_id == user_id,
                CustodialBalance.chain == chain,
                CustodialBalance.token_symbol == token_symbol,
            )
            # Row lock (no-op on SQLite): this is a read-modify-write, so
            # without it a concurrent debit of the same row could be overwritten.
            .with_for_update()
            .first()
        )

        if not balance:
            balance = CustodialBalance(
                user_id=user_id,
                chain=chain,
                token_symbol=token_symbol,
                token_address=token_address,
                balance="0",
            )
            session.add(balance)

        current = Decimal(balance.balance)

        if operation == "add":
            new_balance = current + amount
        elif operation == "subtract":
            new_balance = current - amount
            if new_balance < 0:
                raise ValueError("Insufficient balance")
        else:
            raise ValueError(f"Invalid operation: {operation}")

        balance.balance = str(new_balance)
        session.flush()

        return new_balance

    def reserve_custodial_balance(
        self,
        user_id: int,
        chain: str,
        token_symbol: str,
        amount: Decimal,
        max_retries: int = 5,
    ) -> bool:
        """Atomically debit ``amount`` from a user's custodial balance, iff the
        current balance covers it. This is the single source of truth for the
        "reserve before send" pattern: callers MUST call this BEFORE submitting
        an on-chain send, and MUST refund (operation="add") if the send fails.

        Implemented as a compare-and-swap loop: read the current balance string,
        then issue an UPDATE guarded by ``balance == <the exact string just
        read>``. The UPDATE's rowcount tells us, atomically, whether another
        concurrent reservation won the race in between our read and our write —
        if so we retry against the fresh value (bounded by ``max_retries``)
        instead of silently overwriting a change we never saw. This avoids
        relying on numeric CAST comparisons in the WHERE clause (balance is
        stored as a precision-preserving string and the column type differs
        between sqlite and postgres), while still giving each successful UPDATE
        the same "only one writer wins" guarantee a numeric conditional UPDATE
        would provide.

        Returns True iff the reservation succeeded (balance was debited).
        Returns False iff the balance was insufficient (never over-debits).
        """
        if amount <= 0:
            return False

        for _ in range(max_retries):
            with get_session() as session:
                row = (
                    session.query(CustodialBalance)
                    .filter(
                        CustodialBalance.user_id == user_id,
                        CustodialBalance.chain == chain,
                        CustodialBalance.token_symbol == token_symbol,
                    )
                    .first()
                )
                if not row:
                    return False

                current_str = row.balance
                current = Decimal(current_str)
                if current < amount:
                    return False

                new_balance = current - amount
                updated = (
                    session.query(CustodialBalance)
                    .filter(
                        CustodialBalance.id == row.id,
                        CustodialBalance.balance == current_str,
                    )
                    .update({"balance": str(new_balance)}, synchronize_session=False)
                )
                session.commit()

                if updated == 1:
                    return True
                # Lost the race to a concurrent reservation/credit; retry against
                # the now-current balance rather than assuming failure.

        return False

    # === Limited withdrawals (one transaction for claim + limits + debit) ===

    @staticmethod
    def _unresolved_withdrawal(session, user_id: int) -> bool:
        cutoff = datetime.utcnow() - UNRESOLVED_WITHDRAWAL_BLOCK
        return (
            session.query(CustodialTransaction.id)
            .filter(
                CustodialTransaction.user_id == user_id,
                CustodialTransaction.tx_type == TransactionType.WITHDRAWAL.value,
                CustodialTransaction.status == TransactionStatus.PENDING.value,
                CustodialTransaction.created_at >= cutoff,
            )
            .first()
            is not None
        )

    def has_unresolved_withdrawal(self, user_id: int) -> bool:
        """True while an earlier withdrawal (any surface) is still PENDING."""
        with get_session() as session:
            return self._unresolved_withdrawal(session, user_id)

    @staticmethod
    def _pending_hot_wallet_sends(session, chain: str, hot_address: str) -> dict:
        rows = (
            session.query(
                CustodialTransaction.id, CustodialTransaction.tx_hash, CustodialTransaction.notes
            )
            .filter(
                CustodialTransaction.tx_type == TransactionType.WITHDRAWAL.value,
                CustodialTransaction.status == TransactionStatus.PENDING.value,
                CustodialTransaction.chain == chain,
                CustodialTransaction.created_at >= datetime.utcnow() - UNCONFIRMED_NONCE_WINDOW,
                or_(
                    CustodialTransaction.from_address == hot_address,
                    CustodialTransaction.from_address.is_(None),
                ),
            )
            .all()
        )
        return {
            r.id: r.tx_hash for r in rows if SELF_CUSTODY_NO_LEDGER_REFUND not in (r.notes or "")
        }

    def pending_hot_wallet_sends(self, chain: str, hot_address: str) -> dict[int, Optional[str]]:
        """Recent PENDING withdrawals (any user) paid by this hot wallet on this
        chain, as {transaction id: tx hash or None}. Each one that isn't mined yet
        holds a nonce, and not every RPC node reports another node's mempool."""
        with get_session() as session:
            return self._pending_hot_wallet_sends(session, chain, hot_address)

    def open_limited_withdrawal(
        self,
        *,
        user_id: int,
        idempotency_key: str,
        chain: str,
        token_symbol: str,
        amount: Decimal,
        to_address: str,
        from_address: str,
        amount_usd: float,
        daily_limit_usd: float,
        mined_tx_ids: Optional[set[int]] = None,
    ) -> Optional[int]:
        """Claim the idempotency key, count the spend and debit the balance in
        ONE database transaction, so either all of it happened or none did.

        The user row is locked first, which serializes concurrent withdrawals
        for one user: the second one sees the first one's PENDING row and spend.

        Returns the PENDING CustodialTransaction id, or None if this key was
        already claimed. Raises WithdrawalRefused (nothing written) when an
        earlier withdrawal is unresolved, the 24h limit would be exceeded, or
        the balance is too low. Undo with ``undo_limited_withdrawal``.

        ``mined_tx_ids``: the PENDING sends the caller has seen a receipt for. Any
        other recent one from this hot wallet still holds its nonce, so this send
        is refused as "busy". The hot wallet row is locked for that check, which
        makes it hold across processes too.
        """
        from bot.models.security import SpendEvent
        from bot.models.user import User
        from bot.services.spending_limits import WITHDRAWAL_SPEND_KIND, spending_limit_service

        if not amount.is_finite() or amount <= 0:
            raise WithdrawalRefused("invalid_amount", "Enter an amount greater than zero.")
        if not math.isfinite(amount_usd) or amount_usd <= 0:
            raise WithdrawalRefused(
                "price_unavailable", "We couldn't price this send, so nothing was sent."
            )

        try:
            with get_session() as session, localcontext() as ctx:
                ctx.prec = 100  # ledger amounts can carry more than the default 28 digits

                locked = (
                    session.query(User.id)
                    .filter(User.id == user_id)
                    .with_for_update(key_share=True)
                    .first()
                )
                if not locked:
                    raise WithdrawalRefused("account_not_found", "Account not found.")

                already_claimed = (
                    session.query(CustodialTransaction.id)
                    .filter(
                        CustodialTransaction.user_id == user_id,
                        CustodialTransaction.idempotency_key == idempotency_key,
                    )
                    .first()
                )
                if already_claimed:
                    return None

                if self._unresolved_withdrawal(session, user_id):
                    raise WithdrawalRefused(
                        "unresolved",
                        "Your last send is still confirming. Wait for it to finish before "
                        "starting another.",
                    )

                spent = spending_limit_service.get_spent_usd(user_id, session=session)
                if spent + amount_usd > daily_limit_usd:
                    remaining = max(0.0, daily_limit_usd - spent)
                    raise WithdrawalRefused(
                        "daily_limit",
                        f"This would go over your 24-hour limit of ${daily_limit_usd:,.2f} "
                        f"(${remaining:,.2f} left). You can change it in the Telegram bot "
                        "under /set → Limits.",
                    )

                # Lock order is always user, hot wallet, balance.
                session.query(HotWallet.id).filter(
                    HotWallet.address == from_address
                ).with_for_update(key_share=True).first()
                in_flight = self._pending_hot_wallet_sends(session, chain, from_address)
                if set(in_flight) - (mined_tx_ids or set()):
                    raise WithdrawalRefused(
                        "busy",
                        "This network is busy right now. Nothing was sent. Try again in a minute.",
                    )

                balance = (
                    session.query(CustodialBalance)
                    .filter(
                        CustodialBalance.user_id == user_id,
                        CustodialBalance.chain == chain,
                        CustodialBalance.token_symbol == token_symbol,
                    )
                    .with_for_update()
                    .first()
                )
                current = Decimal(balance.balance) if balance else Decimal(0)
                if current < amount:
                    raise WithdrawalRefused(
                        "insufficient_balance",
                        f"You have {format(current.normalize(), 'f')} {token_symbol} on {chain}.",
                    )

                tx = CustodialTransaction(
                    user_id=user_id,
                    tx_type=TransactionType.WITHDRAWAL.value,
                    status=TransactionStatus.PENDING.value,
                    chain=chain,
                    token_symbol=token_symbol,
                    token_address=get_token_address(token_symbol, chain) or NATIVE_TOKEN_ADDRESS,
                    amount=format(amount, "f"),
                    amount_usd=amount_usd,
                    to_address=to_address,
                    from_address=from_address,
                    idempotency_key=idempotency_key,
                )
                session.add(tx)
                session.flush()
                tx_id = tx.id
                # Guarded by the string just read, like reserve_custodial_balance,
                # so the debit stays exact even where row locks are a no-op.
                debited = (
                    session.query(CustodialBalance)
                    .filter(
                        CustodialBalance.id == balance.id,
                        CustodialBalance.balance == balance.balance,
                    )
                    .update({"balance": format(current - amount, "f")}, synchronize_session=False)
                )
                if debited != 1:
                    raise WithdrawalRefused(
                        "busy", "Your balance just changed. Check it and try again."
                    )
                session.add(
                    SpendEvent(
                        user_id=user_id,
                        amount_usd=amount_usd,
                        swap_id=tx_id,
                        kind=WITHDRAWAL_SPEND_KIND,
                    )
                )
            return tx_id
        except IntegrityError:
            return None

    def undo_limited_withdrawal(self, tx_id: int) -> bool:
        """Reverse ``open_limited_withdrawal`` for a send that never reached the
        network: refund, drop the spend record and free the idempotency key, in
        one transaction. Returns False (and changes nothing) if the row is no
        longer PENDING. Never call this after a broadcast was attempted."""
        from bot.services.spending_limits import spending_limit_service

        with get_session() as session, localcontext() as ctx:
            ctx.prec = 100
            tx = (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.id == tx_id,
                    CustodialTransaction.status == TransactionStatus.PENDING.value,
                )
                .with_for_update()
                .first()
            )
            if not tx:
                return False
            # Conditional delete before the credit, so only one refund can win even
            # where the row lock above is a no-op (SQLite).
            deleted = (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.id == tx_id,
                    CustodialTransaction.status == TransactionStatus.PENDING.value,
                )
                .delete(synchronize_session=False)
            )
            if deleted != 1:
                return False
            self.update_custodial_balance(
                user_id=tx.user_id,
                chain=tx.chain,
                token_symbol=tx.token_symbol,
                amount=Decimal(tx.amount),
                operation="add",
                session=session,
            )
            spending_limit_service.release_withdrawal(tx_id, session=session)
            return True

    def recent_withdrawals(self, user_id: int, limit: int = 5, hours: int = 24) -> list[dict]:
        """The user's latest ledger-funded withdrawals: pending first, then newest."""
        from bot.utils.tx_hash import canonical_tx_hash

        cutoff = datetime.utcnow() - timedelta(hours=hours)
        with get_session() as session:
            rows = (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.user_id == user_id,
                    CustodialTransaction.tx_type == TransactionType.WITHDRAWAL.value,
                    CustodialTransaction.created_at >= cutoff,
                )
                # Unsettled ones first, so newer sends never push one out of view.
                .order_by(
                    (CustodialTransaction.status == TransactionStatus.PENDING.value).desc(),
                    CustodialTransaction.id.desc(),
                )
                .limit(limit)
                .all()
            )
            return [
                {
                    "chain": r.chain,
                    "token": r.token_symbol,
                    "amount": r.amount,
                    "toAddress": r.to_address,
                    "txHash": canonical_tx_hash(r.tx_hash, r.chain),
                    "status": r.status,
                    "idempotencyKey": r.idempotency_key,
                    "createdAt": r.created_at.isoformat() + "Z" if r.created_at else None,
                }
                for r in rows
                if SELF_CUSTODY_NO_LEDGER_REFUND not in (r.notes or "")
            ]

    # === Transaction Recording ===

    def record_transaction(
        self,
        user_id: int,
        tx_type: TransactionType,
        chain: str,
        token_symbol: str,
        amount: Decimal,
        tx_hash: Optional[str] = None,
        from_address: Optional[str] = None,
        to_address: Optional[str] = None,
        gas_sponsored: bool = False,
        gas_cost: Optional[Decimal] = None,
        notes: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> CustodialTransaction:
        """Record a custodial transaction."""
        token_address = get_token_address(token_symbol, chain) or NATIVE_TOKEN_ADDRESS

        with get_session() as session:
            tx = CustodialTransaction(
                user_id=user_id,
                tx_type=tx_type.value,
                chain=chain,
                token_symbol=token_symbol,
                token_address=token_address,
                amount=str(amount),
                tx_hash=tx_hash,
                from_address=from_address,
                to_address=to_address,
                gas_sponsored=gas_sponsored,
                gas_cost=str(gas_cost) if gas_cost else None,
                notes=notes,
                idempotency_key=idempotency_key,
            )
            session.add(tx)
            session.flush()
            tx_id = tx.id

        with get_session() as session:
            return (
                session.query(CustodialTransaction).filter(CustodialTransaction.id == tx_id).first()
            )

    def claim_idempotency_key(
        self,
        idempotency_key: str,
        user_id: int,
        tx_type: TransactionType,
        chain: str,
        token_symbol: str,
        amount: Decimal,
        to_address: Optional[str] = None,
        notes: Optional[str] = None,
        from_address: Optional[str] = None,
    ) -> Optional[int]:
        """Atomically claim an idempotency key by inserting a PENDING
        placeholder row guarded by the unique index on idempotency_key.

        ``notes`` / ``from_address`` are optional and recorded on the
        placeholder at claim time, i.e. BEFORE any broadcast. ``notes`` is how
        a caller tags the row with SELF_CUSTODY_NO_LEDGER_REFUND so the
        withdraw reconciler knows this withdrawal has no custodial ledger
        debit behind it and must never be refunded to the custodial balance.
        It is set here rather than in a follow-up write so a crash between the
        claim and the broadcast cannot leave an untagged row that the
        reconciler would later blind-refund.

        This must be called BEFORE reserving/debiting the balance so the
        dedupe check itself has no TOCTOU window: if two requests race with
        the same key, the DB unique constraint lets only one INSERT succeed;
        the loser gets an IntegrityError and returns None (caller should then
        look up and return the winner's result instead of proceeding).

        Returns the new transaction id on success, or None if the key was
        already claimed by another request.
        """
        token_address = get_token_address(token_symbol, chain) or NATIVE_TOKEN_ADDRESS
        try:
            with get_session() as session:
                tx = CustodialTransaction(
                    user_id=user_id,
                    tx_type=tx_type.value,
                    status=TransactionStatus.PENDING.value,
                    chain=chain,
                    token_symbol=token_symbol,
                    token_address=token_address,
                    amount=str(amount),
                    to_address=to_address,
                    from_address=from_address,
                    notes=notes,
                    idempotency_key=idempotency_key,
                )
                session.add(tx)
                session.commit()
                return tx.id
        except IntegrityError:
            return None

    def finalize_claimed_transaction(
        self,
        tx_id: int,
        tx_hash: str,
        from_address: Optional[str] = None,
    ) -> None:
        """Mark a claimed (pending) idempotency placeholder as completed once
        the on-chain send has actually succeeded."""
        with get_session() as session:
            tx = (
                session.query(CustodialTransaction).filter(CustodialTransaction.id == tx_id).first()
            )
            if tx:
                tx.status = TransactionStatus.COMPLETED.value
                tx.tx_hash = tx_hash
                if from_address:
                    tx.from_address = from_address
                tx.completed_at = datetime.now(timezone.utc)

    def stamp_pending_tx_hash(self, tx_id: int, tx_hash: str) -> None:
        """Persist the deterministic tx hash/signature onto a PENDING claimed
        placeholder BEFORE the broadcast call is made. This is what lets the
        withdraw reconciler resolve an ambiguous send (PostBroadcastAmbiguous)
        against real chain state instead of ever having to blind-refund a
        withdrawal purely by age — the hash is known before the risky call,
        so it is always available even if the broadcast call itself throws."""
        if not tx_hash:
            return
        with get_session() as session:
            tx = (
                session.query(CustodialTransaction).filter(CustodialTransaction.id == tx_id).first()
            )
            if tx and not tx.tx_hash:
                tx.tx_hash = tx_hash

    def record_pending_tx_hash(self, tx_id: int, tx_hash: str) -> bool:
        """Record a tx hash/signature on a PENDING placeholder WITHOUT
        finalizing it — used by callers catching PostBroadcastAmbiguous to
        make sure the hash from the exception is actually persisted (the
        pre-broadcast stamp inside send_token/send_native_token already does
        this in the common case, but this is the explicit, idempotent
        backstop callers invoke from their except block so a hash is never
        silently dropped).

        Implemented as a single conditional UPDATE guarded by
        ``status='pending' AND tx_hash IS NULL`` so it is safe to call
        repeatedly and never overwrites a hash/status set by a concurrent
        finalize() or a reconciler pass. Returns True iff the row was
        updated.
        """
        if not tx_hash:
            return False
        with get_session() as session:
            updated = (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.id == tx_id,
                    CustodialTransaction.status == TransactionStatus.PENDING.value,
                    CustodialTransaction.tx_hash.is_(None),
                )
                .update({"tx_hash": tx_hash}, synchronize_session=False)
            )
            session.commit()
            return updated == 1

    def cas_transaction_status(
        self,
        tx_id: int,
        expected_status: TransactionStatus,
        new_status: TransactionStatus,
        tx_hash: Optional[str] = None,
    ) -> bool:
        """Atomically transition a CustodialTransaction's status via a single
        conditional UPDATE guarded by the row's CURRENT status. Returns True
        only if the transition was applied (rowcount == 1) — i.e. no other
        writer (a live request finalizing the same placeholder, or a
        concurrent reconciler pass) had already moved the row out of
        ``expected_status``.

        This is the CAS the withdraw reconciler uses for both its
        confirmed->COMPLETED and its refund->FAILED transitions, so a
        request-path finalize() racing a reconciler pass can never result in
        a double-refund or a status flip back to FAILED after a real
        completion.
        """
        with get_session() as session:
            values: dict = {"status": new_status.value}
            if new_status == TransactionStatus.COMPLETED:
                values["completed_at"] = datetime.now(timezone.utc)
            if tx_hash:
                values["tx_hash"] = tx_hash
            updated = (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.id == tx_id,
                    CustodialTransaction.status == expected_status.value,
                )
                .update(values, synchronize_session=False)
            )
            session.commit()
            return updated == 1

    def release_claimed_transaction(self, tx_id: int) -> None:
        """Delete a claimed idempotency placeholder after a failed send so the
        key becomes reusable for a genuine retry (the balance reservation is
        refunded separately by the caller)."""
        with get_session() as session:
            tx = (
                session.query(CustodialTransaction).filter(CustodialTransaction.id == tx_id).first()
            )
            if tx:
                session.delete(tx)

    def get_transaction_by_idempotency_key(
        self, user_id: int, idempotency_key: str
    ) -> Optional[CustodialTransaction]:
        """Look up a previously-recorded custodial transaction by its client
        idempotency key, SCOPED TO user_id (the unique index is now
        UNIQUE(user_id, idempotency_key) — two different users may reuse the
        same client-chosen key without colliding or leaking each other's tx
        hash/status). Used to short-circuit withdraw retries/replays."""
        if not idempotency_key:
            return None
        with get_session() as session:
            return (
                session.query(CustodialTransaction)
                .filter(
                    CustodialTransaction.user_id == user_id,
                    CustodialTransaction.idempotency_key == idempotency_key,
                )
                .first()
            )

    def update_transaction_status(
        self,
        tx_id: int,
        status: TransactionStatus,
        tx_hash: Optional[str] = None,
    ) -> None:
        """Update transaction status."""
        with get_session() as session:
            tx = (
                session.query(CustodialTransaction).filter(CustodialTransaction.id == tx_id).first()
            )

            if tx:
                tx.status = status.value
                if tx_hash:
                    tx.tx_hash = tx_hash
                if status == TransactionStatus.COMPLETED:
                    tx.completed_at = datetime.now(timezone.utc)

    # === Hot Wallet Operations ===

    async def get_hot_wallet_balance(
        self,
        wallet: HotWallet,
        chain_name: str,
    ) -> Tuple[Decimal, dict[str, Decimal]]:
        """
        Get hot wallet balances.

        Returns:
            Tuple of (native_balance, {token_symbol: balance})
        """
        if wallet.chain_type == "evm":
            return await self._get_evm_wallet_balance(wallet, chain_name)
        elif wallet.chain_type == "solana":
            return await self._get_solana_wallet_balance(wallet)
        else:
            return Decimal("0"), {}

    async def _get_evm_wallet_balance(
        self,
        wallet: HotWallet,
        chain_name: str,
    ) -> Tuple[Decimal, dict[str, Decimal]]:
        """Get EVM wallet balances."""
        web3 = self._get_web3(chain_name)

        # Native balance
        native_wei = web3.eth.get_balance(Web3.to_checksum_address(wallet.address))
        native_balance = Decimal(str(native_wei)) / Decimal(10**18)

        # Token balances
        from bot.config.tokens import TOKENS

        token_balances = {}

        for token_symbol, token in TOKENS.items():
            if chain_name in token.addresses:
                token_address = token.addresses[chain_name]
                if token_address.startswith("0x") and token_address != NATIVE_TOKEN_ADDRESS:
                    try:
                        balance = await self._get_erc20_balance(
                            web3, token_address, wallet.address, token.decimals
                        )
                        if balance > 0:
                            token_balances[token_symbol] = balance
                    except Exception as e:
                        logger.debug(f"Failed to fetch {token_symbol} balance: {e}")

        return native_balance, token_balances

    async def _get_erc20_balance(
        self,
        web3: Web3,
        token_address: str,
        wallet_address: str,
        decimals: int,
    ) -> Decimal:
        """Get ERC20 token balance."""
        abi = [
            {
                "constant": True,
                "inputs": [{"name": "_owner", "type": "address"}],
                "name": "balanceOf",
                "outputs": [{"name": "balance", "type": "uint256"}],
                "type": "function",
            }
        ]

        contract = web3.eth.contract(address=Web3.to_checksum_address(token_address), abi=abi)

        balance = contract.functions.balanceOf(Web3.to_checksum_address(wallet_address)).call()
        return Decimal(str(balance)) / Decimal(10**decimals)

    async def _get_solana_wallet_balance(
        self,
        wallet: HotWallet,
    ) -> Tuple[Decimal, dict[str, Decimal]]:
        """Get Solana wallet balances."""
        native_balance = Decimal("0")
        token_balances = {}

        try:
            session = await get_http_session()
            # SOL balance
            payload = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getBalance",
                "params": [wallet.address],
            }
            async with session.post(
                rpc_manager.get_rpc_url("solana"),
                json=payload,
                timeout=aiohttp.ClientTimeout(total=15),
            ) as resp:
                result = await resp.json()
                if "result" in result:
                    lamports = result["result"]["value"]
                    native_balance = Decimal(str(lamports)) / Decimal(10**9)
        except Exception as e:
            logger.error(f"Error fetching Solana balance: {e}")

        return native_balance, token_balances

    async def send_native_token(
        self,
        wallet: HotWallet,
        chain_name: str,
        to_address: str,
        amount: Decimal,
        claimed_tx_id: Optional[int] = None,
    ) -> str:
        """Send native token from hot wallet. Returns tx hash.

        ``claimed_tx_id``, if provided, is the id of the caller's claimed
        idempotency placeholder (see claim_idempotency_key). It is used to
        stamp the deterministic tx hash onto that row BEFORE the broadcast
        call, so an ambiguous broadcast failure (PostBroadcastAmbiguous)
        always leaves a resolvable hash behind for the withdraw reconciler.
        """
        _assert_withdrawals_enabled()
        _assert_recipient_compliant(to_address, chain_name)
        if wallet.chain_type == "solana":
            return await self._send_sol_native(
                wallet, to_address, amount, claimed_tx_id=claimed_tx_id
            )
        elif wallet.chain_type != "evm":
            raise NotImplementedError(f"Chain type {wallet.chain_type} not supported")

        web3 = self._get_web3(chain_name)
        chain = get_chain_by_name(chain_name)

        amount_wei = int(amount * Decimal(10**18))

        # Build transaction
        nonce = web3.eth.get_transaction_count(Web3.to_checksum_address(wallet.address))
        gas_price = web3.eth.gas_price

        tx = {
            "nonce": nonce,
            "to": Web3.to_checksum_address(to_address),
            "value": amount_wei,
            "gas": 21000,
            "gasPrice": gas_price,
            "chainId": chain.chain_id,
        }

        # Sign based on wallet provider. Signing itself is pre-broadcast and
        # safe to let fail normally; only the send_raw_transaction call is
        # ambiguous once invoked.
        if wallet.is_turnkey_wallet:
            signed_tx_hex = await self._sign_via_turnkey(wallet, tx)
            raw_tx = bytes.fromhex(signed_tx_hex.replace("0x", ""))
        else:
            private_key = self.get_private_key(wallet)
            if not private_key.startswith("0x"):
                private_key = "0x" + private_key
            signed = Account.sign_transaction(tx, private_key)
            # eth-account >= 0.13 uses raw_transaction (snake_case)
            raw_tx = getattr(signed, "raw_transaction", None) or signed.rawTransaction

        tx_hash = self._broadcast_evm_raw_tx(web3, raw_tx, claimed_tx_id=claimed_tx_id)
        return tx_hash.hex()

    def _broadcast_evm_raw_tx(self, web3: Web3, raw_tx: bytes, claimed_tx_id: Optional[int] = None):
        """Submit a signed raw EVM transaction. The tx hash is deterministic
        from the signed raw bytes (keccak256), so it's known and stamped onto
        the claimed idempotency placeholder BEFORE we ever call the node —
        that way, if send_raw_transaction itself throws (timeout / dropped
        response / transient 5xx / "already known"), the row this ambiguous
        failure leaves behind ALWAYS has a hash the reconciler can resolve
        against real chain state, instead of a hash-less row that would
        otherwise have to be blind-refunded by age.

        Any exception from the actual send_raw_transaction call is treated as
        PostBroadcastAmbiguous — the node may have already accepted the tx
        even though the call raised. Callers must NOT refund/release on this
        path; leave it for the reconciler."""
        precomputed_hash = Web3.keccak(raw_tx).hex()
        if claimed_tx_id is not None:
            self.stamp_pending_tx_hash(claimed_tx_id, precomputed_hash)
        try:
            return web3.eth.send_raw_transaction(raw_tx)
        except Exception as e:
            raise PostBroadcastAmbiguous(
                f"send_raw_transaction failed ambiguously (tx may already be broadcast): {e}",
                tx_hash=precomputed_hash,
            ) from e

    async def _send_sol_native(
        self,
        wallet: HotWallet,
        to_address: str,
        amount: Decimal,
        claimed_tx_id: Optional[int] = None,
    ) -> str:
        """Send native SOL from hot wallet. Returns transaction signature."""
        from solana.rpc.async_api import AsyncClient
        from solders.keypair import Keypair
        from solders.pubkey import Pubkey
        from solders.system_program import transfer, TransferParams
        from solders.transaction import Transaction
        from solders.message import Message

        # Get Solana RPC URL
        rpc_url = getattr(settings, "solana_rpc_url", None)
        if not rpc_url:
            raise ValueError("Solana RPC URL not configured")

        # Decrypt private key and restore keypair
        private_key = self.get_private_key(wallet)
        key_bytes = base58.b58decode(private_key)
        keypair = Keypair.from_bytes(key_bytes)

        # Convert amount to lamports (1 SOL = 10^9 lamports)
        lamports = int(amount * Decimal(10**9))

        # Create async client
        async with AsyncClient(rpc_url) as client:
            # Build transfer instruction
            transfer_ix = transfer(
                TransferParams(
                    from_pubkey=keypair.pubkey(),
                    to_pubkey=Pubkey.from_string(to_address),
                    lamports=lamports,
                )
            )

            # Get recent blockhash
            blockhash_resp = await client.get_latest_blockhash()
            recent_blockhash = blockhash_resp.value.blockhash

            # Create and sign transaction
            message = Message.new_with_blockhash(
                [transfer_ix],
                keypair.pubkey(),
                recent_blockhash,
            )
            tx = Transaction.new_unsigned(message)
            tx.sign([keypair], recent_blockhash)

            # The signature is deterministic from the signed tx — derive and
            # stamp it onto the claimed idempotency placeholder BEFORE
            # sending, same rationale as the EVM path: an ambiguous send
            # failure must always leave a resolvable hash behind.
            precomputed_sig = str(tx.signatures[0])
            if claimed_tx_id is not None:
                self.stamp_pending_tx_hash(claimed_tx_id, precomputed_sig)

            # Send transaction. Any exception here is ambiguous — the RPC node
            # may have already accepted/relayed the transaction even if this
            # call raised. Do not let callers treat this as safe-to-refund.
            try:
                result = await client.send_transaction(tx)
            except Exception as e:
                raise PostBroadcastAmbiguous(
                    f"Solana send_transaction failed ambiguously (tx may already be broadcast): {e}",
                    tx_hash=precomputed_sig,
                ) from e
            signature = str(result.value)

            logger.info(f"Sent {amount} SOL to {to_address}, signature: {signature}")
            return signature

    async def _send_spl_token(
        self,
        wallet: HotWallet,
        token_address: str,
        to_address: str,
        amount: Decimal,
        decimals: int,
        claimed_tx_id: Optional[int] = None,
    ) -> str:
        """Send SPL token from hot wallet. Returns transaction signature."""
        from solana.rpc.async_api import AsyncClient
        from solders.keypair import Keypair
        from solders.pubkey import Pubkey
        from solders.transaction import Transaction
        from solders.message import Message
        from spl.token.instructions import (
            transfer_checked,
            TransferCheckedParams,
            get_associated_token_address,
        )

        # Get Solana RPC URL
        rpc_url = getattr(settings, "solana_rpc_url", None)
        if not rpc_url:
            raise ValueError("Solana RPC URL not configured")

        # Decrypt private key and restore keypair
        private_key = self.get_private_key(wallet)
        key_bytes = base58.b58decode(private_key)
        keypair = Keypair.from_bytes(key_bytes)

        # Convert token addresses to Pubkey
        mint_pubkey = Pubkey.from_string(token_address)
        dest_pubkey = Pubkey.from_string(to_address)

        # Get associated token accounts
        source_ata = get_associated_token_address(keypair.pubkey(), mint_pubkey)
        dest_ata = get_associated_token_address(dest_pubkey, mint_pubkey)

        # Convert amount to token units
        amount_raw = int(amount * Decimal(10**decimals))

        # Create async client
        async with AsyncClient(rpc_url) as client:
            # Build transfer_checked instruction (validates decimals for safety)
            transfer_ix = transfer_checked(
                TransferCheckedParams(
                    program_id=Pubkey.from_string(
                        "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
                    ),  # SPL Token program
                    source=source_ata,
                    mint=mint_pubkey,
                    dest=dest_ata,
                    owner=keypair.pubkey(),
                    amount=amount_raw,
                    decimals=decimals,
                )
            )

            # Get recent blockhash
            blockhash_resp = await client.get_latest_blockhash()
            recent_blockhash = blockhash_resp.value.blockhash

            # Create and sign transaction
            message = Message.new_with_blockhash(
                [transfer_ix],
                keypair.pubkey(),
                recent_blockhash,
            )
            tx = Transaction.new_unsigned(message)
            tx.sign([keypair], recent_blockhash)

            # See _send_sol_native: stamp the deterministic signature onto the
            # claimed idempotency placeholder BEFORE sending.
            precomputed_sig = str(tx.signatures[0])
            if claimed_tx_id is not None:
                self.stamp_pending_tx_hash(claimed_tx_id, precomputed_sig)

            # Send transaction. Any exception here is ambiguous — see
            # _send_sol_native for why this must not be treated as safe to
            # refund/release by callers.
            try:
                result = await client.send_transaction(tx)
            except Exception as e:
                raise PostBroadcastAmbiguous(
                    f"Solana send_transaction failed ambiguously (tx may already be broadcast): {e}",
                    tx_hash=precomputed_sig,
                ) from e
            signature = str(result.value)

            logger.info(
                f"Sent {amount} of token {token_address} to {to_address}, signature: {signature}"
            )
            return signature

    async def send_token(
        self,
        wallet: HotWallet,
        chain_name: str,
        token_address: str,
        to_address: str,
        amount: Decimal,
        decimals: int,
        memo: str = "",
        claimed_tx_id: Optional[int] = None,
        estimate_as_sender: bool = False,
    ) -> str:
        """Send ERC20/SPL token from hot wallet. Returns tx hash/signature.

        On Tempo (chain 4217), tokens are TIP-20 (an ERC-20 superset). Tempo
        transfers are routed through ``transferWithMemo`` so an optional payment
        ``memo`` can ride with the transfer; an empty memo still produces a real
        TIP-20 transferWithMemo call. All other chains use plain ERC-20
        ``transfer``.

        ``claimed_tx_id`` — see send_native_token: stamps the deterministic
        pre-broadcast hash onto the caller's claimed idempotency placeholder.

        ``estimate_as_sender`` names the hot wallet as the sender in the ERC-20
        gas estimate. Without it nodes simulate a transfer from the zero address,
        which standard tokens reject. Opt-in, so other callers are unchanged.
        """
        _assert_withdrawals_enabled()
        _assert_recipient_compliant(to_address, chain_name, token_address)
        if wallet.chain_type == "solana":
            return await self._send_spl_token(
                wallet, token_address, to_address, amount, decimals, claimed_tx_id=claimed_tx_id
            )
        elif wallet.chain_type != "evm":
            raise NotImplementedError(f"Chain type {wallet.chain_type} not supported")

        web3 = self._get_web3(chain_name)
        chain = get_chain_by_name(chain_name)

        amount_raw = int(amount * Decimal(10**decimals))

        nonce = web3.eth.get_transaction_count(Web3.to_checksum_address(wallet.address))
        gas_price = web3.eth.gas_price

        if chain_name == "tempo":
            # TIP-20 transferWithMemo (Tempo native). build_transfer_with_memo
            # returns {to, data, value}; we add the standard tx fields here.
            from bot.services.tempo_tip20 import tempo_tip20

            base = tempo_tip20.build_transfer_with_memo(
                token_address=token_address,
                to=to_address,
                amount=amount_raw,
                memo=memo or "",
            )
            tx = {
                "from": Web3.to_checksum_address(wallet.address),
                "to": base["to"],
                "data": base["data"],
                "value": base.get("value", 0),
                "nonce": nonce,
                "gasPrice": gas_price,
                "chainId": chain.chain_id,
            }
        else:
            # ERC20 transfer ABI
            abi = [
                {
                    "constant": False,
                    "inputs": [
                        {"name": "_to", "type": "address"},
                        {"name": "_value", "type": "uint256"},
                    ],
                    "name": "transfer",
                    "outputs": [{"name": "", "type": "bool"}],
                    "type": "function",
                }
            ]

            contract = web3.eth.contract(address=Web3.to_checksum_address(token_address), abi=abi)

            # Build transaction
            tx = contract.functions.transfer(
                Web3.to_checksum_address(to_address), amount_raw
            ).build_transaction(
                {
                    "nonce": nonce,
                    "gasPrice": gas_price,
                    "chainId": chain.chain_id,
                    **(
                        {"from": Web3.to_checksum_address(wallet.address)}
                        if estimate_as_sender
                        else {}
                    ),
                }
            )

        # Estimate gas
        tx["gas"] = web3.eth.estimate_gas(tx)

        # Sign based on wallet provider. Signing itself is pre-broadcast and
        # safe to let fail normally; only the send_raw_transaction call is
        # ambiguous once invoked.
        if wallet.is_turnkey_wallet:
            signed_tx_hex = await self._sign_via_turnkey(wallet, tx)
            raw_tx = bytes.fromhex(signed_tx_hex.replace("0x", ""))
        else:
            private_key = self.get_private_key(wallet)
            if not private_key.startswith("0x"):
                private_key = "0x" + private_key
            signed = Account.sign_transaction(tx, private_key)
            # eth-account >= 0.13 uses raw_transaction (snake_case)
            raw_tx = getattr(signed, "raw_transaction", None) or signed.rawTransaction

        tx_hash = self._broadcast_evm_raw_tx(web3, raw_tx, claimed_tx_id=claimed_tx_id)
        return tx_hash.hex()

    async def _sign_via_turnkey(self, wallet: HotWallet, transaction: dict) -> str:
        """Sign a transaction via Turnkey API."""
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()

        # Serialize transaction for Turnkey (requires chainId; see serialize_unsigned_evm_tx)
        from bot.services.wallet import serialize_unsigned_evm_tx

        unsigned_tx_hex = serialize_unsigned_evm_tx(transaction)

        signed_tx = await client.sign_transaction(
            unsigned_transaction=unsigned_tx_hex,
            sign_with=wallet.address,
            transaction_type="TRANSACTION_TYPE_ETHEREUM",
            organization_id=None,  # Main org for hot wallets
        )

        return signed_tx


# Global instance
hot_wallet_service = HotWalletService()
