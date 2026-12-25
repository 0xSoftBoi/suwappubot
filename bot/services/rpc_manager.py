"""Centralized RPC endpoint manager with health tracking and smart selection.

Replaces all scattered Web3 creation patterns with a single entry point that:
- Fetches RPCs from chainlist.org on startup (with fallback to settings.py defaults)
- Health-checks every endpoint (latency + success rate)
- Routes traffic via weighted random selection (fast + reliable = higher weight)
- Circuit-breaks failing endpoints with exponential backoff
- Periodically refreshes health + discovers new endpoints
"""

import asyncio
import logging
import random
import re
import ssl
import time
from dataclasses import dataclass
from enum import Enum
from typing import Dict, List, Optional, Tuple
from urllib.parse import urlparse, urlsplit

import aiohttp
import requests
from requests.adapters import HTTPAdapter
from web3 import Web3

try:
    from web3.middleware import ExtraDataToPOAMiddleware as poa_middleware
except ImportError:
    from web3.middleware import geth_poa_middleware as poa_middleware

from bot.config.settings import settings

logger = logging.getLogger(__name__)

# Plan/credit exhaustion, as opposed to a transient error. -32001 is what
# 1rpc.io returns; the phrasings cover the common providers.
_QUOTA_ERROR = re.compile(
    r"-32001|usage limit|quota|credits? exceeded|exceeded .{0,20}plan|payment required|"
    r"insufficient funds for (?:rpc|request)",
    re.IGNORECASE,
)

# Endpoint is gone or now gated — same class of problem as quota exhaustion, and
# for the same reason it must not go back into rotation in ten minutes.
#
# A host that does not resolve will not resolve on the next attempt, and a public
# endpoint answering 401/403 has been put behind a key. The generic backoff caps
# at 600s, so these were re-probed every 10 minutes forever: production logs
# showed 288 consecutive failures on each of ~20 endpoints (that is what a 600s
# retry looks like after two days), and the resulting wall of WARNING lines
# drowned the worker's logs so thoroughly that the log buffer covered only a few
# minutes — which is why an unrelated incident could not be debugged from them.
#
# Measured 2026-08-15: polygon/avax/optimism/zksync .meowrpc.com are NXDOMAIN,
# polygon/optimism/ava blastapi public answer 403, rpc.ftm.tools answers 401 —
# while eth/base/bsc/arbitrum on the same domains still serve fine. The failure
# is per-endpoint, not per-domain, so this belongs in the circuit breaker rather
# than in the trusted-domain allowlist.
_UNRECOVERABLE_ERROR = re.compile(
    r"name or service not known|temporary failure in name resolution|"
    r"nodename nor servname|no address associated with hostname|"
    r"\bhttp_401\b|\bhttp_403\b|"
    r"method .{0,20}not supported|eth_call unsupported|-32601",
    re.IGNORECASE,
)

# "execution reverted" (and JSON-RPC error code 3, EIP-1474's "Execution
# error") means the node ran the call and the CONTRACT said no. That is a
# deterministic, endpoint-independent outcome — the same call reverts
# identically on every honest endpoint — so it is evidence about the
# transaction, not about the endpoint's health. Counting it as an endpoint
# failure trips every circuit breaker for the chain in lockstep, and once
# every endpoint is open the (fixed) `_select_endpoint` sheds the chain
# entirely: production logs showed exactly this for 7 straight days on
# `tempo` from a single "TIP20 token error: Uninitialized" revert, averaging
# 0.204 vCPU (~30% of the Railway bill) of nothing but circuit-breaker churn.
# Genuine transport failures (429, 5xx, timeouts, connection errors) are
# untouched by this and keep tripping the breaker as before.
_CONTRACT_REVERT_ERROR = re.compile(
    r"execution reverted|(?:'code'|\"code\")\s*:\s*3\b",
    re.IGNORECASE,
)


def _classify_exc(exc: BaseException, limit: int = 80) -> str:
    """Compact an exception for record_failure WITHOUT losing the classification.

    aiohttp wraps resolver errors as "Cannot connect to host <host>:443 ssl:default
    [Name or service not known]" — the phrase `_UNRECOVERABLE_ERROR` keys on sits at
    the END of a >80 char string, so the old `str(e)[:80]` cut it off and dead
    hosts (NXDOMAIN / "No address associated") were retried on the short backoff
    forever instead of being parked. Lead with the matched phrase so it survives.
    """
    full = str(exc)
    match = _UNRECOVERABLE_ERROR.search(full)
    if match:
        return f"{match.group(0).lower()} | {full[: limit - len(match.group(0)) - 3]}"
    return full[:limit]


def _safe_url(url: str) -> str:
    """Log-safe endpoint identity: scheme://host plus a redacted path.

    Endpoint URLs carry credentials in the path (`.../v2/<api-key>`), and the
    previous `url[:60]` truncation cut *past* that boundary — production logs
    leaked ~17 characters of an Alchemy key on every circuit-open line. The host
    is what makes a log line actionable; the key never is.
    """
    try:
        parts = urlsplit(url)
        if not parts.scheme or not parts.netloc:
            return "<malformed-url>"
        # Keep the first path segment (often the chain/version), drop the rest.
        head = parts.path.split("/")[1] if len(parts.path.split("/")) > 1 else ""
        suffix = f"/{head}/***" if head and parts.path.rstrip("/") != f"/{head}" else parts.path
        return f"{parts.scheme}://{parts.netloc}{suffix}"
    except Exception:  # pragma: no cover - never let logging raise
        return "<unparseable-url>"


def _build_ssl_context() -> Optional[ssl.SSLContext]:
    """SSL context backed by certifi's CA bundle.

    aiohttp uses the system trust store, which in minimal containers can be
    missing/stale — that silently fails EVERY https RPC health check (while
    httpx/web3, which bundle certifi, keep working). Pin certifi explicitly.
    """
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except Exception as e:  # pragma: no cover - certifi should be present
        logger.warning(f"RPC health check: certifi SSL context unavailable ({e}); using default")
        return None


# Chain ID map for chainlist.org lookup
CHAINLIST_IDS: Dict[str, int] = {
    "ethereum": 1,
    "bsc": 56,
    "polygon": 137,
    "arbitrum": 42161,
    "optimism": 10,
    "base": 8453,
    "base-sepolia": 84532,
    "avalanche": 43114,
    "fantom": 250,
    "linea": 59144,
    "mantle": 5000,
    "gnosis": 100,
    "scroll": 534352,
    # New Li.Fi-supported chains (2025-2026)
    "flare": 14,
    "unichain": 130,
    "sonic": 146,
    "opbnb": 204,
    "fraxtal": 252,
    "zksync": 324,
    "worldchain": 480,
    "flow": 747,
    "hyperevm": 999,
    "lisk": 1135,
    "sei": 1329,
    "soneium": 1868,
    "swellchain": 1923,
    "abstract": 2741,
    "kaia": 8217,
    "apechain": 33139,
    "mode": 34443,
    "hemi": 43111,
    "bob": 60808,
    "berachain": 80094,
    "taiko": 167000,
    # GOAT Network (Bitcoin L2) — same-chain swaps route via GOATSwap, not aggregators
    "goat": 2345,
    # Rootstock (Bitcoin sidechain) — routes via Li.Fi only; legacy gas, EIP-1191 checksums
    "rootstock": 30,
    # Citrea (Bitcoin ZK rollup) — same-chain swaps route via JuiceSwap, not aggregators
    "citrea": 4114,
}

# Chains needing PoA middleware
POA_CHAINS = {
    "bsc",
    "polygon",
    "arbitrum",
    "optimism",
    "base",
    "base-sepolia",
    "gnosis",
    "scroll",
    "linea",
    "mantle",
    "opbnb",
    "zksync",
    "mode",
    "bob",
}

# Registrable domains we trust to host RPC endpoints. Only endpoints whose host
# matches one of these (exact, or a subdomain) are accepted from the UNTRUSTED
# chainlist.org discovery feed — this prevents a poisoned/MitM'd chainlist
# response from injecting attacker-controlled RPC URLs that could read pending
# transactions, front-run, or forge responses. Configured endpoints from
# settings.py are trusted regardless of this list.
TRUSTED_RPC_DOMAINS = frozenset(
    {
        # Multi-chain public/paid providers
        "publicnode.com",
        "1rpc.io",
        "drpc.org",
        "blockpi.network",
        "alchemy.com",
        "infura.io",
        # NOTE: llamarpc.com is deliberately absent, for the same reason as
        # ankr.com below. Its unauthenticated public endpoints no longer serve:
        # `eth.llamarpc.com` answers HTTP 403 and `polygon.llamarpc.com` does not
        # resolve at all (measured). Because it was trusted, chainlist discovery
        # kept selecting it and a USDT0 quoteSend on ethereum failed with a bare
        # 403 — the provider failed closed correctly, but the route was silently
        # unavailable until the circuit breaker rotated away. Trusting the domain
        # only gates the UNTRUSTED chainlist feed; an authenticated LlamaNodes URL
        # in settings.py still bypasses this list.
        # NOTE: ankr.com is deliberately absent. Ankr retired its unauthenticated
        # public endpoints, so every chainlist-discovered `rpc.ankr.com/<chain>`
        # answers `-32000 Unauthorized` and does nothing but trip the circuit
        # breaker on repeat (observed continuously on polygon + gnosis in prod).
        # Trusting the domain here only gates the UNTRUSTED chainlist feed — an
        # authenticated Ankr URL configured in settings.py still bypasses this
        # list, so re-adding it is not needed to use a paid Ankr key.
        "blastapi.io",
        "nodereal.io",
        "meowrpc.com",
        "tenderly.co",
        # Chain-native / first-party RPC domains
        # plasma.to is Plasma's own RPC (rpc.plasma.to, verified serving chainId
        # 0x2611 = 9745). Without it Plasma had NO endpoints at all, which meant
        # the arbitrum<->plasma USDT0 corridor could never be quoted — and that
        # corridor is the reason USDT0 matters for Plasma in the first place,
        # since Plasma has no native USDT deployment.
        "plasma.to",
        "binance.org",
        "bnbchain.org",
        "arbitrum.io",
        "optimism.io",
        "base.org",
        "avax.network",
        "fantom.network",
        "linea.build",
        "mantle.xyz",
        "gnosischain.com",
        "scroll.io",
        "tempo.xyz",
        "soniclabs.com",
        "frax.com",
        "zksync.io",
        "onflow.org",
        "hyperliquid.xyz",
        "sei-apis.com",
        "soneium.org",
        "abs.xyz",
        "kaia.io",
        "apechain.com",
        "mode.network",
        "hemi.network",
        "gobob.xyz",
        "berachain.com",
        "taiko.xyz",
        "unichain.org",
        "flare.network",
    }
)

# Hosts on otherwise-working trusted domains that never serve us. Chainlist still
# lists them, so each one was probed at boot and again on every 6h refresh, only
# to be dropped each time. The parent domain has to stay trusted because sibling
# hosts are in active rotation (eth/base/bsc/arbitrum on blastapi.io, eth/base/
# optimism on blockpi.network, most chains on drpc.org).
#
# From production logs and DNS counts, 2026-11-28 to 2026-12-25: each failed at
# the boots checked and showed no recovery between them. Hosts that fail only some
# of the time (1rpc.io quota, other drpc.org hosts, meowrpc.com) do not belong
# here; the circuit breaker handles those. This gates chainlist discovery only: a URL set
# in settings/env bypasses it.
DEAD_RPC_HOSTS = frozenset(
    {
        # HTTP 403: the public tier appears withdrawn on these chains
        "ava-mainnet.public.blastapi.io",
        "bob-mainnet.public.blastapi.io",
        "fantom-mainnet.public.blastapi.io",
        "gnosis-mainnet.public.blastapi.io",
        "mantle-mainnet.public.blastapi.io",
        "optimism-mainnet.public.blastapi.io",
        "polygon-mainnet.public.blastapi.io",
        "rootstock-mainnet.public.blastapi.io",
        "scroll-mainnet.public.blastapi.io",
        # HTTP 503
        "bsc.blockpi.network",
        "gnosis.blockpi.network",
        # HTTP 404
        "fantom-rpc.publicnode.com",
        "worldchain-mainnet.gateway.tenderly.co",
        # No address record
        "developer-access-mainnet.base.org",
        # HTTP 400 "chain is not available on free plan"; Lisk Chain is shut down
        "lisk.drpc.org",
    }
)


def _is_method_unsupported(error) -> bool:
    """True only when a JSON-RPC error means the method itself is missing.

    Deliberately narrow. An execution error ("invalid: failed transaction",
    "execution reverted") proves the opposite — the node ran the call. Treating
    those as unsupported evicts healthy endpoints, which is what happened to
    Flow's node the first time this check shipped.
    """
    if not isinstance(error, dict):
        return False
    # -32601 is JSON-RPC's standard "Method not found".
    if error.get("code") == -32601:
        return True
    message = str(error.get("message", "")).lower()
    return any(
        phrase in message
        for phrase in ("not supported", "method not found", "unsupported method", "not available")
    )


def _is_trusted_rpc_url(url: str) -> bool:
    """Return True only for https URLs whose host is a trusted RPC domain.

    Used to gate endpoints discovered from the untrusted chainlist.org feed.
    Rejects non-https schemes, missing/malformed hosts, and any host that is not
    exactly a trusted domain or a subdomain of one (dot-anchored to block
    registrable-suffix bypasses like ``evilpublicnode.com``). Also rejects the
    individual hosts in ``DEAD_RPC_HOSTS``.
    """
    try:
        parsed = urlparse(url)
    except (ValueError, TypeError):
        return False
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    if not host or host in DEAD_RPC_HOSTS:
        return False
    return any(host == d or host.endswith("." + d) for d in TRUSTED_RPC_DOMAINS)


class AllEndpointsUnavailable(ConnectionError):
    """Raised by `_select_endpoint` when every endpoint for a chain is circuit-open.

    Previously this case fell through to `min(endpoints, key=circuit_open_until)`
    and returned a known-dead endpoint anyway — the circuit breaker only
    reordered traffic, it never shed it. For a chain whose endpoints all fail
    the same way (see `AllEndpointsUnavailable`'s sibling fix for deterministic
    contract reverts) that produced an infinite hot retry loop: measured in
    production as 7 days of continuous circuit-breaker churn on `tempo`,
    averaging 0.204 vCPU (~30% of the Railway bill) on python-worker.

    Subclasses `ConnectionError` to match the existing
    `chain_all_circuits_open()` pre-check convention (callers already do
    `raise ConnectionError("all_circuits_open")`, see `bot/services/wallet.py`)
    so it is caught by the same broad `except Exception` / `except
    ConnectionError` handlers callers already use for RPC failures — a chain
    being temporarily unavailable degrades that chain only, it must not crash
    a background loop or the worker.
    """

    def __init__(self, chain_name: str):
        self.chain_name = chain_name
        super().__init__(f"all_circuits_open:{chain_name}")


class RPCTier(Enum):
    PAID = 1  # Infura, Alchemy (user-configured keys)
    PUBLIC = 2  # Free public RPCs from settings.py
    DISCOVERED = 3  # Fetched from chainlist.org at runtime


@dataclass
class RPCEndpoint:
    """Health-tracked RPC endpoint."""

    url: str
    chain: str
    tier: RPCTier
    # Discovered endpoints only: set once the entry probe passed and the endpoint
    # was published. Entry-probe failures are expected noise; failures after
    # admission are real provider outages and must stay visible.
    admitted: bool = False

    total_requests: int = 0
    successful_requests: int = 0
    total_latency_ms: float = 0.0
    consecutive_failures: int = 0
    circuit_open_until: float = 0.0
    last_error: Optional[str] = None

    @property
    def success_rate(self) -> float:
        if self.total_requests == 0:
            return 1.0  # Untested = benefit of the doubt
        return self.successful_requests / self.total_requests

    @property
    def avg_latency_ms(self) -> float:
        if self.successful_requests == 0:
            return 5000.0
        return self.total_latency_ms / self.successful_requests

    @property
    def is_circuit_open(self) -> bool:
        return time.monotonic() < self.circuit_open_until

    @property
    def is_parked(self) -> bool:
        """Circuit open on a long (quota / unrecoverable) cooldown, not a short backoff."""
        return self.circuit_open_until - time.monotonic() > 600

    @property
    def health_score(self) -> float:
        """Score 0..~1.5 combining success rate, latency, and tier."""
        if self.is_circuit_open:
            return 0.0
        latency_factor = max(0.01, 1.0 - (self.avg_latency_ms / 5000.0))
        tier_bonus = {RPCTier.PAID: 1.5, RPCTier.PUBLIC: 1.0, RPCTier.DISCOVERED: 0.8}
        return self.success_rate * latency_factor * tier_bonus.get(self.tier, 1.0)

    def record_success(self, latency_ms: float):
        self.total_requests += 1
        self.successful_requests += 1
        self.total_latency_ms += latency_ms
        self.consecutive_failures = 0
        self.circuit_open_until = 0.0

    # A provider that answers "you have reached the usage limit for your current
    # plan" is not having a bad minute — the account is out of credit, and that
    # does not reset in ten. The generic backoff caps at 600s, so an exhausted
    # plan was being re-probed every 10 minutes forever: production logs showed
    # ~607 consecutive failures on each of eleven 1rpc.io endpoints, which is
    # what a 600s retry looks like after four days. Worse, these answer HTTP 200
    # with the error in the JSON-RPC body, so they look healthy to any check
    # that does not read it.
    QUOTA_COOLDOWN_SECONDS = 6 * 3600

    def record_failure(self, error: str, fatal: bool = False):
        """Record a failed probe/request.

        `fatal=True` opens the circuit on the FIRST occurrence, for failures
        that are a property of the endpoint rather than a transient blip —
        "the method eth_call is not supported" will be just as true on the next
        attempt. Waiting for three of those keeps a known-broken endpoint in
        rotation for minutes, which is how a chainlist-discovered node that
        rejects eth_call ended up serving contract reads on dev.
        """
        if _CONTRACT_REVERT_ERROR.search(error):
            # Application-level error, not endpoint ill health: leave
            # request/success counters, consecutive_failures, and the circuit
            # entirely untouched. The caller still sees the error — it just
            # doesn't get misfiled as an RPC problem.
            return
        self.total_requests += 1
        self.last_error = error
        self.consecutive_failures += 1
        was_open = self.is_circuit_open
        # A chainlist candidate failing its entry probe is dropped and never used:
        # DEBUG (a WARNING here was a dozen dead public nodes per boot). Configured
        # endpoints, and discovered ones already serving traffic, still WARN.
        quiet = self.tier == RPCTier.DISCOVERED and not self.admitted
        warn = logger.debug if quiet else logger.warning
        if _QUOTA_ERROR.search(error):
            # Log only on the transition, or a 6h cooldown still produces a wall
            # of identical lines every time a caller retries mid-cooldown.
            if not was_open:
                warn(
                    "RPC circuit OPEN (quota exhausted) %s (%ss, reason=%s)",
                    _safe_url(self.url),
                    self.QUOTA_COOLDOWN_SECONDS,
                    error[:120],
                )
            self.circuit_open_until = time.monotonic() + self.QUOTA_COOLDOWN_SECONDS
            return
        if _UNRECOVERABLE_ERROR.search(error):
            if not was_open:
                warn(
                    "RPC circuit OPEN (endpoint gone or gated) %s (%ss, reason=%s)",
                    _safe_url(self.url),
                    self.QUOTA_COOLDOWN_SECONDS,
                    error[:120],
                )
            self.circuit_open_until = time.monotonic() + self.QUOTA_COOLDOWN_SECONDS
            return
        if fatal:
            self.circuit_open_until = time.monotonic() + 600
            # Same transition guard as above. Without it a fatal endpoint logged
            # on every single call for the whole cooldown.
            if not was_open:
                warn(
                    "RPC circuit OPEN (fatal) %s (600s, reason=%s)",
                    _safe_url(self.url),
                    error[:120],
                )
            return
        if self.consecutive_failures >= 3:
            backoff = min(600, 30 * (2 ** (self.consecutive_failures - 3)))
            self.circuit_open_until = time.monotonic() + backoff
            if not was_open:
                # Each expired backoff that fails again re-opens the circuit
                # (30s→60s→…→600s), and a chainlist-discovered endpoint is
                # optional by design. Warning on every re-open buried real
                # errors under a dozen dead public RPCs every two minutes, so
                # only a configured endpoint's FIRST open is a warning.
                log = (
                    logger.warning if not quiet and self.consecutive_failures == 3 else logger.debug
                )
                log(
                    "RPC circuit OPEN %s (%ss, %s failures, reason=%s)",
                    _safe_url(self.url),
                    backoff,
                    self.consecutive_failures,
                    error[:120],
                )

    def decay_stats(self):
        """Halve counters so recent performance dominates."""
        if self.total_requests > 20:
            self.total_requests = max(1, self.total_requests // 2)
            self.successful_requests = max(0, self.successful_requests // 2)
            self.total_latency_ms /= 2


# Shared by every Web3 HTTPProvider this manager creates. requests.Session is
# safe for concurrent use; the multicall executor runs up to 32 threads.
_HTTP_SESSION = requests.Session()
_HTTP_SESSION.mount("https://", HTTPAdapter(pool_connections=64, pool_maxsize=64))
_HTTP_SESSION.mount("http://", HTTPAdapter(pool_connections=16, pool_maxsize=16))


class RPCManager:
    """Centralized RPC manager with health tracking and smart selection."""

    def __init__(self):
        self._endpoints: Dict[str, List[RPCEndpoint]] = {}
        self._web3_cache: Dict[str, tuple[Web3, str]] = {}  # chain -> (web3, url)
        self._bg_task: Optional[asyncio.Task] = None
        self._running = False
        self._chainlist_last_fetch: float = 0.0
        self._ssl_ctx: Optional[ssl.SSLContext] = _build_ssl_context()
        # Throttle the "all circuits open" warning to at most once per chain
        # per interval — under a full-outage storm this line was emitting
        # thousands of identical entries per second.
        self._circuit_open_warned: Dict[str, float] = {}

    async def start(self):
        """Initialize endpoints and start background health checker."""
        self._load_configured_endpoints()
        # Fetch chainlist in background — don't block startup. The fetch probes
        # whatever it adds before those endpoints can be selected.
        asyncio.create_task(self._fetch_chainlist_endpoints())
        self._running = True
        # Probe immediately rather than waiting for the first background cycle.
        # Until an endpoint has been probed it has no latency sample, so every
        # endpoint scores near-identically and selection is effectively a coin
        # flip — which on a cold deploy is exactly when a broken endpoint gets
        # picked. Kicked off as a task so startup is not blocked on the sweep.
        asyncio.create_task(self._health_check_all())
        self._bg_task = asyncio.create_task(self._background_loop())
        total = sum(len(v) for v in self._endpoints.values())
        logger.info(f"RPCManager started: {total} endpoints across {len(self._endpoints)} chains")

    async def stop(self):
        self._running = False
        if self._bg_task:
            self._bg_task.cancel()
            try:
                await self._bg_task
            except asyncio.CancelledError:
                pass

    # === LOADING ===

    def _load_configured_endpoints(self):
        """Load endpoints from settings.py — Infura, Alchemy, and public defaults."""
        all_chains = list(CHAINLIST_IDS.keys())
        # Also add chains absent from CHAINLIST_IDS, which would otherwise get no
        # endpoints at all — not even their configured default — and raise
        # "No RPC endpoints for <chain>" on first use. plasma was in exactly that
        # state, which made the arbitrum<->plasma USDT0 corridor unquotable, and
        # robinhood was too: every Robinhood Chain read (position cards, the
        # membership tier that sets a user's swap fee) fails open to "no data",
        # so the features would have been silently, permanently dead in prod
        # rather than erroring visibly. Anything added to bot/config/chains.py
        # that is not in CHAINLIST_IDS must be listed here.
        for extra in ("tempo", "solana", "tron", "plasma", "robinhood"):
            if extra not in all_chains:
                all_chains.append(extra)

        for chain_name in all_chains:
            endpoints: List[RPCEndpoint] = []

            # Tier 1: Infura
            if settings.infura_api_key:
                infura_net = settings.INFURA_NETWORKS.get(chain_name)
                if infura_net:
                    endpoints.append(
                        RPCEndpoint(
                            url=f"https://{infura_net}.infura.io/v3/{settings.infura_api_key}",
                            chain=chain_name,
                            tier=RPCTier.PAID,
                        )
                    )

            # Tier 1: Alchemy
            alchemy_url = settings.get_alchemy_rpc_url(chain_name)
            if alchemy_url:
                endpoints.append(
                    RPCEndpoint(
                        url=alchemy_url,
                        chain=chain_name,
                        tier=RPCTier.PAID,
                    )
                )

            # Tier 1: Helius, Solana only. The key was already configured for the
            # webapp's /webapp/solana proxy but never reached this pool, so
            # every server-side Solana read — balances, the poller, sniping —
            # ran on api.mainnet-beta.solana.com plus PublicNode. PublicNode now
            # answers 403 (gated), which left mainnet-beta alone: its strict
            # per-IP limits turned every balance refresh into a 429, and no
            # Solana balance was being cached at all. The key sits in the query
            # string; _safe_url drops the query, so it cannot reach the logs.
            if chain_name == "solana" and settings.helius_api_key:
                endpoints.append(
                    RPCEndpoint(
                        url=f"https://mainnet.helius-rpc.com/?api-key={settings.helius_api_key}",
                        chain=chain_name,
                        tier=RPCTier.PAID,
                    )
                )

            # Tier 2: Public RPCs from settings
            attr_name = f"{chain_name.lower().replace('-', '_')}_rpc_url"
            rpc_str = getattr(settings, attr_name, "") or ""
            for url in rpc_str.split(","):
                url = url.strip()
                if url:
                    endpoints.append(
                        RPCEndpoint(
                            url=url,
                            chain=chain_name,
                            tier=RPCTier.PUBLIC,
                        )
                    )

            self._endpoints[chain_name] = endpoints

    async def _fetch_chainlist_endpoints(self):
        """Fetch additional RPCs from chainlist.org (graceful failure)."""
        # Declared outside the try so the probe below still runs if the fetch
        # raises partway through having already appended some endpoints.
        newly_added: List[RPCEndpoint] = []
        try:
            # Deliberately not bot.utils.http_client.get_session(): this needs
            # its own TCPConnector bound to self._ssl_ctx (a custom SSL
            # context), which the shared session's connector doesn't carry.
            connector = aiohttp.TCPConnector(ssl=self._ssl_ctx) if self._ssl_ctx else None
            async with aiohttp.ClientSession(
                connector=connector, timeout=aiohttp.ClientTimeout(total=15)
            ) as session:
                async with session.get(
                    "https://chainlist.org/rpcs.json",
                    timeout=aiohttp.ClientTimeout(total=15),
                ) as resp:
                    if resp.status != 200:
                        logger.warning(f"Chainlist fetch failed: HTTP {resp.status}")
                        return
                    data = await resp.json()

            # data is a list of chain objects with chainId and rpc arrays
            chain_id_to_name = {v: k for k, v in CHAINLIST_IDS.items()}
            added = 0

            for chain_data in data:
                chain_id = chain_data.get("chainId")
                chain_name = chain_id_to_name.get(chain_id)
                if not chain_name:
                    continue

                existing_urls = {ep.url for ep in self._endpoints.get(chain_name, [])}
                rpcs = chain_data.get("rpc", [])

                for rpc_entry in rpcs:
                    if isinstance(rpc_entry, dict):
                        rpc_url = rpc_entry.get("url", "")
                        tracking = rpc_entry.get("tracking", "")
                    elif isinstance(rpc_entry, str):
                        rpc_url = rpc_entry
                        tracking = ""
                    else:
                        continue

                    # Filter: skip wss, auth-required, tracking, duplicates
                    if not rpc_url or rpc_url.startswith("wss://"):
                        continue
                    if "${" in rpc_url or "{" in rpc_url:
                        continue
                    if tracking == "yes":
                        continue
                    if rpc_url in existing_urls:
                        continue
                    # SECURITY: chainlist.org is untrusted (no signature / cert
                    # pinning). Only accept https endpoints on trusted domains to
                    # prevent injection of attacker-controlled RPC URLs.
                    if not _is_trusted_rpc_url(rpc_url):
                        logger.debug(f"Chainlist: rejected untrusted RPC {rpc_url[:80]}")
                        continue

                    discovered = RPCEndpoint(
                        url=rpc_url,
                        chain=chain_name,
                        tier=RPCTier.DISCOVERED,
                    )
                    # NOT published to self._endpoints yet: the health loop walks
                    # that table and could record a success for an endpoint on the
                    # wrong chain before its entry probe rejects it.
                    newly_added.append(discovered)
                    existing_urls.add(rpc_url)
                    added += 1

            self._chainlist_last_fetch = time.monotonic()
            total = sum(len(v) for v in self._endpoints.values())
            logger.info(f"Chainlist: {added} candidate endpoints to probe ({total} live)")

        except Exception as e:
            logger.warning(f"Chainlist fetch failed (using defaults): {e}")

        # Probe what was just added, before it can be selected. These arrive
        # after startup's sweep, so without this they sit unprobed — and an
        # unprobed endpoint is indistinguishable from a good one at selection
        # time. This is the path that put an eth_call-rejecting node into
        # rotation on dev.
        if newly_added:
            sem = asyncio.Semaphore(20)
            results = await asyncio.gather(
                *(self._probe_discovered(sem, ep) for ep in newly_added),
                return_exceptions=True,
            )
            # Admission is decided by each probe's own return value, never by
            # mutable health stats. Discovered endpoints are optional by design:
            # one that fails (wrong chain id, dead host, 4xx/5xx, no eth_call) is
            # simply never published. The next chainlist refresh may re-probe it.
            passed = [ep for ep, ok in zip(newly_added, results) if ok is True]
            for ep in passed:
                ep.admitted = True
                self._endpoints.setdefault(ep.chain, []).append(ep)
            if len(passed) < len(newly_added):
                logger.info(
                    "Chainlist: dropped %d/%d discovered endpoints that failed the entry probe",
                    len(newly_added) - len(passed),
                    len(newly_added),
                )

    # === SELECTION ===

    def _select_endpoint(self, chain_name: str) -> RPCEndpoint:
        """Weighted random selection by health score."""
        endpoints = self._endpoints.get(chain_name, [])
        if not endpoints:
            # Lazy-load if start() hasn't been called yet (import-time access)
            if not self._endpoints:
                self._load_configured_endpoints()
                endpoints = self._endpoints.get(chain_name, [])
            if not endpoints:
                raise ValueError(f"No RPC endpoints for {chain_name}")

        available = [ep for ep in endpoints if not ep.is_circuit_open]

        if not available:
            # All circuits open: shed the request instead of firing it at a
            # known-dead endpoint. Log-throttled the same way the old warning
            # was, so a sustained outage doesn't flood the logs.
            now = time.monotonic()
            if now - self._circuit_open_warned.get(chain_name, 0.0) >= 30.0:
                logger.warning(f"All RPCs circuit-open for {chain_name}, refusing to select one")
                self._circuit_open_warned[chain_name] = now
            raise AllEndpointsUnavailable(chain_name)

        scores = [ep.health_score for ep in available]
        total = sum(scores)
        if total == 0:
            return random.choice(available)

        r = random.random() * total
        cumulative = 0.0
        for ep, score in zip(available, scores):
            cumulative += score
            if r <= cumulative:
                return ep
        return available[-1]

    def chain_all_circuits_open(self, chain_name: str) -> bool:
        """True if the chain has endpoints and every one is circuit-open.

        Lets hot callers skip a fully-down chain instead of firing doomed
        requests at it — each doomed request opens a socket, and under a
        sustained outage that fd churn is what previously crashed the worker.
        Returns False for an unknown chain so callers fall back to normal
        selection (which raises a clear error) rather than silently skipping.
        """
        endpoints = self._endpoints.get(chain_name.lower())
        if not endpoints:
            return False
        return all(ep.is_circuit_open for ep in endpoints)

    # === PUBLIC API ===

    def get_web3(self, chain_name: str) -> Web3:
        """Get a Web3 instance for the given chain (cached, auto-failover)."""
        return self.get_web3_with_url(chain_name)[0]

    def get_web3_with_url(self, chain_name: str) -> Tuple[Web3, str]:
        """Like get_web3 but also returns the endpoint URL serving the client,
        so callers can `report_failure` against the right endpoint and retry.

        The pair is taken from one local, never re-read from the shared cache:
        another thread can swap the cache entry in between, which would hand a
        caller a URL that is not the one its client talks to.
        """
        chain_name = chain_name.lower()

        cached = self._web3_cache.get(chain_name)
        if cached:
            web3, cached_url = cached
            ep = self._find_endpoint(chain_name, cached_url)
            if ep and not ep.is_circuit_open:
                return web3, cached_url
            self._web3_cache.pop(chain_name, None)

        ep = self._select_endpoint(chain_name)
        web3 = self._create_web3(chain_name, ep.url)
        self._web3_cache[chain_name] = (web3, ep.url)
        return web3, ep.url

    def get_rpc_url(self, chain_name: str) -> str:
        """Get the best RPC URL (for raw aiohttp callers)."""
        return self._select_endpoint(chain_name.lower()).url

    def get_all_urls(self, chain_name: str) -> List[str]:
        """Get all URLs sorted by health score (best first)."""
        chain_name = chain_name.lower()
        endpoints = self._endpoints.get(chain_name, [])
        return [ep.url for ep in sorted(endpoints, key=lambda e: e.health_score, reverse=True)]

    def get_healthy_urls(self, chain_name: str) -> List[str]:
        """URLs whose circuit is closed, best health first (for failover retries)."""
        chain_name = chain_name.lower()
        endpoints = [ep for ep in self._endpoints.get(chain_name, []) if not ep.is_circuit_open]
        return [ep.url for ep in sorted(endpoints, key=lambda e: e.health_score, reverse=True)]

    def report_success(self, chain_name: str, url: str, latency_ms: float):
        """Report a successful RPC call."""
        ep = self._find_endpoint(chain_name.lower(), url)
        if ep:
            ep.record_success(latency_ms)

    def report_failure(self, chain_name: str, url: str, error: str):
        """Report a failed RPC call."""
        chain_name = chain_name.lower()
        ep = self._find_endpoint(chain_name, url)
        if ep:
            ep.record_failure(error)
            # Drop the cached client so the next call re-selects an endpoint
            # (immediate failover). This is cheap now that every provider
            # shares _HTTP_SESSION: before, each rebuilt web3 v7 HTTPProvider
            # owned an HTTPSessionManager caching a requests.Session PER THREAD
            # (pool + SSL context each, native memory tracemalloc never sees),
            # ~32 sessions per rebuild under the multicall executor.
            self._drop_web3(chain_name, url)

    def current_url(self, chain_name: str) -> Optional[str]:
        """URL backing the cached get_web3() client for a chain, if one is cached."""
        cached = self._web3_cache.get(chain_name.lower())
        return cached[1] if cached else None

    def web3_for_url(self, chain_name: str, url: str) -> Web3:
        """An uncached client pinned to one endpoint, on the shared session.

        For callers that need to fail over across endpoints for a method the
        health checker never probes. eth_getLogs is the case in point: an
        endpoint can answer eth_blockNumber and eth_call perfectly — so it stays
        healthy and keeps being selected — while rejecting every log query.
        Reporting that through report_failure would also pull the endpoint out
        of rotation for swaps it serves fine.
        """
        return self._create_web3(chain_name.lower(), url)

    def invalidate(self, chain_name: str):
        """Force re-selection of endpoint for a chain."""
        self._drop_web3(chain_name.lower())

    def _drop_web3(self, chain_name: str, url: Optional[str] = None) -> None:
        cached = self._web3_cache.get(chain_name)
        if not cached or (url is not None and cached[1] != url):
            return
        self._web3_cache.pop(chain_name, None)
        # Best-effort release of the provider's private session manager so its
        # thread pool doesn't outlive the dropped client.
        try:
            cached[0].provider._request_session_manager.session_pool.shutdown(wait=False)
        except Exception:
            pass

    def get_health_report(self) -> Dict:
        """Health report for admin status."""
        report = {}
        for chain_name, endpoints in sorted(self._endpoints.items()):
            eps = []
            for ep in sorted(endpoints, key=lambda e: e.health_score, reverse=True):
                eps.append(
                    {
                        # _safe_url, not truncation: keys can sit in the path
                        # (Alchemy) or query string (dRPC ?dkey=).
                        "url": _safe_url(ep.url),
                        "tier": ep.tier.name,
                        "score": round(ep.health_score, 3),
                        "success_rate": round(ep.success_rate, 2),
                        "latency_ms": round(ep.avg_latency_ms, 0),
                        "reqs": ep.total_requests,
                        "circuit": "OPEN" if ep.is_circuit_open else "ok",
                    }
                )
            report[chain_name] = eps
        return report

    # === INTERNAL ===

    def _find_endpoint(self, chain_name: str, url: str) -> Optional[RPCEndpoint]:
        for ep in self._endpoints.get(chain_name, []):
            if ep.url == url:
                return ep
        return None

    def _create_web3(self, chain_name: str, rpc_url: str) -> Web3:
        web3 = Web3(
            Web3.HTTPProvider(
                rpc_url,
                request_kwargs={"timeout": 3, "headers": {"Content-Type": "application/json"}},
                # One process-wide session. With an explicit session the
                # provider's manager never builds its own per-thread sessions,
                # pools or SSL contexts (see report_failure).
                session=_HTTP_SESSION,
            )
        )
        if chain_name in POA_CHAINS:
            web3.middleware_onion.inject(poa_middleware, layer=0)
        return web3

    # === BACKGROUND HEALTH CHECKER ===

    async def _background_loop(self):
        await asyncio.sleep(30)  # Let app stabilize
        while self._running:
            try:
                await self._health_check_all()
                self._decay_all_stats()
                # Re-fetch chainlist every 6 hours
                if time.monotonic() - self._chainlist_last_fetch > 21600:
                    await self._fetch_chainlist_endpoints()
            except asyncio.CancelledError:
                return
            except Exception as e:
                logger.error(f"RPCManager background error: {e}")
            await asyncio.sleep(120)

    async def _health_check_all(self):
        """Ping all EVM endpoints with eth_blockNumber."""
        sem = asyncio.Semaphore(20)
        tasks = []

        for chain_name, endpoints in self._endpoints.items():
            # Skip non-EVM chains for health checks
            if chain_name in ("solana", "tron"):
                continue
            for ep in endpoints:
                # Parked endpoints sit out their full cooldown. Probing them
                # anyway let one lucky 200 from a load-balanced provider
                # (drpc.org answers eth_blockNumber on unsupported chains only
                # some of the time) call record_success() and clear a 6h park,
                # so the endpoint flapped back into rotation and re-logged
                # "circuit OPEN (endpoint gone or gated)" every few minutes.
                if ep.is_parked:
                    continue
                tasks.append(self._health_check_one(sem, ep))

        await asyncio.gather(*tasks, return_exceptions=True)

    async def _probe_discovered(self, sem: asyncio.Semaphore, ep: RPCEndpoint) -> bool:
        """Entry probe for a chainlist endpoint: chain id must match, then the
        normal liveness + eth_call probe must succeed. Returns admission.

        Runs before `ep` is published, so nothing else touches its stats."""
        expected = CHAINLIST_IDS.get(ep.chain)
        if expected is not None:
            try:
                async with sem:
                    connector = aiohttp.TCPConnector(ssl=self._ssl_ctx) if self._ssl_ctx else None
                    async with aiohttp.ClientSession(
                        connector=connector, timeout=aiohttp.ClientTimeout(total=10)
                    ) as session:
                        async with session.post(
                            ep.url,
                            json={"jsonrpc": "2.0", "method": "eth_chainId", "params": [], "id": 1},
                        ) as resp:
                            if resp.status != 200:
                                ep.record_failure(f"http_{resp.status}")
                                return False
                            data = await resp.json()
                result = data.get("result") if isinstance(data, dict) else None
                if not isinstance(result, str) or int(result, 16) != expected:
                    ep.record_failure(f"chain id mismatch: {str(result)[:20]}")
                    return False
            except Exception as e:
                ep.record_failure(_classify_exc(e))
                return False
        await self._health_check_one(sem, ep)
        return ep.successful_requests > 0 and not ep.is_circuit_open

    async def _health_check_one(self, sem: asyncio.Semaphore, ep: RPCEndpoint):
        async with sem:
            payload = {"jsonrpc": "2.0", "method": "eth_blockNumber", "params": [], "id": 1}
            start = time.monotonic()
            try:
                # Deliberately not bot.utils.http_client.get_session(): each
                # health check probes an arbitrary (possibly self-signed /
                # untrusted-CA) RPC endpoint and needs its own TCPConnector
                # bound to self._ssl_ctx, which the shared session doesn't carry.
                connector = aiohttp.TCPConnector(ssl=self._ssl_ctx) if self._ssl_ctx else None
                async with aiohttp.ClientSession(
                    connector=connector, timeout=aiohttp.ClientTimeout(total=10)
                ) as session:
                    async with session.post(
                        ep.url,
                        json=payload,
                        timeout=aiohttp.ClientTimeout(total=10),
                    ) as resp:
                        latency = (time.monotonic() - start) * 1000
                        if resp.status == 429:
                            ep.record_failure("rate_limited_429")
                            return
                        if resp.status != 200:
                            # Some gateways (drpc.org) answer an unsupported
                            # chain/method with HTTP 400 and the JSON-RPC error
                            # in the body rather than HTTP 200 — e.g.
                            # apechain/soneium/abstract/klaytn on drpc.org all
                            # 400 eth_blockNumber with -32601 "method ... does
                            # not exist". Reading the body here lets that reach
                            # the same permanent-unsupported classification as
                            # a 200 response would, instead of being logged as
                            # a generic transient http_400 and retried in
                            # seconds forever.
                            try:
                                body = await resp.json()
                            except (aiohttp.ContentTypeError, ValueError):
                                body = None
                            error = body.get("error") if isinstance(body, dict) else None
                            if error and _is_method_unsupported(error):
                                # The literal phrase "method not supported" must
                                # come before any truncation so it survives into
                                # _UNRECOVERABLE_ERROR's regex match — the raw
                                # error dict (e.g. drpc's "does not exist/is not
                                # available") doesn't itself contain a phrase the
                                # regex recognizes, and str(error)[:60] can cut
                                # off the -32601 code before it appears.
                                ep.record_failure(
                                    f"method not supported (http_{resp.status}): "
                                    f"{str(error)[:60]}",
                                    fatal=True,
                                )
                            else:
                                ep.record_failure(f"http_{resp.status}")
                            return
                        data = await resp.json()
                        if "error" in data:
                            ep.record_failure(f"rpc_error: {str(data['error'])[:80]}")
                            return

                    # eth_blockNumber alone is not enough to call an endpoint
                    # healthy. Some free providers serve it but reject
                    # eth_call ("The method eth_call is not supported"), which
                    # passes this check and then breaks every contract READ we
                    # do — quotes, allowances, balances. Observed on dev, where
                    # a USDT0 quoteSend failed against an endpoint this probe
                    # had marked healthy.
                    #
                    # to=0x0 with empty data is chain-agnostic and trivial for
                    # the node: any compliant EVM endpoint answers "0x".
                    if not await self._supports_eth_call(session, ep):
                        return

                    ep.record_success(latency)
            except asyncio.TimeoutError:
                ep.record_failure("timeout")
            except Exception as e:
                ep.record_failure(_classify_exc(e))

    async def _supports_eth_call(self, session, ep: RPCEndpoint) -> bool:
        """Probe whether the endpoint implements eth_call at all.

        The distinction that matters is capability, not outcome. If the node
        *executes* the probe and complains about it, eth_call works and the
        endpoint is fine — some chains reject the synthetic to=0x0 payload
        (Flow answers "invalid: failed transaction"), and quarantining those
        would evict perfectly healthy nodes. Only a genuine method-not-found
        means contract reads are impossible here.
        """
        payload = {
            "jsonrpc": "2.0",
            "method": "eth_call",
            "params": [{"to": "0x" + "00" * 20, "data": "0x"}, "latest"],
            "id": 2,
        }
        try:
            async with session.post(
                ep.url, json=payload, timeout=aiohttp.ClientTimeout(total=10)
            ) as resp:
                if resp.status != 200:
                    ep.record_failure(f"eth_call http_{resp.status}")
                    return False
                data = await resp.json()
                error = data.get("error")
                if error and _is_method_unsupported(error):
                    # Not transient: a node either implements the method or it
                    # does not. Quarantine now rather than after three sweeps
                    # (six minutes) of serving broken contract reads.
                    ep.record_failure(f"eth_call unsupported: {str(error)[:60]}", fatal=True)
                    return False
                # Any other error means the call was executed and rejected —
                # the capability is present, which is all this probe asks.
                return True
        except asyncio.TimeoutError:
            ep.record_failure("eth_call timeout")
            return False
        except Exception as e:
            ep.record_failure(f"eth_call {_classify_exc(e, 60)}")
            return False

    def _decay_all_stats(self):
        for endpoints in self._endpoints.values():
            for ep in endpoints:
                ep.decay_stats()


# Singleton
rpc_manager = RPCManager()
