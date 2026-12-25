"""Wallet management service for EVM and Solana chains."""

import asyncio
import contextlib
import ctypes
import hashlib
import json
import logging
import threading
import time
import uuid
from contextvars import ContextVar
import weakref
from typing import Optional
from web3 import Web3
from eth_account import Account
from solders.keypair import Keypair
from solana.rpc.async_api import AsyncClient as SolanaClient
import base58
import aiohttp

from bot.config.settings import settings
from bot.services.balance_readings import ChainReading, save_readings
from bot.services.rpc_manager import rpc_manager
from bot.config.chains import CHAINS, ChainType, get_chain_by_name
from bot.config.tokens import get_token_address, get_token_decimals
from bot.utils.encryption import encrypt_private_key
from bot.utils.envelope_crypto import (
    encrypt_private_key_v2,
    encode_for_db,
    get_private_key_with_auto_migrate,
    run_key_op,
    SCHEME_LEGACY_FERNET_V1,
    SCHEME_KMS_AESGCM_V2,
)
from bot.utils.validators import validate_private_key
from bot.models.user import Wallet
from database.db import get_session

logger = logging.getLogger(__name__)

# Starknet endpoint cooldowns, keyed by the label from settings.starknet_rpc_endpoints().
# Module-level on purpose: WalletService is instantiated in several places and the
# breaker must be shared, or every instance re-discovers the same dead endpoint.
_STARKNET_COOLDOWN: dict[str, float] = {}
_STARKNET_QUOTA_COOLDOWN_SECONDS = 120.0  # HTTP 429: the provider told us to back off
# HTTP 503 from Alchemy Starknet is -32001 "Unable to complete request": the
# network is not enabled on the API key's app. That is a configuration fault,
# not a blip — 30 s cooldowns just burned a failed first hop on every call
# (165 warnings in 40 min) and pushed the ZAN fallback into 429s.
_STARKNET_UNAVAILABLE_COOLDOWN_SECONDS = 900
_STARKNET_FAILURE_COOLDOWN_SECONDS = 30.0
# A cancellation counts as "this endpoint is slow" only if the request had been
# in flight at least this long (the balance path's per-call budget is 4 s).
_STARKNET_SLOW_CANCEL_SECONDS = 2.0

# Cap on in-flight Solana portfolio requests (get_solana_all_balances). The
# balance refresher runs 5 wallets at once against one or two endpoints that
# limit requests per second; a 429 is never cached, so a burst that rate-limits
# itself is refetched on the next pass. It covers nothing else: single-balance
# reads skip it (see _solana_rpc_post), and swaps, withdrawals, the tx poller and
# token checks call the RPC on their own.
_SOLANA_RPC_MAX_CONCURRENCY = 4
# Per event loop: a Semaphore binds to the loop that first waits on it.
_SOLANA_RPC_SEMAPHORES: (
    "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]"
) = weakref.WeakKeyDictionary()
# Endpoints that refused a JSON-RPC batch and then answered the same calls sent
# singly. They are asked one call at a time from then on.
_SOLANA_NO_BATCH_URLS: set[str] = set()


def _solana_rpc_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _SOLANA_RPC_SEMAPHORES.get(loop)
    if sem is None:
        sem = _SOLANA_RPC_SEMAPHORES[loop] = asyncio.Semaphore(_SOLANA_RPC_MAX_CONCURRENCY)
    return sem


# Never-activated TRON addresses whose TRC20 contracts all answered zero. Most users
# have one, and asking every contract again on each refresh would use up TronGrid's quota.
_TRON_EMPTY_UNTIL: dict[str, float] = {}
_TRON_EMPTY_TTL_SECONDS = 300.0

# Chains that failed during one get_complete_balances call. The balance readers
# below report a failed read as 0.0, so this is how that call tells "empty" from
# "unread". Unset (the default) for every other caller, where it does nothing.
_unread_chains: ContextVar[Optional[set[str]]] = ContextVar("unread_chains", default=None)


def _note_unread(chain_name: str) -> None:
    unread = _unread_chains.get()
    if unread is not None:
        unread.add(chain_name)


# Solana token program ids — one getTokenAccountsByOwner per program returns
# every token account the owner has, so a portfolio fetch is 3 RPC calls
# (getBalance + classic SPL + Token-2022) instead of one call per mint.
SOLANA_TOKEN_PROGRAM_IDS = (
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",  # classic SPL
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",  # Token-2022 (PYUSD, ...)
)


# ---------------------------------------------------------------------------
# Backup-key access guard (R4) — backup private keys are the highest-value secret
# in the system. This logs every backup-key decryption (for downstream alerting)
# and blocks a clear exfiltration loop (an attacker who controls a session
# repeatedly triggering decryptions to dump every key). Limits are deliberately
# generous so they never trip legitimate signing; with WALLET_PROVIDER=turnkey the
# backup/fallback decrypt path is rarely hit at all.
#
# The automatic Turnkey-outage fallback is logged but never blocked: it returns a
# signature, not the key, and it signs once per transaction, so a cap would stop a
# large bulk payment (up to 100 recipients) partway through.
# ---------------------------------------------------------------------------
try:
    from bot.utils.rate_limiter import RateLimitExceeded
except Exception:  # pragma: no cover - rate_limiter is always present in practice

    class RateLimitExceeded(Exception):  # type: ignore
        pass


def _zeroize_str(value: str) -> None:
    """Best-effort scrub of a secret string after use (defense-in-depth).

    Python ``str`` is immutable and may be interned or shared, so its backing
    storage cannot be overwritten in place without risking interpreter
    corruption. True wiping of key material is done on the decoded
    ``bytearray`` at the call sites; this helper centralizes the intent for the
    string form and is intentionally guarded so it never raises into a signing
    path (the key must be scrubbed even when signing throws).
    """
    if not value:
        return
    try:
        scratch = bytearray(value.encode("utf-8", "ignore"))
        ctypes.memset((ctypes.c_char * len(scratch)).from_buffer(scratch), 0, len(scratch))
    except Exception:
        pass


class _BackupKeyAccessGuard:
    def __init__(self, max_burst: int = 60, burst_window_seconds: float = 60.0):
        self.max_burst = max_burst
        self.burst_window_seconds = burst_window_seconds
        self._recent: dict[str, list] = {}
        self._lock = threading.Lock()

    def check(
        self,
        key_id: str,
        *,
        source: str = "raw_signer",
        wallet_id: Optional[int] = None,
        enforce: bool = True,
    ) -> None:
        """Log + anomaly-cap a backup-key decryption. Raises RateLimitExceeded on
        a burst far above any legitimate signing rate (likely exfiltration).

        With enforce=False a burst is logged but never blocked. Those calls have their
        own count, so they can't use up the budget of the enforced ones.
        """
        now = time.monotonic()
        bucket = key_id if enforce else f"{key_id}:unenforced"
        with self._lock:
            window_start = now - self.burst_window_seconds
            recent = [t for t in self._recent.get(bucket, []) if t > window_start]
            if enforce and len(recent) >= self.max_burst:
                logger.error(
                    "ANOMALY: backup key %s decrypted %d times in %.0fs — possible "
                    "key exfiltration attempt; blocking. (source=%s, wallet=%s)",
                    key_id,
                    len(recent),
                    self.burst_window_seconds,
                    source,
                    wallet_id,
                )
                raise RateLimitExceeded(
                    "Backup key access blocked: too many decryptions in a short window."
                )
            recent.append(now)
            self._recent[bucket] = recent
        if not enforce and len(recent) == self.max_burst + 1:
            logger.warning(
                "Backup key %s decrypted more than %d times in %.0fs; not blocked. "
                "(source=%s, wallet=%s)",
                key_id,
                self.max_burst,
                self.burst_window_seconds,
                source,
                wallet_id,
            )
        logger.info(
            "Backup private key decrypted (key=%s, source=%s, wallet=%s)",
            key_id,
            source,
            wallet_id,
        )


_backup_key_guard = _BackupKeyAccessGuard()


def _key_fingerprint(encrypted_private_key: str) -> str:
    """Stable per-wallet id for the access guard (hash of the ciphertext, not the key)."""
    return hashlib.sha256((encrypted_private_key or "").encode("utf-8")).hexdigest()[:16]


def decrypt_backup_key(wallet: Wallet, *, source: str, enforce: bool = True) -> str:
    """Decrypt a Turnkey wallet's stored backup key, through the access guard.

    Use this for every backup-key read in a running service. Pass enforce=False only for
    automatic signing that never hands the key to its caller.

    Raises:
        ValueError: If no backup key exists for this wallet
        RateLimitExceeded: If enforce is set and this wallet is over the burst limit
    """
    if not wallet.encrypted_private_key or wallet.encrypted_private_key == "turnkey_managed":
        raise ValueError(f"No backup key for wallet {wallet.id}")

    _backup_key_guard.check(
        _key_fingerprint(wallet.encrypted_private_key),
        source=source,
        wallet_id=wallet.id,
        enforce=enforce,
    )
    return get_private_key_with_auto_migrate(wallet, auto_migrate=False)


# ERC20 ABI for balance checking
ERC20_ABI = [
    {
        "constant": True,
        "inputs": [{"name": "_owner", "type": "address"}],
        "name": "balanceOf",
        "outputs": [{"name": "balance", "type": "uint256"}],
        "type": "function",
    },
    {
        "constant": True,
        "inputs": [],
        "name": "decimals",
        "outputs": [{"name": "", "type": "uint8"}],
        "type": "function",
    },
]


class WalletService:
    """Service for managing user wallets across chains."""

    def __init__(self):
        self._solana_client: Optional[SolanaClient] = None
        self._http_connector: Optional[aiohttp.TCPConnector] = None

    def _get_connector(self) -> aiohttp.TCPConnector:
        """Lazily create a single shared TCP connector.

        Every RPC/HTTP call reuses this connector (via connector_owner=False on
        the per-call ClientSession) so sockets are pooled and the c-ares/aiodns
        resolver is shared instead of being rebuilt per request. Under an RPC
        failure storm, a fresh ClientSession per call previously leaked
        file descriptors until c-ares failed on its netlink socket and the
        worker crashed.
        """
        if self._http_connector is None or self._http_connector.closed:
            self._http_connector = aiohttp.TCPConnector(
                limit=100,
                # Keyed dRPC serves ~10 chains from one host (lb.drpc.org);
                # 10/host queued calls past their RPC timeout.
                limit_per_host=32,
                ttl_dns_cache=300,
                enable_cleanup_closed=True,
            )
        return self._http_connector

    def _http_session(self) -> aiohttp.ClientSession:
        """Per-call session bound to the shared connector (does not own it).

        Default total timeout of 15s guards RPC/API calls that don't pass
        their own per-request timeout; call sites needing a different bound
        (e.g. _evm_rpc_call's configurable `timeout` param) still override it
        via the request-level `timeout=` kwarg on session.get/post.

        Deliberately separate from bot.utils.http_client.get_session(): that
        module owns one process-wide ClientSession or would violate the
        "never close the global session" rule. This service instead owns a
        single connector per WalletService instance and hands out a fresh,
        connector_owner=False ClientSession per call (see _get_connector),
        so `async with self._http_session() as session:` is safe to close on
        every call without tearing down the shared connector/DNS cache. This
        is intentional isolation, not accidental duplication of http_client.
        """
        return aiohttp.ClientSession(
            connector=self._get_connector(),
            connector_owner=False,
            timeout=aiohttp.ClientTimeout(total=15),
        )

    def _get_web3(self, chain_name: str) -> Web3:
        """Get Web3 instance for a chain via RPCManager."""
        from bot.services.rpc_manager import rpc_manager

        return rpc_manager.get_web3(chain_name)

    def _web3_cache_url(self, chain_name: str) -> str:
        """Get the URL currently cached for a chain (for failure reporting)."""
        cached = rpc_manager._web3_cache.get(chain_name.lower())
        return cached[1] if cached else ""

    def _invalidate_web3(self, chain_name: str):
        """Invalidate cached Web3 so next call picks a fresh RPC."""
        from bot.services.rpc_manager import rpc_manager

        rpc_manager.invalidate(chain_name)

    async def _evm_rpc_call(
        self,
        chain_name: str,
        method: str,
        params: list,
        timeout: float = 3.5,
        max_attempts: int = 1,
    ):
        """Make a JSON-RPC call via aiohttp — fully async, no thread pool blocking.

        With ``max_attempts`` > 1, fails over across distinct endpoints so a single
        rate-limited (429) or dead endpoint can't fail a call that matters (e.g. a
        pre-trade balance check). Default 1 keeps high-volume background callers
        from multiplying load when RPCs are timing out.
        """
        # Skip the network entirely when every endpoint for this chain is
        # circuit-open: firing a doomed request just opens a socket against a
        # known-dead RPC. Raising here (before any session is created) lets the
        # circuit cool down instead of being hammered every call.
        if rpc_manager.chain_all_circuits_open(chain_name):
            raise ConnectionError("all_circuits_open")
        first = rpc_manager.get_rpc_url(chain_name)
        urls = [first] + [u for u in rpc_manager.get_healthy_urls(chain_name) if u != first]
        payload = {"jsonrpc": "2.0", "method": method, "params": params, "id": 1}
        last_error: Exception | None = None
        async with self._http_session() as session:
            for url in urls[:max_attempts]:
                t0 = time.monotonic()
                try:
                    async with session.post(
                        url,
                        json=payload,
                        timeout=aiohttp.ClientTimeout(total=timeout),
                    ) as resp:
                        if resp.status == 429:
                            raise ConnectionError("rate_limited_429")
                        if resp.status != 200:
                            raise ConnectionError(f"http_{resp.status}")
                        try:
                            data = await resp.json()
                        except (aiohttp.ContentTypeError, ValueError) as e:
                            raise ConnectionError(f"non_json_response: {str(e)[:60]}") from e
                        if "error" in data:
                            raise ConnectionError(f"rpc_error: {str(data['error'])[:60]}")
                        rpc_manager.report_success(chain_name, url, (time.monotonic() - t0) * 1000)
                        return data.get("result")
                except Exception as e:
                    rpc_manager.report_failure(chain_name, url, str(e)[:80])
                    last_error = e
        raise last_error or ConnectionError(f"no_rpc_endpoints:{chain_name}")

    async def _get_solana_client(self) -> SolanaClient:
        """Get or create a Solana RPC client."""
        if self._solana_client is None:
            rpc_url = rpc_manager.get_rpc_url("solana")
            self._solana_client = SolanaClient(rpc_url)
        return self._solana_client

    # === Wallet Creation ===

    def create_evm_wallet(self) -> tuple[str, str]:
        """
        Create a new EVM wallet.

        Returns:
            Tuple of (address, private_key)
        """
        account = Account.create()
        return account.address, account.key.hex()

    def create_solana_wallet(self) -> tuple[str, str]:
        """
        Create a new Solana wallet.

        Returns:
            Tuple of (address, private_key as base58)
        """
        keypair = Keypair()
        address = str(keypair.pubkey())
        private_key = base58.b58encode(bytes(keypair)).decode()
        return address, private_key

    def create_tron_wallet(self) -> tuple[str, str]:
        """
        Create a new TRON wallet.

        Returns:
            Tuple of (address, private_key as hex)
        """
        from tronpy.keys import PrivateKey

        pk = PrivateKey.random()
        address = pk.public_key.to_base58check_address()
        return address, pk.hex()

    @staticmethod
    def _compute_starknet_address(public_key: int) -> str:
        """Compute the counterfactual Argent v0.4.0 account address for a pubkey.

        Argent v0.4.0 deploys guardian-less with constructor calldata
        [0, owner_pubkey, 0] (signer_type=Starknet, pubkey, guardian=None) and
        salt=pubkey, deployer_address=0 — the standard counterfactual scheme.
        """
        from starknet_py.hash.address import compute_address
        from bot.config.starknet_addresses import ARGENT_V040_CLASS_HASH

        address = compute_address(
            salt=public_key,
            class_hash=int(ARGENT_V040_CLASS_HASH, 16),
            constructor_calldata=[0, public_key, 0],
            deployer_address=0,
        )
        return hex(address)

    def create_starknet_wallet(self) -> tuple[str, str]:
        """
        Create a new Starknet wallet (Argent v0.4.0, counterfactual address).

        The account contract is NOT deployed here — receiving tokens at the
        computed address is safe pre-deployment; the first outgoing action
        must call ensure_starknet_deployed() first.

        Returns:
            Tuple of (address, private_key as hex felt)
        """
        from starknet_py.net.signer.stark_curve_signer import KeyPair

        key_pair = KeyPair.generate()
        address = self._compute_starknet_address(key_pair.public_key)
        return address, hex(key_pair.private_key)

    async def create_wallet(self, user_id: int, name: str, chain_type: str = "evm"):
        """
        Convenience method to create and save a wallet in one call.

        Routes to Turnkey if configured, otherwise creates local wallet.

        Args:
            user_id: Target user
            name: Label for the wallet
            chain_type: "evm", "solana", "tron", or "starknet"

        Returns:
            Wallet object
        """
        # Check if Turnkey is configured (Turnkey doesn't support TRON/Starknet yet)
        if settings.wallet_provider == "turnkey" and chain_type not in ("tron", "starknet"):
            return await self._create_turnkey_wallet(user_id, name, chain_type)

        # Local wallet creation
        if chain_type == "evm":
            address, pk = self.create_evm_wallet()
        elif chain_type == "solana":
            address, pk = self.create_solana_wallet()
        elif chain_type == "tron":
            address, pk = self.create_tron_wallet()
        elif chain_type == "starknet":
            address, pk = self.create_starknet_wallet()
        else:
            raise ValueError(f"Unsupported chain type: {chain_type}")

        return self.save_wallet(
            user_id=user_id, address=address, private_key=pk, chain_type=chain_type, name=name
        )

    async def _create_turnkey_wallet(self, user_id: int, name: str, chain_type: str) -> Wallet:
        """
        Create a wallet via Turnkey infrastructure.

        Args:
            user_id: Target user
            name: Label for the wallet
            chain_type: "evm" or "solana"

        Returns:
            Wallet object
        """
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()

        # Ensure user has a sub-organization
        sub_org_id = await self._ensure_user_sub_org(user_id)

        # Create wallet in user's sub-org. Turnkey requires wallet labels to be
        # unique within a sub-org, so append a short random suffix — otherwise a
        # user's second wallet of the same type (e.g. two "SOL Wallet"s) collides
        # on label "{name}_{user_id}_{chain_type}" and Turnkey returns 400. The
        # user-facing label stored in the DB (`name`) is unaffected.
        turnkey_wallet = await client.create_wallet(
            wallet_name=f"{name}_{user_id}_{chain_type}_{uuid.uuid4().hex[:8]}",
            chain_type=chain_type,
            organization_id=sub_org_id,
        )

        if not turnkey_wallet.address:
            raise RuntimeError("Turnkey wallet creation failed: no address returned")

        # Save wallet reference to database
        with get_session() as session:
            wallet = Wallet(
                user_id=user_id,
                address=turnkey_wallet.address,
                # For Turnkey wallets, use a placeholder to satisfy NOT NULL constraints if they exist
                encrypted_private_key="turnkey_managed",
                encryption_scheme="turnkey",
                wallet_provider="turnkey",
                turnkey_sub_org_id=sub_org_id,
                turnkey_wallet_id=turnkey_wallet.wallet_id,
                turnkey_account_id=turnkey_wallet.account_id,
                chain_type=chain_type,
                name=name,
                is_default=False,
            )
            session.add(wallet)
            session.flush()
            wallet_id = wallet.id

        logger.info(f"Created Turnkey wallet for user {user_id}: {turnkey_wallet.address}")

        # Export and backup private key from Turnkey (with retry)
        export_success = False
        for attempt in range(2):
            try:
                wallet_obj = self.get_wallet_by_id(wallet_id)
                if wallet_obj:
                    from bot.services.turnkey_export import export_and_backup_wallet

                    with get_session() as session:
                        attached = session.query(Wallet).filter(Wallet.id == wallet_id).first()
                        if attached:
                            await export_and_backup_wallet(attached, client, session)
                            export_success = True
                            break
            except Exception as e:
                logger.warning(
                    f"Backup key export attempt {attempt + 1}/2 failed for wallet {wallet_id}: {e}"
                )
                if attempt == 0:
                    import asyncio

                    await asyncio.sleep(2)

        if not export_success:
            logger.error(
                f"Backup key export FAILED for wallet {wallet_id} after 2 attempts — fallback signing will NOT work for this wallet"
            )

        return self.get_wallet_by_id(wallet_id)

    async def _ensure_user_sub_org(self, user_id: int) -> str:
        """
        Ensure user has a Turnkey sub-organization, creating one if needed.

        Args:
            user_id: Database user ID

        Returns:
            Sub-organization ID
        """
        from bot.services.turnkey_client import get_turnkey_client

        # Check if user already has a sub-org
        with get_session() as session:
            existing = (
                session.query(Wallet)
                .filter(
                    Wallet.user_id == user_id,
                    Wallet.wallet_provider == "turnkey",
                    Wallet.turnkey_sub_org_id.isnot(None),
                )
                .first()
            )

            if existing and existing.turnkey_sub_org_id:
                return existing.turnkey_sub_org_id

        # Create new sub-organization
        client = get_turnkey_client()
        sub_org = await client.create_sub_organization(f"user_{user_id}")

        logger.info(f"Created Turnkey sub-org for user {user_id}: {sub_org.sub_org_id}")
        return sub_org.sub_org_id

    # === Wallet Import ===

    def import_evm_wallet(self, private_key: str) -> str:
        """
        Import an EVM wallet from private key.

        Args:
            private_key: Private key (hex string, with or without 0x prefix)

        Returns:
            Wallet address

        Raises:
            ValueError: If private key is invalid
        """
        if not validate_private_key(private_key, "evm"):
            raise ValueError("Invalid EVM private key")

        if not private_key.startswith("0x"):
            private_key = "0x" + private_key

        account = Account.from_key(private_key)
        return account.address

    def import_solana_wallet(self, private_key: str) -> str:
        """
        Import a Solana wallet from private key.

        Args:
            private_key: Private key (base58 encoded or JSON array)

        Returns:
            Wallet address

        Raises:
            ValueError: If private key is invalid
        """
        if not validate_private_key(private_key, "solana"):
            raise ValueError("Invalid Solana private key")

        try:
            # Try base58 decoding
            key_bytes = base58.b58decode(private_key)
        except Exception:
            # Try JSON array
            key_bytes = bytes(json.loads(private_key))

        keypair = Keypair.from_bytes(key_bytes)
        return str(keypair.pubkey())

    def import_tron_wallet(self, private_key: str) -> str:
        """
        Import a TRON wallet from private key.

        Args:
            private_key: Private key (64 hex chars, with or without 0x prefix)

        Returns:
            TRON wallet address (base58check, starts with T)

        Raises:
            ValueError: If private key is invalid
        """
        if not validate_private_key(private_key, "tron"):
            raise ValueError("Invalid TRON private key")

        from tronpy.keys import PrivateKey as TronPrivateKey

        key_hex = private_key.replace("0x", "")
        pk = TronPrivateKey(bytes.fromhex(key_hex))
        return pk.public_key.to_base58check_address()

    def import_starknet_wallet(self, private_key: str) -> str:
        """
        Import a Starknet wallet from a private key (hex felt).

        The address is recomputed counterfactually for the Argent v0.4.0 class —
        keys imported from other account classes (Braavos, OZ) will map to a
        DIFFERENT address than the user's existing one.

        Args:
            private_key: Stark private key (hex felt, 0 < key < STARK prime)

        Returns:
            Starknet account address (hex)

        Raises:
            ValueError: If private key is invalid
        """
        if not validate_private_key(private_key, "starknet"):
            raise ValueError("Invalid Starknet private key")

        from starknet_py.net.signer.stark_curve_signer import KeyPair

        key = private_key.strip()
        key_int = int(key, 16)
        key_pair = KeyPair.from_private_key(key_int)
        return self._compute_starknet_address(key_pair.public_key)

    # === Database Operations ===

    def save_wallet(
        self,
        user_id: int,
        address: str,
        private_key: str,
        chain_type: str,
        name: str = "Default Wallet",
        is_default: bool = False,
        is_active: bool = True,
    ) -> Wallet:
        """
        Save a wallet to the database with encrypted private key.

        Uses KMS envelope encryption (v2) if configured, otherwise falls back to legacy.

        Args:
            user_id: Database user ID
            address: Wallet address
            private_key: Plain private key
            chain_type: "evm" or "solana"
            name: Wallet name
            is_default: Whether this is the default wallet

        Returns:
            Created Wallet object
        """
        if is_default and not is_active:
            # A hidden wallet must never become (or displace) the default.
            raise ValueError("an inactive wallet cannot be the default wallet")

        # Determine encryption scheme based on settings
        use_v2 = settings.wallet_encryption_scheme == SCHEME_KMS_AESGCM_V2

        if use_v2:
            # Use envelope encryption with KMS
            encrypted = encrypt_private_key_v2(private_key)
            db_fields = encode_for_db(encrypted)
        else:
            # Legacy Fernet encryption
            db_fields = {
                "encrypted_private_key": encrypt_private_key(private_key, settings.encryption_key),
                "encryption_scheme": SCHEME_LEGACY_FERNET_V1,
                "kms_wrapped_dek": None,
                "aesgcm_nonce": None,
                "kms_key_id": None,
                "key_version": 1,
            }

        with get_session() as session:
            # If setting as default, unset other defaults of same type
            if is_default:
                session.query(Wallet).filter(
                    Wallet.user_id == user_id,
                    Wallet.chain_type == chain_type,
                    Wallet.is_default == True,  # noqa: E712
                ).update({"is_default": False})

            wallet = Wallet(
                user_id=user_id,
                address=address,
                encrypted_private_key=db_fields["encrypted_private_key"],
                encryption_scheme=db_fields["encryption_scheme"],
                kms_wrapped_dek=db_fields.get("kms_wrapped_dek"),
                aesgcm_nonce=db_fields.get("aesgcm_nonce"),
                kms_key_id=db_fields.get("kms_key_id"),
                key_version=db_fields.get("key_version", 1),
                chain_type=chain_type,
                name=name,
                is_default=is_default,
                is_active=is_active,
            )
            session.add(wallet)
            session.flush()
            wallet_id = wallet.id

        return self.get_wallet_by_id(wallet_id)

    def get_wallet_by_id(self, wallet_id: int) -> Optional[Wallet]:
        """Get a wallet by ID."""
        with get_session() as session:
            return session.query(Wallet).filter(Wallet.id == wallet_id).first()

    def get_user_wallets(self, user_id: int, chain_type: Optional[str] = None) -> list[Wallet]:
        """Get all wallets for a user, optionally filtered by chain type."""
        with get_session() as session:
            query = session.query(Wallet).filter(
                Wallet.user_id == user_id, Wallet.is_active == True  # noqa: E712
            )
            if chain_type:
                query = query.filter(Wallet.chain_type == chain_type)
            return query.all()

    def get_default_wallet(self, user_id: int, chain_type: str) -> Optional[Wallet]:
        """Get the default wallet for a user and chain type."""
        with get_session() as session:
            wallet = (
                session.query(Wallet)
                .filter(
                    Wallet.user_id == user_id,
                    Wallet.chain_type == chain_type,
                    Wallet.is_default == True,  # noqa: E712
                    Wallet.is_active == True,  # noqa: E712
                )
                .first()
            )

            if not wallet:
                # Return first wallet of this type if no default
                wallet = (
                    session.query(Wallet)
                    .filter(
                        Wallet.user_id == user_id,
                        Wallet.chain_type == chain_type,
                        Wallet.is_active == True,  # noqa: E712
                    )
                    .first()
                )

            return wallet

    def get_private_key(self, wallet: Wallet, auto_migrate: bool = True) -> str:
        """
        Decrypt and return the private key for a wallet.

        Handles both legacy (Fernet) and v2 (KMS + AES-GCM) encryption schemes.
        Optionally auto-migrates legacy wallets to v2 on first access.

        Note: Turnkey wallets do not have accessible private keys - they stay in TEEs.

        Args:
            wallet: Wallet object
            auto_migrate: Whether to migrate legacy wallets to v2

        Returns:
            Decrypted private key string

        Raises:
            ValueError: If wallet is a Turnkey wallet (keys don't leave Turnkey)
        """
        # Turnkey wallets don't have local private keys
        if wallet.is_turnkey_wallet:
            raise ValueError(
                "Cannot access private key for Turnkey wallet. "
                "Use sign_evm_transaction or sign_solana_transaction instead."
            )

        with get_session() as session:
            # Read the stored row; never session.merge() the caller's copy. Merge writes
            # every stale attribute back on commit, which can undo another writer's
            # key migration or re-wrap.
            row = session.get(type(wallet), wallet.id) if wallet.id is not None else None
            return get_private_key_with_auto_migrate(
                wallet_row=wallet if row is None else row,
                session=None if row is None else session,
                auto_migrate=auto_migrate,
            )

    def get_backup_private_key(self, wallet: Wallet) -> str:
        """
        Get the backup private key for a Turnkey wallet.

        Turnkey wallets store an encrypted backup key (exported at creation time)
        in the same DB columns as local wallets. This method decrypts and returns it.

        Args:
            wallet: Wallet object (must have backup key exported)

        Returns:
            Decrypted private key string

        Raises:
            ValueError: If no backup key exists for this wallet
            RateLimitExceeded: If this wallet's backup key is read too often
        """
        return decrypt_backup_key(wallet, source="get_backup_private_key")

    def get_tron_private_key(self, wallet: Wallet) -> str:
        """Get the private key for a TRON wallet (handles Turnkey backup fallback).

        Returns:
            Hex-encoded private key string (without 0x prefix)
        """
        if wallet.is_turnkey_wallet:
            pk = self.get_backup_private_key(wallet)
        else:
            pk = self.get_private_key(wallet)
        return pk.replace("0x", "")

    # === Balance Checking ===

    async def _fetch_evm_chain_multicall(
        self, chain_name: str, chain, address: str, retry_failed: bool = True
    ) -> ChainReading:
        """Fetch native + all token balances for a chain in ONE eth_call via Multicall3.

        Raises on failure (chain without Multicall3, RPC error) — caller falls
        back to the per-token RPC path. With retry_failed, each token whose inner
        call failed is read once more on its own; what still cannot be read is
        listed in ``unread``.
        """
        from bot.config.tokens import TOKENS, get_token_decimals
        from bot.utils.multicall import multicall_balances, NATIVE_KEY

        # Map token contract address (as passed) -> (symbol, decimals)
        token_addrs: list[str] = []
        addr_meta: dict[str, tuple[str, int]] = {}
        for token_symbol, token in TOKENS.items():
            token_addr = token.addresses.get(chain_name)
            if not token_addr:
                continue
            # Skip zero/null addresses (native tokens listed as 0x000...0)
            if token_addr.replace("0x", "").strip("0") == "":
                continue
            token_addrs.append(token_addr)
            addr_meta[token_addr] = (
                token_symbol,
                get_token_decimals(token_symbol, chain_name),
            )

        w3 = self._get_web3(chain_name)
        raw = await multicall_balances(w3, address, token_addrs)

        chain_balances: dict[str, float] = {}

        # Native balance (Tempo has no native gas token)
        native_raw = raw.get(NATIVE_KEY)
        unread: list[str] = []
        if chain_name != "tempo":
            if native_raw is None:
                unread.append(chain.native_token)
            elif native_raw > 0:
                chain_balances[chain.native_token] = native_raw / (10**chain.native_decimals)

        reverted: list[str] = []
        for token_addr in token_addrs:
            symbol, decimals = addr_meta[token_addr]
            raw_balance = raw.get(token_addr)
            if raw_balance is None:
                reverted.append(symbol)
                continue
            balance = raw_balance / (10**decimals)
            if balance > 0:
                chain_balances[symbol] = balance

        # Inner calls that reverted fall back per-token — concurrently. These ran
        # sequentially inside the caller's 4s multicall budget, so a chain with a
        # few reverting tokens (ethereum had 3 misconfigured addresses) timed out
        # on every wallet whenever one fallback hit a slow endpoint.
        if reverted and retry_failed:
            fallbacks = await asyncio.gather(
                *(
                    _balance_or_none(
                        self.get_evm_token_balance(
                            chain_name, sym, address, strict=True, max_attempts=1
                        )
                    )
                    for sym in reverted
                )
            )
            for sym, fallback in zip(reverted, fallbacks):
                if fallback is None:
                    unread.append(sym)
                elif fallback > 0:
                    chain_balances[sym] = fallback
        else:
            unread.extend(reverted)

        return ChainReading(time.time(), chain_balances, unread)

    async def _read_evm_chain_batched(
        self, chain_name: str, chain, address: str, timeout: float, retry_failed: bool = True
    ) -> ChainReading:
        """_fetch_evm_chain_multicall under the shared RPC limit, reporting endpoint health."""
        try:
            async with _balance_rpc_semaphore():
                t0 = time.monotonic()
                reading = await asyncio.wait_for(
                    self._fetch_evm_chain_multicall(
                        chain_name, chain, address, retry_failed=retry_failed
                    ),
                    timeout=timeout,
                )
        except asyncio.TimeoutError:
            url = self._web3_cache_url(chain_name)
            if url:
                rpc_manager.report_failure(chain_name, url, "multicall_timeout")
            self._invalidate_web3(chain_name)
            logger.info(f"Balance multicall timed out on {chain_name}")
            raise
        # Feed the multicall path's outcome back to rpc_manager: it uses
        # a cached per-chain Web3 that only fails over when the
        # endpoint's circuit opens, and nothing on this path reported
        # health — so a slow endpoint stayed selected indefinitely.
        url = self._web3_cache_url(chain_name)
        if url:
            rpc_manager.report_success(chain_name, url, (time.monotonic() - t0) * 1000)
        return reading

    async def read_chains_once(self, address: str, chain_type: str, chains: set[str]) -> None:
        """Read the given chains and save what came back (see balance_readings).

        For request handlers: one batched call per EVM chain and nothing more. A
        chain that fails stays unread instead of being retried token by token.
        """
        if chain_type != "evm":
            # Each of these types has a single chain and reads it in a few calls.
            await self._fetch_balances_live(address, chain_type)
            return
        names = sorted(chains)
        results = await asyncio.gather(
            *(
                self._read_evm_chain_batched(
                    name, CHAINS[name], address, timeout=4, retry_failed=False
                )
                for name in names
            ),
            return_exceptions=True,
        )
        await save_readings(
            address,
            chain_type,
            {n: r for n, r in zip(names, results) if isinstance(r, ChainReading)},
        )

    async def get_evm_token_balance(
        self,
        chain_name: str,
        token_symbol: str,
        address: str,
        strict: bool = False,
        max_attempts: int = 3,
    ) -> float:
        """Get ERC20 token balance via direct aiohttp JSON-RPC (no executor).

        strict=True raises BalanceUnavailableError instead of returning 0.0, and
        tries up to max_attempts endpoints first. Its subclass NoBalanceError
        means the chain did answer, and the contract has no balance to give.
        """
        token_address = get_token_address(token_symbol, chain_name)
        if not token_address:
            if strict:
                raise BalanceUnavailableError(f"unknown token {token_symbol} on {chain_name}")
            return 0.0

        # Skip zero/null addresses (native tokens listed as 0x000...0)
        if token_address.replace("0x", "").strip("0") == "":
            return await self.get_evm_native_balance(
                chain_name, address, strict=strict, max_attempts=max_attempts
            )

        # ABI-encode balanceOf(address): selector + 32-byte padded address
        selector = "70a08231"
        padded_addr = address.lower().replace("0x", "").zfill(64)
        data = f"0x{selector}{padded_addr}"
        checksum_contract = Web3.to_checksum_address(token_address)

        try:
            result = await self._evm_rpc_call(
                chain_name,
                "eth_call",
                [{"to": checksum_contract, "data": data}, "latest"],
                max_attempts=max_attempts if strict else 1,
            )
            if not result or not str(result).startswith("0x"):
                if strict:
                    raise BalanceUnavailableError(f"empty balanceOf result on {chain_name}")
                return 0.0
            if result == "0x":
                if strict:
                    raise NoBalanceError(f"no {token_symbol} contract on {chain_name}")
                return 0.0
            balance_raw = int(result, 16)
            decimals = get_token_decimals(token_symbol, chain_name)
            return balance_raw / (10**decimals)
        except BalanceUnavailableError:
            raise
        except Exception as e:
            reason = str(e).lower()
            if strict and ("revert" in reason or "execution error" in reason):
                raise NoBalanceError(f"{token_symbol} balanceOf reverted on {chain_name}") from e
            if strict:
                raise BalanceUnavailableError(f"{chain_name} RPC unavailable: {e}") from e
            if not str(e).startswith("rpc_error"):
                # An rpc_error is an answer from a live endpoint: balanceOf
                # reverts on a token that is misconfigured for this chain.
                _note_unread(chain_name)
            return 0.0

    async def get_evm_native_balance(
        self, chain_name: str, address: str, strict: bool = False, max_attempts: int = 3
    ) -> float:
        """Get native token balance (ETH, BNB, etc.) via direct aiohttp JSON-RPC.

        strict=True raises BalanceUnavailableError when the balance can't be read,
        instead of reporting 0.0 (which pre-trade checks would misreport as an
        insufficient balance).
        """
        # Tempo has no native gas token — skip entirely.
        if chain_name == "tempo":
            return 0.0

        chain = get_chain_by_name(chain_name)
        if not chain:
            if strict:
                raise BalanceUnavailableError(f"unknown chain: {chain_name}")
            return 0.0

        checksum = Web3.to_checksum_address(address)
        try:
            # Failover only for strict (pre-trade) reads: background refreshers
            # fan out hundreds of lenient calls, and retrying each timeout 3x
            # amplifies load on an already-saturated worker.
            result = await self._evm_rpc_call(
                chain_name,
                "eth_getBalance",
                [checksum, "latest"],
                max_attempts=max_attempts if strict else 1,
            )
            if not result or not str(result).startswith("0x"):
                if strict:
                    raise BalanceUnavailableError(f"empty eth_getBalance result on {chain_name}")
                _note_unread(chain_name)
                return 0.0
            return int(result, 16) / (10**chain.native_decimals)
        except BalanceUnavailableError:
            raise
        except Exception as e:
            if strict:
                raise BalanceUnavailableError(f"{chain_name} RPC unavailable: {e}") from e
            _note_unread(chain_name)
            return 0.0

    async def _solana_rpc_post(
        self,
        session: aiohttp.ClientSession,
        payload: dict,
        context: str,
        *,
        url: Optional[str] = None,
        skip_queue: bool = False,
    ) -> dict:
        """POST one JSON-RPC payload to ``url``, or the healthiest Solana endpoint.

        Reports the outcome to rpc_manager so rate-limited (429) or blocked
        (403) endpoints circuit-open and the next call rotates to another URL
        — without this the fetcher hammers the same dead endpoint forever.

        ``skip_queue`` is for reads a user is waiting on, like the balance check
        before a swap: those must not wait for background refreshes.
        """
        async with contextlib.nullcontext() if skip_queue else _solana_rpc_semaphore():
            url = url or rpc_manager.get_rpc_url("solana")
            start = time.monotonic()
            async with session.post(url, json=payload) as resp:
                self._raise_for_solana_status(resp.status, url, context)
                try:
                    result = await resp.json()
                except (aiohttp.ContentTypeError, ValueError) as e:
                    rpc_manager.report_failure("solana", url, "invalid_json")
                    logger.warning(f"Solana RPC sent a non-JSON answer {context}")
                    raise ConnectionError("Solana RPC sent a non-JSON answer") from e
        self._raise_for_solana_error(result, url, context)
        rpc_manager.report_success("solana", url, (time.monotonic() - start) * 1000)
        return result

    @staticmethod
    def _raise_for_solana_status(status: int, url: str, context: str) -> None:
        if status == 429:
            rpc_manager.report_failure("solana", url, "rate_limited_429")
            logger.warning(f"Solana RPC rate limited (429) {context}")
            raise ConnectionError("Solana RPC rate limited")
        if status >= 400:
            rpc_manager.report_failure("solana", url, f"http_{status}")
            logger.warning(f"Solana RPC HTTP {status} {context}")
            raise ConnectionError(f"Solana RPC HTTP {status}")

    @staticmethod
    def _raise_for_solana_error(result: dict, url: str, context: str) -> None:
        if "error" in result:
            rpc_manager.report_failure("solana", url, f"rpc_error: {str(result['error'])[:80]}")
            logger.warning(f"Solana RPC error {context}: {result['error']}")
            raise ConnectionError(f"Solana RPC error: {result['error']}")
        if result.get("result") is None:
            # Neither a result nor an error: unknown, which is not a zero balance.
            rpc_manager.report_failure("solana", url, "empty_result")
            logger.warning(f"Solana RPC answered without a result {context}")
            raise ConnectionError("Solana RPC answered without a result")

    async def _solana_rpc_post_many(
        self, session: aiohttp.ClientSession, payloads: list[dict], context: str
    ) -> list[dict]:
        """Send several JSON-RPC calls as one HTTP request, results in input order.

        Every payload needs a unique ``id``: a batch may be answered in any
        order. An endpoint that refuses batches is not unhealthy, so anything but
        a 429 or a JSON list (a 403, a 5xx, a body that isn't JSON) is not reported
        as a failure, which could park it for hours. The calls are sent to the same
        endpoint one by one instead, and those report its real state.
        """
        ids = [p.get("id") for p in payloads]
        if None in ids or len(set(ids)) != len(ids):
            raise ValueError("batched Solana payloads need unique, non-null ids")

        body = None
        async with _solana_rpc_semaphore():
            url = rpc_manager.get_rpc_url("solana")
            start = time.monotonic()
            if url not in _SOLANA_NO_BATCH_URLS:
                async with session.post(url, json=payloads) as resp:
                    if resp.status == 429:
                        self._raise_for_solana_status(resp.status, url, context)
                    if resp.status < 400:
                        try:
                            body = await resp.json()
                        except (aiohttp.ContentTypeError, ValueError):
                            body = None

        if not isinstance(body, list):
            results = [await self._solana_rpc_post(session, p, context, url=url) for p in payloads]
            if url not in _SOLANA_NO_BATCH_URLS:
                # Only now: if the single calls had failed too, the endpoint was
                # down and may well take batches once it is back.
                _SOLANA_NO_BATCH_URLS.add(url)
                logger.info("A Solana endpoint refused a JSON-RPC batch; using single calls")
            return results

        by_id = {entry.get("id"): entry for entry in body if isinstance(entry, dict)}
        for entry in by_id.values():
            self._raise_for_solana_error(entry, url, context)
        missing = [i for i in ids if i not in by_id]
        if missing:
            rpc_manager.report_failure("solana", url, "batch_missing_response")
            raise ConnectionError(f"Solana RPC batch missing id {missing[0]!r}")
        rpc_manager.report_success("solana", url, (time.monotonic() - start) * 1000)
        return [by_id[i] for i in ids]

    @staticmethod
    def _solana_result_value(response: dict, expected: type):
        """``result.value``, or ConnectionError: an unreadable balance is not zero."""
        result = response["result"]
        value = result.get("value") if isinstance(result, dict) else None
        if not isinstance(value, expected):
            raise ConnectionError("Solana RPC answered with an unreadable balance")
        return value

    async def get_solana_all_balances(self, address: str) -> dict[str, float]:
        """Fetch SOL + every configured SPL token balance in one batched request.

        getBalance + one getTokenAccountsByOwner per token program (classic SPL
        and Token-2022), instead of one per-mint call — the per-mint fan-out was
        9+ concurrent requests per wallet and got the whole worker rate-limited.
        Raises ConnectionError on RPC failure so callers don't cache an empty
        result as truth.
        """
        from bot.config.tokens import TOKENS

        if rpc_manager.chain_all_circuits_open("solana"):
            raise ConnectionError("all_circuits_open")

        mint_to_symbol = {
            token.addresses["solana"]: symbol
            for symbol, token in TOKENS.items()
            if "solana" in token.addresses
        }

        balances: dict[str, float] = {}
        async with self._http_session() as session:
            native, *token_responses = await self._solana_rpc_post_many(
                session,
                [{"jsonrpc": "2.0", "id": "native", "method": "getBalance", "params": [address]}]
                + [
                    {
                        "jsonrpc": "2.0",
                        "id": f"accounts:{program_id}",
                        "method": "getTokenAccountsByOwner",
                        "params": [address, {"programId": program_id}, {"encoding": "jsonParsed"}],
                    }
                    for program_id in SOLANA_TOKEN_PROGRAM_IDS
                ],
                f"fetching balances for {address[:8]}...",
            )
            lamports = self._solana_result_value(native, int)
            if lamports > 0:
                balances["SOL"] = lamports / 1e9

            for result in token_responses:
                for account in self._solana_result_value(result, list):
                    try:
                        info = account["account"]["data"]["parsed"]["info"]
                        symbol = mint_to_symbol.get(info.get("mint"))
                        if not symbol:
                            continue
                        amount = int(info["tokenAmount"]["amount"])
                        decimals = info["tokenAmount"]["decimals"]
                    except (KeyError, TypeError, ValueError):
                        continue
                    if amount > 0:
                        balances[symbol] = balances.get(symbol, 0.0) + amount / (10**decimals)
        return balances

    async def get_solana_token_balance(
        self,
        token_symbol: str,
        address: str,
    ) -> float:
        """
        Get SPL token balance for a Solana address.

        Returns:
            Token balance as float, or raises on RPC error
        """
        token_mint = get_token_address(token_symbol, "solana")
        if not token_mint:
            return 0.0

        if rpc_manager.chain_all_circuits_open("solana"):
            raise ConnectionError("all_circuits_open")

        try:
            async with self._http_session() as session:
                result = await self._solana_rpc_post(
                    session,
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "getTokenAccountsByOwner",
                        "params": [address, {"mint": token_mint}, {"encoding": "jsonParsed"}],
                    },
                    f"fetching {token_symbol} for {address[:8]}...",
                    skip_queue=True,
                )
                if "result" in result and result["result"]["value"]:
                    accounts = result["result"]["value"]
                    total_balance = 0
                    for account in accounts:
                        info = account["account"]["data"]["parsed"]["info"]
                        amount = int(info["tokenAmount"]["amount"])
                        decimals = info["tokenAmount"]["decimals"]
                        total_balance += amount / (10**decimals)
                    return total_balance

            return 0.0
        except ConnectionError:
            raise  # Let RPC errors propagate to _safe_call
        except Exception as e:
            logger.warning(f"Failed to fetch Solana token balance: {e}")
            return 0.0

    async def get_solana_native_balance(self, address: str) -> float:
        """Get SOL balance for an address. Raises on RPC error."""
        if rpc_manager.chain_all_circuits_open("solana"):
            raise ConnectionError("all_circuits_open")
        try:
            async with self._http_session() as session:
                result = await self._solana_rpc_post(
                    session,
                    {"jsonrpc": "2.0", "id": 1, "method": "getBalance", "params": [address]},
                    f"fetching SOL for {address[:8]}...",
                    skip_queue=True,
                )
                if "result" in result:
                    lamports = result["result"]["value"]
                    return lamports / 1e9  # Convert lamports to SOL

            return 0.0
        except ConnectionError:
            raise  # Let RPC errors propagate to _safe_call
        except Exception as e:
            logger.warning(f"Failed to fetch SOL balance for {address[:8]}...: {e}")
            return 0.0

    async def get_tron_native_balance(self, address: str) -> float:
        """Get TRX balance for a TRON address."""
        try:
            rpc_url = rpc_manager.get_rpc_url("tron") or "https://api.trongrid.io"
            async with self._http_session() as session:
                url = f"{rpc_url}/v1/accounts/{address}"
                async with session.get(url) as resp:
                    result = await resp.json()
                    if "data" in result and result["data"]:
                        balance = result["data"][0].get("balance", 0)
                        return balance / 1e6
                    if "data" not in result:  # an error body, e.g. rate limited
                        _note_unread("tron")
            return 0.0
        except Exception as e:
            logger.warning(f"Failed to fetch TRX balance for {address[:8]}...: {e}")
            _note_unread("tron")
            return 0.0

    async def get_tron_token_balance(self, token_symbol: str, address: str) -> float:
        """Get TRC20 token balance for a TRON address."""
        token_address = get_token_address(token_symbol, "tron")
        if not token_address or token_address == "native":
            return 0.0

        try:
            rpc_url = rpc_manager.get_rpc_url("tron") or "https://api.trongrid.io"
            async with self._http_session() as session:
                url = f"{rpc_url}/v1/accounts/{address}/tokens"
                async with session.get(url) as resp:
                    result = await resp.json()
                    if "data" in result:
                        for token_data in result["data"]:
                            if token_data.get("tokenId") == token_address:
                                decimals = token_data.get("tokenDecimal", 6)
                                balance = int(token_data.get("balance", 0))
                                return balance / (10**decimals)
            return 0.0
        except Exception as e:
            logger.warning(f"Failed to fetch TRC20 token balance for {address[:8]}...: {e}")
            _note_unread("tron")
            return 0.0

    async def get_tron_all_balances(self, address: str) -> dict[str, float]:
        """TRX + every configured TRC20 balance from one TronGrid account call.

        Raises ConnectionError on failure so callers don't take it for an empty wallet.
        """
        from bot.config.tokens import TOKENS

        rpc_url = rpc_manager.get_rpc_url("tron") or "https://api.trongrid.io"
        async with self._http_session() as session:
            async with session.get(f"{rpc_url}/v1/accounts/{address}") as resp:
                if resp.status != 200:
                    raise ConnectionError(f"TronGrid HTTP {resp.status}")
                result = await resp.json()
        accounts = result.get("data") if isinstance(result, dict) else None
        if not isinstance(accounts, list) or result.get("success") is False:
            raise ConnectionError("TronGrid answered without account data")

        if accounts:
            raw_by_contract = {"native": int(accounts[0].get("balance") or 0)}
            for entry in accounts[0].get("trc20") or []:
                raw_by_contract.update({contract: int(raw) for contract, raw in entry.items()})
        else:
            # Not activated: it has no TRX, but it can hold TRC20 tokens, because
            # receiving them does not activate an address. Only the contracts know.
            if _TRON_EMPTY_UNTIL.get(address, 0.0) > time.monotonic():
                return {}
            contracts = [
                token.addresses["tron"]
                for token in TOKENS.values()
                if token.addresses.get("tron", "native") != "native"
            ]
            raws = await asyncio.gather(
                *(self._get_trc20_balance_raw(rpc_url, c, address) for c in contracts)
            )
            raw_by_contract = dict(zip(contracts, raws))
            if any(raws):
                _TRON_EMPTY_UNTIL.pop(address, None)
            else:
                _TRON_EMPTY_UNTIL[address] = time.monotonic() + _TRON_EMPTY_TTL_SECONDS
        balances: dict[str, float] = {}
        for symbol, token in TOKENS.items():
            raw = raw_by_contract.get(token.addresses.get("tron", ""), 0)
            if raw > 0:
                balances[symbol] = raw / 10 ** get_token_decimals(symbol, "tron")
        return balances

    async def _get_trc20_balance_raw(self, rpc_url: str, contract: str, address: str) -> int:
        """balanceOf(address) on a TRC20 contract, in base units.

        Works for addresses that were never activated. Raises ConnectionError
        unless the contract answered with a number.
        """
        from bot.services.sunswap_api import _tron_address_to_hex

        payload = {
            "owner_address": "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",  # zero address: a view call
            "contract_address": contract,
            "function_selector": "balanceOf(address)",
            "parameter": _tron_address_to_hex(address),
            "visible": True,
        }
        async with self._http_session() as session:
            async with session.post(
                f"{rpc_url}/wallet/triggerconstantcontract", json=payload
            ) as resp:
                if resp.status != 200:
                    raise ConnectionError(f"TronGrid balanceOf HTTP {resp.status}")
                data = await resp.json()
        try:
            outcome, word = data["result"], data["constant_result"][0]
            if outcome.get("result") is True and "message" not in outcome and len(word) == 64:
                return int(word, 16)
        except (AttributeError, IndexError, KeyError, TypeError, ValueError):
            pass
        raise ConnectionError("TronGrid balanceOf gave no balance")

    # === Starknet ===

    @staticmethod
    def _starknet_selector(name: str) -> str:
        """Compute a Starknet entrypoint selector (sn_keccak) as 0x hex.

        sn_keccak(name) = keccak256(name) masked to 250 bits — computed via
        web3's keccak so balance reads don't require starknet_py.
        """
        digest = int.from_bytes(Web3.keccak(text=name), "big")
        return hex(digest & ((1 << 250) - 1))

    async def _starknet_rpc_call(self, method: str, params, timeout: float = 6.0):
        """JSON-RPC call against the Starknet RPC with primary→fallback failover.

        Endpoints that just failed are skipped for a cooldown (2 min on HTTP 429,
        30 s otherwise). Without it the balance refresher re-hit a quota-exhausted
        Alchemy on every token of every Starknet wallet, every pass — a warning
        storm that cost a failover round-trip per call and never succeeded.
        """
        endpoints = settings.starknet_rpc_endpoints()
        now = time.monotonic()
        live = [(label, u) for label, u in endpoints if _STARKNET_COOLDOWN.get(label, 0.0) <= now]
        if not live:
            raise ConnectionError(
                f"All Starknet RPCs cooling down after failures ({method} not attempted)"
            )

        payload = {"jsonrpc": "2.0", "method": method, "params": params, "id": 1}
        last_error: Optional[Exception] = None
        for label, url in live:
            # Re-check at attempt time: the balance refresher runs these calls
            # concurrently, and a sibling task may have tripped this endpoint
            # while we were waiting on the previous one.
            if _STARKNET_COOLDOWN.get(label, 0.0) > time.monotonic():
                continue
            started = time.monotonic()
            try:
                async with self._http_session() as session:
                    async with session.post(
                        url, json=payload, timeout=aiohttp.ClientTimeout(total=timeout)
                    ) as resp:
                        if resp.status != 200:
                            raise ConnectionError(f"http_{resp.status}")
                        data = await resp.json()
                        if "error" in data:
                            # Contract/RPC-level errors are real answers (e.g.
                            # CONTRACT_NOT_FOUND for undeployed accounts) — surface them.
                            return {"error": data["error"]}
                        return data.get("result")
            except asyncio.CancelledError:
                # The caller's wait_for timeout arrives here as cancellation, not
                # as an exception: a slow endpoint must still cool down or the
                # next token task retries it. Only count it when the request had
                # actually been in flight for a while — a group-wide cancel
                # (shutdown, batch retirement) must not cool healthy endpoints —
                # and never shorten a longer cooldown a sibling already set
                # (e.g. the 120 s quota cooldown). Never swallow the cancellation.
                if time.monotonic() - started >= _STARKNET_SLOW_CANCEL_SECONDS:
                    _STARKNET_COOLDOWN[label] = max(
                        _STARKNET_COOLDOWN.get(label, 0.0),
                        time.monotonic() + _STARKNET_FAILURE_COOLDOWN_SECONDS,
                    )
                raise
            except Exception as e:
                last_error = e
                reason = str(e)[:80]
                if "http_429" in reason:
                    cooldown = _STARKNET_QUOTA_COOLDOWN_SECONDS
                elif "http_503" in reason:
                    cooldown = _STARKNET_UNAVAILABLE_COOLDOWN_SECONDS
                else:
                    cooldown = _STARKNET_FAILURE_COOLDOWN_SECONDS
                _STARKNET_COOLDOWN[label] = max(
                    _STARKNET_COOLDOWN.get(label, 0.0), time.monotonic() + cooldown
                )
                # Log the endpoint label, never the URL: the Alchemy URL carries
                # the API key in its path (CodeQL clear-text-logging).
                logger.warning(
                    "Starknet RPC %s failed on %s: %s (cooling down %ds)",
                    method,
                    label,
                    reason,
                    int(cooldown),
                )
        if last_error is None:
            raise ConnectionError(
                f"All Starknet RPCs cooling down after failures ({method} not attempted)"
            )
        raise ConnectionError(f"All Starknet RPCs failed for {method}: {last_error}")

    async def get_starknet_token_balance_raw(
        self, token_symbol: str, address: str, *, strict: bool = False
    ) -> int:
        """Get an ERC-20 token balance on Starknet as the integer u256 base units.

        Exact (no float round-trip) — use this for any on-chain amount math.

        strict raises ConnectionError for every answer that is not a balance (an
        RPC error, a malformed result), so it can't be taken for an empty wallet.
        """
        token_address = get_token_address(token_symbol, "starknet")
        if not token_address:
            return 0

        try:
            result = await self._starknet_rpc_call(
                "starknet_call",
                [
                    {
                        "contract_address": token_address,
                        "entry_point_selector": self._starknet_selector("balanceOf"),
                        "calldata": [hex(int(address, 16))],
                    },
                    "latest",
                ],
            )
            if strict and not (isinstance(result, list) and len(result) == 2):
                raise ConnectionError(f"Starknet gave no {token_symbol} balance")
            if isinstance(result, dict) and "error" in result:
                return 0
            if not isinstance(result, list) or not result:
                return 0
            # u256 -> (low, high) limbs
            low = int(result[0], 16)
            high = int(result[1], 16) if len(result) > 1 else 0
            return (high << 128) | low
        except ConnectionError:
            raise  # Let RPC errors propagate to _safe_call
        except Exception as e:
            if strict:
                raise ConnectionError(f"Starknet {token_symbol} balance unreadable: {e}") from e
            logger.warning(f"Failed to fetch Starknet {token_symbol} balance: {e}")
            _note_unread("starknet")
            return 0

    async def get_starknet_token_balance(
        self, token_symbol: str, address: str, *, strict: bool = False
    ) -> float:
        """Get an ERC-20 token balance on Starknet via starknet_call balanceOf (float, display)."""
        raw = await self.get_starknet_token_balance_raw(token_symbol, address, strict=strict)
        decimals = get_token_decimals(token_symbol, "starknet")
        return raw / (10**decimals)

    async def get_starknet_native_balance(self, address: str) -> dict[str, float]:
        """Get the gas-relevant balances on Starknet: STRK (v3 fee token) + ETH."""
        strk, eth = await asyncio.gather(
            self.get_starknet_token_balance("STRK", address),
            self.get_starknet_token_balance("ETH", address),
        )
        return {"STRK": strk, "ETH": eth}

    async def is_starknet_deployed(self, address: str) -> bool:
        """Check whether a Starknet account contract is deployed (has a class hash)."""
        result = await self._starknet_rpc_call(
            "starknet_getClassHashAt", ["latest", hex(int(address, 16))]
        )
        if isinstance(result, dict) and "error" in result:
            return False  # CONTRACT_NOT_FOUND → undeployed
        return bool(result)

    async def _pick_paymaster_gas_token(self, address: str) -> Optional[str]:
        """Pick a gas token for the paymaster's default (user-pays) fee mode.

        Returns the address of the first of STRK/ETH/USDC the wallet actually
        holds AND the paymaster accepts, or None when there's no overlap.
        """
        from bot.config import starknet_addresses as sn
        from bot.services.starknet.paymaster import avnu_paymaster

        supported = await avnu_paymaster.get_supported_tokens()
        supported_addrs = set()
        for t in supported:
            addr = t.get("token_address") or t.get("tokenAddress") or t.get("address")
            if addr:
                supported_addrs.add(int(str(addr), 16))

        for symbol, token_addr in (("STRK", sn.STRK), ("ETH", sn.ETH), ("USDC", sn.USDC)):
            if int(token_addr, 16) not in supported_addrs:
                continue
            balance = await self.get_starknet_token_balance(symbol, address)
            if balance > 0:
                return token_addr
        return None

    async def _deploy_starknet_via_paymaster(self, wallet: Wallet) -> bool:
        """Try a SNIP-29 paymaster deploy (sponsored if API key, else gas-token).

        Returns True once the account is verified deployed; False when the
        paymaster path isn't viable (unavailable / no usable gas token).
        Raises PaymasterUnavailableError for PRE-submission failures (caller
        may fall back to self-paid deploy). Once the deploy tx was submitted
        (we hold a tx_hash, or PaymasterSubmittedError), raises RuntimeError
        after polling — the caller must NOT fall back (double-deploy risk).

        Key-material note: _zeroize_str scrubs only the private-key STRING;
        the int copies inside starknet_py's KeyPair (Python ints are
        immutable) cannot be zeroized and live until GC.
        """
        from bot.services.starknet.paymaster import (
            PaymasterSubmittedError,
            avnu_paymaster,
        )

        if not await avnu_paymaster.is_available():
            logger.info("AVNU paymaster unavailable; falling back to self-paid deploy")
            return False

        gas_token = None
        if not settings.avnu_paymaster_api_key:
            gas_token = await self._pick_paymaster_gas_token(wallet.address)
            if not gas_token:
                logger.info(
                    "No paymaster API key and no supported gas-token balance for %s; "
                    "falling back to self-paid deploy",
                    wallet.address,
                )
                return False

        from starknet_py.net.signer.stark_curve_signer import KeyPair

        private_key = await run_key_op(self.get_private_key, wallet)
        try:
            key_pair = KeyPair.from_private_key(int(private_key, 16))
        finally:
            _zeroize_str(private_key)

        try:
            tx_hash = await avnu_paymaster.deploy_account_via_paymaster(
                address=wallet.address,
                public_key=key_pair.public_key,
                gas_token=gas_token,
            )
            logger.info("Paymaster deploy submitted for %s: %s", wallet.address, tx_hash)
        except PaymasterSubmittedError as e:
            # Dispatched without a usable response — the deploy MAY have
            # landed. Fall through to polling; never let the caller re-deploy.
            tx_hash = None
            logger.warning(
                "Paymaster deploy for %s dispatched without response: %s",
                wallet.address,
                str(e)[:200],
            )

        # Pure deploys carry no client-side receipt object — poll the class
        # hash until the account materializes. The deploy tx was submitted (or
        # may have been), so on timeout we raise instead of letting the caller
        # fall back to a second, self-paid deploy.
        import asyncio as _asyncio

        for _ in range(60):  # 180s
            await _asyncio.sleep(3)
            if await self.is_starknet_deployed(wallet.address):
                logger.info("Starknet account deployed via paymaster: %s", wallet.address)
                return True
        raise RuntimeError(
            f"Starknet account deployment was submitted via the paymaster "
            f"(tx {tx_hash or 'unknown'}) and is still confirming — "
            "retry in a minute."
        )

    async def ensure_starknet_deployed(self, wallet: Wallet) -> None:
        """Deploy the user's Argent account if it isn't deployed yet.

        Phase 2: try the AVNU SNIP-29 paymaster first (sponsored when an API
        key is configured, else paid in whichever of STRK/ETH/USDC the wallet
        holds). ONLY pre-submission paymaster failures
        (PaymasterUnavailableError) fall back to the Phase 1 self-paid
        DEPLOY_ACCOUNT v3 path — once a paymaster deploy was (or may have
        been) submitted, we surface the "still confirming" error instead of
        risking a second deploy.

        Raises:
            ValueError: If the account holds no STRK to pay the deployment fee
                (and the paymaster path didn't apply).
            RuntimeError: If the deployment transaction is not accepted, or a
                paymaster deploy was submitted and is still confirming.
        """
        if await self.is_starknet_deployed(wallet.address):
            return

        if settings.starknet_paymaster_enabled:
            from bot.services.starknet.paymaster import PaymasterUnavailableError

            try:
                if await self._deploy_starknet_via_paymaster(wallet):
                    return
            except PaymasterUnavailableError as e:
                logger.warning(
                    "Paymaster deploy failed before submission for %s (%s); "
                    "falling back to self-paid",
                    wallet.address,
                    str(e)[:200],
                )
            # PaymasterSubmittedError / RuntimeError ("submitted, still
            # confirming") propagate — NEVER self-paid-deploy after a
            # possible submission.

        strk_balance = await self.get_starknet_token_balance("STRK", wallet.address)
        if strk_balance <= 0:
            raise ValueError(
                "Your Starknet account is not deployed yet and holds no STRK to pay "
                f"the deployment fee. Send a small amount of STRK (~0.5) to "
                f"{wallet.address} and try again."
            )

        from starknet_py.net.account.account import Account as StarknetAccount
        from starknet_py.net.signer.stark_curve_signer import KeyPair
        from bot.config.starknet_addresses import ARGENT_V040_CLASS_HASH
        from bot.services.starknet.client import get_starknet_chain_id, get_starknet_client

        private_key = await run_key_op(self.get_private_key, wallet)
        try:
            key_int = int(private_key, 16)
            key_pair = KeyPair.from_private_key(key_int)
            client = await get_starknet_client()

            result = await StarknetAccount.deploy_account_v3(
                address=int(wallet.address, 16),
                class_hash=int(ARGENT_V040_CLASS_HASH, 16),
                salt=key_pair.public_key,
                key_pair=key_pair,
                client=client,
                constructor_calldata=[0, key_pair.public_key, 0],
                chain=get_starknet_chain_id(),
                auto_estimate=True,
            )
            await result.wait_for_acceptance()
            # REVERTED deploys pass wait_for_acceptance silently — re-check the
            # class hash so a reverted deploy doesn't masquerade as success.
            if not await self.is_starknet_deployed(wallet.address):
                raise RuntimeError(
                    "Starknet account deployment reverted — STRK fee consumed, "
                    "account not deployed"
                )
            logger.info(f"Starknet account deployed: {wallet.address}")
        except (ValueError, RuntimeError):
            raise
        except Exception as e:
            msg = str(e)
            if "INSUFFICIENT" in msg.upper():
                raise ValueError(
                    "Not enough STRK to pay the account deployment fee. Send a small "
                    f"amount of STRK (~0.5) to {wallet.address} and try again."
                ) from e
            raise RuntimeError(f"Starknet account deployment failed: {msg[:200]}") from e
        finally:
            _zeroize_str(private_key)

    async def get_all_balances(self, wallet: Wallet) -> dict[str, dict[str, float]]:
        """
        Get all token balances for a wallet.

        Returns:
            Dict of chain_name -> {token_symbol: balance}

        Uses asyncio.gather to fetch all chains/tokens in parallel instead of
        sequentially, reducing latency from O(chains * tokens) to O(max_rpc_latency).
        """
        import asyncio
        from bot.config.tokens import TOKENS

        # Limit concurrency to avoid RPC rate limits
        sem = asyncio.Semaphore(10)

        async def _safe_fetch(coro):
            async with sem:
                try:
                    return await coro
                except Exception:
                    return 0.0

        balances: dict[str, dict[str, float]] = {}

        if wallet.chain_type == "evm":
            # Build all fetch tasks across all EVM chains in parallel
            async def _fetch_evm_chain(chain_name, chain):
                chain_balances: dict[str, float] = {}

                # Build tasks: native + all tokens for this chain
                tasks = []
                task_labels = []

                tasks.append(_safe_fetch(self.get_evm_native_balance(chain_name, wallet.address)))
                task_labels.append(chain.native_token)

                for token_symbol, token in TOKENS.items():
                    if chain_name in token.addresses:
                        tasks.append(
                            _safe_fetch(
                                self.get_evm_token_balance(chain_name, token_symbol, wallet.address)
                            )
                        )
                        task_labels.append(token_symbol)

                results = await asyncio.gather(*tasks)
                for label, bal in zip(task_labels, results):
                    if isinstance(bal, (int, float)) and bal > 0:
                        chain_balances[label] = bal

                return chain_name, chain_balances

            # Launch all chains in parallel
            chain_tasks = [
                _fetch_evm_chain(chain_name, chain)
                for chain_name, chain in CHAINS.items()
                if chain.chain_type == ChainType.EVM and not chain.is_testnet
            ]
            chain_results = await asyncio.gather(*chain_tasks, return_exceptions=True)
            for result in chain_results:
                if isinstance(result, tuple):
                    name, chain_bal = result
                    if chain_bal:
                        balances[name] = chain_bal

        elif wallet.chain_type == "solana":
            # Batched: one request instead of one per mint
            try:
                chain_balances = await asyncio.wait_for(
                    self.get_solana_all_balances(wallet.address), timeout=15
                )
            except (ConnectionError, asyncio.TimeoutError) as e:
                logger.warning(f"Solana balance fetch failed for {wallet.address[:8]}...: {e}")
                chain_balances = {}

            if chain_balances:
                balances["solana"] = chain_balances

        elif wallet.chain_type == "tron":
            chain_balances: dict[str, float] = {}

            # Parallel: TRX native + all TRC20 tokens
            tasks = []
            task_labels = []

            tasks.append(_safe_fetch(self.get_tron_native_balance(wallet.address)))
            task_labels.append("TRX")

            for token_symbol, token in TOKENS.items():
                if "tron" in token.addresses and token.addresses["tron"] != "native":
                    tasks.append(
                        _safe_fetch(self.get_tron_token_balance(token_symbol, wallet.address))
                    )
                    task_labels.append(token_symbol)

            results = await asyncio.gather(*tasks)
            for label, bal in zip(task_labels, results):
                if isinstance(bal, (int, float)) and bal > 0:
                    chain_balances[label] = bal

            if chain_balances:
                balances["tron"] = chain_balances

        elif wallet.chain_type == "starknet":
            chain_balances: dict[str, float] = {}

            tasks = []
            task_labels = []

            for token_symbol, token in TOKENS.items():
                if "starknet" in token.addresses:
                    tasks.append(
                        _safe_fetch(self.get_starknet_token_balance(token_symbol, wallet.address))
                    )
                    task_labels.append(token_symbol)

            results = await asyncio.gather(*tasks)
            for label, bal in zip(task_labels, results):
                if isinstance(bal, (int, float)) and bal > 0:
                    chain_balances[label] = bal

            if chain_balances:
                balances["starknet"] = chain_balances

        return balances

    async def get_balances_by_address(
        self, address: str, chain_type: str
    ) -> dict[str, dict[str, float]]:
        """
        Get all token balances for an address without needing a Wallet object.

        Uses a cache-first strategy (60s TTL).  On cache miss, uses Alchemy
        batch API for supported EVM chains and falls back to per-token RPC
        for unsupported chains and Solana.
        """
        from bot.utils.cache import balance_cache

        cache_key = f"bal:{address}:{chain_type}"

        # --- Layer 2: cache-first read ---
        cached = await balance_cache.get(cache_key)
        if cached is not None:
            return cached

        # --- Cache miss → live fetch ---
        balances = await self._fetch_balances_live(address, chain_type)

        # Don't cache empty results caused by RPC failures
        rpc_failed = balances.pop("_solana_rpc_failed", False)
        rpc_failed = balances.pop("_rpc_failed", False) or rpc_failed
        if not rpc_failed:
            await balance_cache.set(cache_key, balances)
        else:
            logger.warning(f"Skipping cache for {chain_type}:{address[:8]}... due to RPC failures")

        return balances

    async def get_complete_balances(
        self, address: str, chain_type: str
    ) -> dict[str, dict[str, float]]:
        """Live balances for an address, or BalanceUnavailableError if any chain
        could not be read.

        get_balances_by_address reports an unreadable chain as empty, which is
        fine for a screen the user can refresh but not for a stored or pushed
        total. Not cached: a cached entry does not say whether it was complete.
        """
        unread: set[str] = set()
        token = _unread_chains.set(unread)
        try:
            balances = await self._fetch_balances_live(address, chain_type)
        finally:
            _unread_chains.reset(token)
        if balances.pop("_solana_rpc_failed", False):
            unread.add("solana")
        if balances.pop("_rpc_failed", False) and not unread:
            unread.add(chain_type)
        if unread:
            raise BalanceUnavailableError(f"could not read: {', '.join(sorted(unread))}")
        return balances

    async def _fetch_balances_live(
        self, address: str, chain_type: str
    ) -> dict[str, dict[str, float]]:
        """Fetch balances from RPCs / Alchemy (no caching)."""
        from bot.config.tokens import TOKENS

        CALL_TIMEOUT = 4  # seconds per RPC call (must exceed HTTPProvider timeout of 3s)
        GLOBAL_TIMEOUT = 20  # seconds for entire balance fetch

        balances: dict[str, dict[str, float]] = {}
        readings: dict[str, ChainReading] = {}

        def _note_reading(chain_name: str, held: dict[str, float], results: dict) -> None:
            """Keep a token-by-token read, unless every call in it failed."""
            unread = [sym for sym, res in results.items() if not isinstance(res, (int, float))]
            if unread:
                _note_unread(chain_name)
            if len(unread) < len(results):
                readings[chain_name] = ChainReading(time.time(), held, unread)

        async def _safe_call(coro, default=0.0, label: str = ""):
            """Wrap an RPC call with a timeout. Returns None on RPC errors (not 0.0)."""
            chain_label = label.split(":")[0] or chain_type
            try:
                # Bounded: the timeout starts once a slot is held, so queueing
                # behind other wallets' calls isn't counted as an RPC timeout.
                async with _balance_rpc_semaphore():
                    return await asyncio.wait_for(coro, timeout=CALL_TIMEOUT)
            except asyncio.TimeoutError:
                logger.warning(f"RPC call timed out{f' ({label})' if label else ''}")
                _note_unread(chain_label)
                return None  # Distinguish timeout from zero balance
            except ConnectionError as e:
                logger.warning(f"RPC connection error: {e}")
                _note_unread(chain_label)
                return None  # RPC failed — don't report as zero
            except Exception as e:
                logger.warning(f"Unexpected RPC error: {e}")
                _note_unread(chain_label)
                return default

        async def _fetch_evm_chain_alchemy(chain_name, chain):
            """Fetch all balances for a single EVM chain via Alchemy batch API."""
            from bot.services.alchemy_client import get_alchemy_client
            from bot.config.tokens import get_token_decimals

            client = get_alchemy_client()
            chain_balances: dict[str, float] = {}

            try:
                # 1. Native balance via Alchemy
                native = await asyncio.wait_for(
                    client.get_native_balance(address, chain_name),
                    timeout=CALL_TIMEOUT,
                )
                if native and native > 0:
                    chain_balances[chain.native_token] = native

                # 2. All ERC-20 balances in ONE call
                raw_balances = await asyncio.wait_for(
                    client.get_token_balances_raw(address, chain_name),
                    timeout=CALL_TIMEOUT,
                )

                # Build reverse lookup: lowercase contract address → (symbol, decimals)
                addr_to_token: dict[str, tuple[str, int]] = {}
                for token_symbol, token in TOKENS.items():
                    token_addr = token.addresses.get(chain_name)
                    if token_addr:
                        addr_to_token[token_addr.lower()] = (
                            token_symbol,
                            get_token_decimals(token_symbol, chain_name),
                        )

                for contract_lower, raw_balance in raw_balances.items():
                    entry = addr_to_token.get(contract_lower)
                    if entry:
                        symbol, decimals = entry
                        balance = raw_balance / (10**decimals)
                        if balance > 0:
                            chain_balances[symbol] = balance

            except Exception as e:
                logger.debug(f"Alchemy fetch failed for {chain_name}, falling back to RPC: {e}")
                # Fall back to per-token RPC
                return await _fetch_evm_chain_rpc(chain_name, chain)

            return chain_name, chain_balances

        async def _fetch_evm_chain_rpc(chain_name, chain):
            """Fetch all balances for a single EVM chain — Multicall3 batch first,
            per-token RPC calls as fallback. Returns (chain_name, None) when this
            read timed out, so the caller doesn't cache the partial result."""
            try:
                reading = await self._read_evm_chain_batched(
                    chain_name, chain, address, timeout=CALL_TIMEOUT
                )
                readings[chain_name] = reading
                if reading.unread:
                    _note_unread(chain_name)
                return chain_name, reading.balances
            except asyncio.TimeoutError:
                # The chain's endpoint is slow: fanning out one call per token to
                # it only multiplies load (this is what saturated the worker —
                # ~94 concurrent calls per wallet). Report nothing for this chain.
                _note_unread(chain_name)
                return chain_name, None
            except Exception as e:
                logger.debug(
                    f"Multicall3 fetch failed for {chain_name}, "
                    f"falling back to per-token RPC: {e}"
                )

            chain_balances: dict[str, float] = {}

            tasks = []
            task_keys = []

            # Native balance
            tasks.append(
                _safe_call(
                    _balance_or_none(
                        self.get_evm_native_balance(
                            chain_name, address, strict=True, max_attempts=1
                        )
                    ),
                    label=chain_name,
                )
            )
            task_keys.append(chain.native_token)

            # Token balances
            for token_symbol, token in TOKENS.items():
                if chain_name in token.addresses:
                    tasks.append(
                        _safe_call(
                            _balance_or_none(
                                self.get_evm_token_balance(
                                    chain_name, token_symbol, address, strict=True, max_attempts=1
                                )
                            ),
                            label=f"{chain_name}:{token_symbol}",
                        )
                    )
                    task_keys.append(token_symbol)

            results = await asyncio.gather(*tasks, return_exceptions=True)

            for key, result in zip(task_keys, results):
                if isinstance(result, (int, float)) and result > 0:
                    chain_balances[key] = result
            _note_reading(chain_name, chain_balances, dict(zip(task_keys, results)))

            return chain_name, chain_balances

        try:
            async with asyncio.timeout(GLOBAL_TIMEOUT):
                if chain_type == "evm":
                    # Always use RPC rotator — Alchemy token batch API has monthly caps
                    # that take down ALL balance fetching when exceeded. The RPC manager
                    # handles failover across chainlist.org + configured endpoints.
                    chain_tasks = []
                    for chain_name, chain in CHAINS.items():
                        if chain.chain_type != ChainType.EVM or chain.is_testnet:
                            continue
                        chain_tasks.append(_fetch_evm_chain_rpc(chain_name, chain))

                    results = await asyncio.gather(*chain_tasks, return_exceptions=True)

                    for result in results:
                        if isinstance(result, tuple):
                            chain_name, chain_balances = result
                            if chain_balances is None:
                                # Unread (timeout / slow-chain cooldown): the
                                # result is partial and must not be cached.
                                balances["_rpc_failed"] = True
                            elif chain_balances:
                                balances[chain_name] = chain_balances
                        else:
                            balances["_rpc_failed"] = True

                elif chain_type == "solana":
                    # Batched: one request instead of one per mint
                    try:
                        chain_balances = await asyncio.wait_for(
                            self.get_solana_all_balances(address), timeout=CALL_TIMEOUT * 3
                        )
                        if chain_balances:
                            balances["solana"] = chain_balances
                        readings["solana"] = ChainReading(time.time(), chain_balances, [])
                    except (ConnectionError, asyncio.TimeoutError) as e:
                        logger.warning(f"Solana balance fetch failed for {address[:8]}...: {e}")
                        # Mark that Solana fetch failed — prevents caching empty as truth
                        balances["_solana_rpc_failed"] = True

                elif chain_type == "tron":
                    try:
                        chain_balances = await asyncio.wait_for(
                            self.get_tron_all_balances(address), timeout=CALL_TIMEOUT
                        )
                        if chain_balances:
                            balances["tron"] = chain_balances
                        readings["tron"] = ChainReading(time.time(), chain_balances, [])
                    except Exception as e:
                        logger.warning(f"Tron balance fetch failed for {address[:8]}...: {e}")
                        balances["_rpc_failed"] = True

                elif chain_type == "starknet":
                    chain_balances: dict[str, float] = {}

                    tasks = []
                    task_keys = []

                    for token_symbol, token in TOKENS.items():
                        if "starknet" in token.addresses:
                            tasks.append(
                                _safe_call(
                                    self.get_starknet_token_balance(
                                        token_symbol, address, strict=True
                                    )
                                )
                            )
                            task_keys.append(token_symbol)

                    results = await asyncio.gather(*tasks, return_exceptions=True)

                    for key, result in zip(task_keys, results):
                        if isinstance(result, (int, float)) and result > 0:
                            chain_balances[key] = result

                    if chain_balances:
                        balances["starknet"] = chain_balances
                    if None in results:
                        balances["_rpc_failed"] = True  # partial: don't cache as truth
                    _note_reading("starknet", chain_balances, dict(zip(task_keys, results)))

        except asyncio.TimeoutError:
            logger.warning(f"Global timeout fetching balances for {address}")
            # Chains still in flight are missing: partial, don't cache as truth.
            balances["_rpc_failed"] = True

        await save_readings(address, chain_type, readings)
        return balances

    # === Transaction Signing ===

    async def sign_evm_transaction(self, wallet: Wallet, transaction: dict) -> str:
        """
        Sign an EVM transaction.

        Routes to Turnkey for Turnkey wallets, local signing for local wallets.
        Falls back to local signing using backup key if Turnkey is unavailable.

        Args:
            wallet: Wallet to sign with
            transaction: Transaction dict

        Returns:
            Signed transaction hex string
        """
        # Checked before routing so neither Turnkey, its local fallback, nor local
        # signing can produce an unprotected (pre-EIP-155, replayable) transaction.
        # Every path (Turnkey, its local fallback, local) signs the normalized int chainId.
        transaction = {**transaction, "chainId": require_evm_chain_id(transaction)}

        if wallet.is_turnkey_wallet:
            from bot.services.turnkey_fallback import sign_evm_with_fallback

            return await sign_evm_with_fallback(self, wallet, transaction)

        return await run_key_op(self._sign_evm_local, wallet, transaction)

    def _sign_evm_local(self, wallet: Wallet, transaction: dict) -> str:
        """Sign EVM transaction with local private key."""
        private_key = self.get_private_key(wallet)
        if not private_key.startswith("0x"):
            private_key = "0x" + private_key

        try:
            signed = Account.sign_transaction(transaction, private_key)
            return signed.raw_transaction.hex()
        finally:
            # Scrub the key from memory even if signing raises.
            _zeroize_str(private_key)

    async def sign_typed_data(self, wallet: Wallet, typed_data: dict) -> str:
        """Sign EIP-712 typed data. Falls back to local signing if Turnkey is down."""
        if wallet.is_turnkey_wallet:
            from bot.services.turnkey_fallback import sign_typed_data_with_fallback

            return await sign_typed_data_with_fallback(self, wallet, typed_data)

        return await run_key_op(self._sign_typed_data_local, wallet, typed_data)

    def _sign_typed_data_local(self, wallet: Wallet, typed_data: dict) -> str:
        """Sign EIP-712 typed data with local private key."""
        from eth_account.messages import encode_typed_data

        private_key = self.get_private_key(wallet)
        if not private_key.startswith("0x"):
            private_key = "0x" + private_key

        account = Account.from_key(private_key)
        encoded_message = encode_typed_data(full_message=typed_data)
        signed = account.sign_message(encoded_message)
        return signed.signature.hex()

    async def _sign_typed_data_via_turnkey(self, wallet: Wallet, typed_data: dict) -> str:
        """Sign typed data via Turnkey."""
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()
        return await client.sign_typed_data(
            typed_data=typed_data,
            sign_with=wallet.address,
            organization_id=wallet.turnkey_sub_org_id,
        )

    async def _sign_evm_via_turnkey(self, wallet: Wallet, transaction: dict) -> str:
        """Sign EVM transaction via Turnkey API."""
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()

        # Serialize transaction to hex for Turnkey
        # Turnkey expects the unsigned transaction as hex
        unsigned_tx_hex = self._serialize_evm_transaction(transaction)

        signed_tx = await client.sign_transaction(
            unsigned_transaction=unsigned_tx_hex,
            sign_with=wallet.address,  # Sign with the wallet address
            transaction_type="TRANSACTION_TYPE_ETHEREUM",
            organization_id=wallet.turnkey_sub_org_id,
        )

        return signed_tx

    def _serialize_evm_transaction(self, transaction: dict) -> str:
        """Serialize an EVM transaction to unsigned hex for Turnkey signing."""
        return serialize_unsigned_evm_tx(transaction)

    async def sign_solana_transaction(self, wallet: Wallet, transaction_bytes: bytes) -> bytes:
        """
        Sign a Solana transaction. Falls back to local signing if Turnkey is down.

        Args:
            wallet: Wallet to sign with
            transaction_bytes: Serialized transaction

        Returns:
            Signed transaction bytes
        """
        if wallet.is_turnkey_wallet:
            from bot.services.turnkey_fallback import sign_solana_with_fallback

            return await sign_solana_with_fallback(self, wallet, transaction_bytes)

        return await run_key_op(self._sign_solana_local, wallet, transaction_bytes)

    def _sign_solana_local(self, wallet: Wallet, transaction_bytes: bytes) -> bytes:
        """Sign Solana transaction with local private key."""
        from solders.transaction import VersionedTransaction

        private_key = self.get_private_key(wallet)
        # Hold the decoded key in a mutable bytearray so it can actually be
        # wiped afterwards. base58.b58decode returns immutable bytes, so the
        # previous isinstance(key_bytes, bytearray) guard was always False and
        # zeroization never ran — the key lingered in memory after signing.
        key_bytes = None
        try:
            try:
                key_bytes = bytearray(base58.b58decode(private_key))
            except Exception:
                key_bytes = bytearray(json.loads(private_key))

            keypair = Keypair.from_bytes(bytes(key_bytes))
            tx = VersionedTransaction.from_bytes(transaction_bytes)
            tx.sign([keypair])
            return bytes(tx)
        finally:
            _zeroize_str(private_key)
            if key_bytes is not None:
                ctypes.memset(
                    (ctypes.c_char * len(key_bytes)).from_buffer(key_bytes), 0, len(key_bytes)
                )

    async def _sign_solana_via_turnkey(self, wallet: Wallet, transaction_bytes: bytes) -> bytes:
        """Sign Solana transaction via Turnkey API."""
        from bot.services.turnkey_client import get_turnkey_client

        client = get_turnkey_client()

        # Convert transaction bytes to hex
        unsigned_tx_hex = "0x" + transaction_bytes.hex()

        signed_tx_hex = await client.sign_transaction(
            unsigned_transaction=unsigned_tx_hex,
            sign_with=wallet.address,
            transaction_type="TRANSACTION_TYPE_SOLANA",
            organization_id=wallet.turnkey_sub_org_id,
        )

        # Convert back to bytes
        return bytes.fromhex(signed_tx_hex.replace("0x", ""))

    async def sign_and_broadcast_tron_transaction(self, wallet: Wallet, tx_request: dict) -> str:
        """
        Sign and broadcast a TRON transaction from Li.Fi tx_request.

        TRON transactions must be signed and broadcast through TronGrid/fullnode API.
        Li.Fi returns the raw transaction JSON which we sign locally and submit.
        For Turnkey wallets with backup keys, uses the backup key for local signing.

        Args:
            wallet: Wallet to sign with
            tx_request: Li.Fi transaction request containing TRON transaction data

        Returns:
            Transaction hash (txID)
        """
        from tronpy.keys import PrivateKey as TronPrivateKey

        # TRON always signs locally — use backup key for Turnkey wallets
        if wallet.is_turnkey_wallet:
            private_key_hex = await run_key_op(self.get_backup_private_key, wallet)
        else:
            private_key_hex = await run_key_op(self.get_private_key, wallet)
        pk = TronPrivateKey(bytes.fromhex(private_key_hex.replace("0x", "")))

        rpc_url = rpc_manager.get_rpc_url("tron") or "https://api.trongrid.io"

        # Li.Fi provides the raw TRON transaction in tx_request
        raw_txn = tx_request.get("rawTransaction") or tx_request
        tx_id = raw_txn.get("txID", "")
        raw_data_hex = raw_txn.get("raw_data_hex", "")

        # Sign the transaction ID (32-byte hash)
        signature = pk.sign(bytes.fromhex(tx_id))

        # Broadcast via TronGrid API
        signed_payload = {
            "raw_data": raw_txn.get("raw_data", {}),
            "raw_data_hex": raw_data_hex,
            "txID": tx_id,
            "signature": [signature.hex()],
        }

        async with self._http_session() as session:
            async with session.post(
                f"{rpc_url}/wallet/broadcasttransaction",
                json=signed_payload,
            ) as resp:
                result = await resp.json()
                if result.get("result") is True:
                    return result.get("txid", tx_id)
                error_msg = result.get("message", "Unknown error")
                if isinstance(error_msg, str) and error_msg.startswith("0x"):
                    error_msg = bytes.fromhex(error_msg[2:]).decode("utf-8", errors="replace")
                raise Exception(f"TRON broadcast failed: {error_msg}")

    def sign_evm_transaction_raw(
        self,
        encrypted_private_key: str,
        transaction: dict,
        encryption_scheme: str = None,
        kms_wrapped_dek: str = None,
        aesgcm_nonce: str = None,
        kms_key_id: str = None,
        key_version: int = None,
    ) -> str:
        """
        Sign an EVM transaction using encrypted private key directly.

        Supports both legacy and v2 encryption schemes.
        Not compatible with Turnkey wallets - use sign_evm_transaction() instead.

        Args:
            encrypted_private_key: Encrypted private key string
            transaction: Transaction dict
            encryption_scheme: Encryption scheme (None = legacy)
            kms_wrapped_dek: Base64 KMS-wrapped DEK (v2 only)
            aesgcm_nonce: Base64 AES-GCM nonce (v2 only)
            kms_key_id: KMS key identifier (v2 only)
            key_version: Key version (v2 only)

        Returns:
            Signed transaction hex string
        """
        if encrypted_private_key == "turnkey_managed":
            raise ValueError(
                "Cannot sign with raw method for Turnkey wallets. "
                "Use sign_evm_transaction() with a Wallet object instead."
            )
        from bot.utils.envelope_crypto import decrypt_wallet_key

        # R4: throttle + log every backup-key decryption (exfiltration guard).
        _backup_key_guard.check(_key_fingerprint(encrypted_private_key))

        private_key = decrypt_wallet_key(
            encrypted_private_key=encrypted_private_key,
            encryption_scheme=encryption_scheme,
            kms_wrapped_dek=kms_wrapped_dek,
            aesgcm_nonce=aesgcm_nonce,
            kms_key_id=kms_key_id,
            key_version=key_version,
        )

        if not private_key.startswith("0x"):
            private_key = "0x" + private_key

        signed = Account.sign_transaction(transaction, private_key)
        return signed.raw_transaction.hex()

    def sign_solana_transaction_raw(
        self,
        encrypted_private_key: str,
        transaction_bytes: bytes,
        encryption_scheme: str = None,
        kms_wrapped_dek: str = None,
        aesgcm_nonce: str = None,
        kms_key_id: str = None,
        key_version: int = None,
    ) -> bytes:
        """
        Sign a Solana transaction using encrypted private key directly.

        Supports both legacy and v2 encryption schemes.
        Not compatible with Turnkey wallets - use sign_solana_transaction() instead.

        Args:
            encrypted_private_key: Encrypted private key string
            transaction_bytes: Serialized transaction
            encryption_scheme: Encryption scheme (None = legacy)
            kms_wrapped_dek: Base64 KMS-wrapped DEK (v2 only)
            aesgcm_nonce: Base64 AES-GCM nonce (v2 only)
            kms_key_id: KMS key identifier (v2 only)
            key_version: Key version (v2 only)

        Returns:
            Signed transaction bytes
        """
        if encrypted_private_key == "turnkey_managed":
            raise ValueError(
                "Cannot sign with raw method for Turnkey wallets. "
                "Use sign_solana_transaction() with a Wallet object instead."
            )
        from solders.transaction import VersionedTransaction
        from bot.utils.envelope_crypto import decrypt_wallet_key

        # R4: throttle + log every backup-key decryption (exfiltration guard).
        _backup_key_guard.check(_key_fingerprint(encrypted_private_key))

        private_key = decrypt_wallet_key(
            encrypted_private_key=encrypted_private_key,
            encryption_scheme=encryption_scheme,
            kms_wrapped_dek=kms_wrapped_dek,
            aesgcm_nonce=aesgcm_nonce,
            kms_key_id=kms_key_id,
            key_version=key_version,
        )

        try:
            key_bytes = base58.b58decode(private_key)
        except Exception:
            key_bytes = bytes(json.loads(private_key))

        keypair = Keypair.from_bytes(key_bytes)

        # Deserialize, sign, and serialize
        tx = VersionedTransaction.from_bytes(transaction_bytes)
        tx.sign([keypair])

        return bytes(tx)


# Cap on concurrent balance RPC calls across all wallets in this process. The
# balance refresher runs batches of wallets x every EVM chain x every token;
# unbounded, that was ~470 in-flight calls for 5 wallets, which saturated the
# worker so every provider "timed out" and passes never completed.
_BALANCE_RPC_CONCURRENCY = 24
_balance_rpc_sem: asyncio.Semaphore | None = None


def _balance_rpc_semaphore() -> asyncio.Semaphore:
    global _balance_rpc_sem
    if _balance_rpc_sem is None:
        _balance_rpc_sem = asyncio.Semaphore(_BALANCE_RPC_CONCURRENCY)
    return _balance_rpc_sem


class BalanceUnavailableError(Exception):
    """A balance could not be read (RPC failure) — distinct from a zero balance."""


class NoBalanceError(BalanceUnavailableError):
    """The chain answered, but there is no such contract or its balanceOf reverts.

    Pre-trade checks treat it like any unavailable balance. For a portfolio it
    means the wallet holds nothing there: unlike an outage, waiting won't help.
    """


async def _balance_or_none(balance) -> float | None:
    """Await a strict balance read. None means it could not be read."""
    try:
        return await balance
    except NoBalanceError:
        return 0.0
    except Exception:
        return None


class InvalidTransactionError(ValueError):
    """The transaction itself is unsignable (e.g. no chainId). Never retried/fallen back."""


def _to_int(value) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, str):
        return int(value, 16) if value.lower().startswith("0x") else int(value)
    return int(value)


def _tx_type(tx: dict) -> int | None:
    """The tx's EIP-2718 type as an int, or None when absent.

    Raises InvalidTransactionError, not the bare ValueError/TypeError `_to_int`
    would, for an un-coercible `type` (`"0xzz"`, `[]`, ...): this runs before
    the try in serialize_unsigned_evm_tx, so a bare one would reach
    sign_evm_with_fallback as a Turnkey outage and cost a backup-key decrypt.
    """
    try:
        return _to_int(tx.get("type"))
    except (TypeError, ValueError) as e:
        raise InvalidTransactionError(f"Unsignable EVM transaction: bad type field: {e}") from e


def require_evm_chain_id(transaction: dict) -> int:
    """Return chainId as an int; raise if missing or zero (would be replayable)."""
    try:
        chain_id = _to_int(transaction.get("chainId"))
    except (TypeError, ValueError):
        chain_id = None
    if not chain_id:
        raise InvalidTransactionError("Refusing to sign EVM transaction without a valid chainId")
    return chain_id


def serialize_unsigned_evm_tx(transaction: dict) -> str:
    """Unsigned serialized EVM tx (hex) for Turnkey TRANSACTION_TYPE_ETHEREUM.

    keccak of the returned bytes is exactly the signing hash eth_account would
    sign, for both typed (EIP-1559/2930: `type || rlp(fields)`) and legacy
    (EIP-155: `rlp([..., chainId, 0, 0])`) transactions. Uses eth_account's own
    serializers so hex-string / HexBytes fields encode correctly.

    chainId is required: defaulting it (previously to 1) would sign a valid
    Ethereum-mainnet transaction that anyone could replay there. For legacy
    transactions nonce and gasPrice are required for the same class of reason —
    see the comment on the legacy branch below.

    Raises:
        InvalidTransactionError: the transaction is unsignable as given — no
            valid chainId, no explicit positive gas limit, a legacy
            transaction with no nonce or no gasPrice, or rejected by
            eth_account's field validation or rlp's encoding. This is the only
            exception type this function raises for a malformed transaction,
            for typed (EIP-1559/2930) and legacy alike, which is what lets
            `sign_evm_with_fallback` tell a bad transaction apart from a
            signing-backend outage: it re-raises this without tripping the
            Turnkey circuit breaker or decrypting the wallet's backup key to
            retry. That invariant is enforced structurally by the wrapper
            below, not by enumerating exception types: review found three
            rounds of escapes (a bare TypeError from the typed encoding, rlp's
            RLPException, then OverflowError from a float("inf") field and
            AttributeError from authorizationList), so this now fails closed
            on anything unexpected instead of listing what to catch.
    """
    try:
        return _serialize_unsigned_evm_tx(transaction)
    except InvalidTransactionError:
        raise
    except Exception as e:
        # Fail closed. Anything escaping as another exception type — including
        # from a future eth_account or rlp release — reads to
        # sign_evm_with_fallback as a Turnkey outage and costs a circuit-breaker
        # failure plus a KMS backup-key decrypt. Nothing in here legitimately
        # raises a retryable error, so answering 400 even on a bug of our own is
        # strictly cheaper than an unnecessary decrypt of a user's backup key.
        raise InvalidTransactionError(f"Unsignable EVM transaction: {type(e).__name__}: {e}") from e


def _serialize_unsigned_evm_tx(transaction: dict) -> str:
    """Body of serialize_unsigned_evm_tx. Always call through that wrapper,
    which guarantees a malformed transaction raises InvalidTransactionError."""
    import rlp
    from eth_account._utils.legacy_transactions import (
        serializable_unsigned_transaction_from_dict,
    )
    from eth_account._utils.transaction_utils import transaction_rpc_to_rlp_structure
    from eth_account.typed_transactions import TypedTransaction
    from toolz import dissoc

    chain_id = require_evm_chain_id(transaction)

    tx = dissoc(transaction, "from")
    tx["chainId"] = chain_id
    if "input" in tx and "data" not in tx:
        tx["data"] = tx.pop("input")
    if _tx_type(tx) == 0:
        tx.pop("type", None)  # eth_account rejects an explicit legacy type 0
    # Checked before the typed/legacy split so both paths fail the same way. On
    # the typed path a missing `gas` key otherwise surfaces as a bare TypeError
    # from the encoding below (outside the try), which sign_evm_with_fallback
    # reads as a backend outage: it trips the circuit breaker and decrypts the
    # wallet's backup key to retry a transaction that is merely malformed.
    try:
        gas = _to_int(tx.get("gas"))
    except (TypeError, ValueError):
        gas = None
    if gas is None or gas <= 0:
        raise InvalidTransactionError(
            "Refusing to sign EVM transaction without an explicit, positive gas limit"
        )

    is_typed = "maxFeePerGas" in tx or _tx_type(tx) is not None
    if not is_typed:
        # nonce and gasPrice are load-bearing for anything that will be broadcast,
        # so they are required rather than defaulted. Defaulting them hid caller
        # bugs in two ways: nonce 0 is *valid* on a fresh wallet, so the signer
        # would happily sign a nonce the caller never chose, and gasPrice 0 is
        # accepted by some nodes and then never mines (a silent hang). Local
        # signing (eth_account's own Account.sign_transaction) already raises on
        # both, so this only stops the Turnkey path from being the laxer one.
        # InvalidTransactionError is re-raised by sign_evm_with_fallback rather
        # than tripping the breaker, so a caller bug never reaches the backup key.
        for key in ("nonce", "gasPrice"):
            if tx.get(key) is None:
                raise InvalidTransactionError(
                    f"Refusing to sign legacy EVM transaction without {key}"
                )
        # gas is required too, but checked above for typed and legacy alike.
        # value/data keep their defaults: 0 and "0x" are the genuine no-op
        # values and eth_account defaults them identically.
        for key, default in (("value", 0), ("data", "0x")):
            if tx.get(key) is None:
                tx[key] = default
        if not tx.get("to"):
            tx.pop("to", None)
    # The encoding is inside the try as well, not just the field validation
    # above it. eth_account raises a bare TypeError from the typed encoding for
    # any other absent required field (`nonce`, `maxFeePerGas`), and rlp raises
    # RLPException — which is not a ValueError — for a negative one. Left
    # uncaught, each of those reads to sign_evm_with_fallback as a Turnkey
    # outage rather than a malformed transaction, with the same cost: a tripped
    # circuit breaker and a KMS-decrypted backup key.
    try:
        unsigned = serializable_unsigned_transaction_from_dict(tx)
        if isinstance(unsigned, TypedTransaction):
            inner = unsigned.transaction
            fields = transaction_rpc_to_rlp_structure(dissoc(inner.dictionary, "v", "r", "s"))
            body = rlp.encode(inner.__class__._unsigned_transaction_serializer.from_dict(fields))
            return "0x" + (bytes([unsigned.transaction_type]) + body).hex()
        return "0x" + rlp.encode(unsigned).hex()
    except (TypeError, ValueError, rlp.exceptions.RLPException) as e:
        raise InvalidTransactionError(f"Unsignable EVM transaction: {e}") from e
