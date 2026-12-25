"""x402 Protocol Service for token-gated subscriptions and payments."""

import logging
import secrets
import time
from datetime import datetime, timezone, timedelta
from typing import Optional, Dict, Any, List
from dataclasses import dataclass
from decimal import Decimal

from web3 import Web3
from sqlalchemy.exc import IntegrityError

from bot.config.settings import settings
from bot.models.subscription import (
    Subscription,
    SubscriptionTier,
    X402Payment,
    PaymentStatus,
    APICredit,
    ConsumedPayment,
)
from bot.services.fee_service import TIER_FEE_RATES
from bot.utils.tx_hash import canonical_tx_hash, looks_like_evm_tx_hash, tx_hash_variants
from bot.services.wallet import WalletService
from bot.services.x402_protocol import (
    ExpectedPayment,
    normalize_network,
    payload_payer,
    to_atomic_amount,
    to_caip2,
    x402_resource_server,
)
from database.db import get_session

logger = logging.getLogger(__name__)

import os as _os  # noqa: E402


def _load_beta_passwords() -> dict:
    raw = _os.getenv("BETA_PASSWORDS", "")
    result = {}
    for pair in raw.split(","):
        pair = pair.strip()
        if ":" in pair:
            code, tier_name = pair.split(":", 1)
            try:
                result[code.strip().lower()] = SubscriptionTier[tier_name.strip().upper()]
            except KeyError:
                pass
    return result


BETA_PASSWORDS = _load_beta_passwords()


# Subscription tier limits.
#
# ``fee_rate`` is DERIVED from the canonical fee table in fee_service
# (TIER_FEE_RATES) — the single source of truth for what's actually charged
# on-chain. Do NOT hardcode the fee here: it would let this copy drift from the
# fee the swap engine collects. Update fee_service.TIER_FEE_RATES instead.
# EIP-712 domains for the x402 `exact` (EIP-3009) scheme, keyed by chain.
#
# MIRRORS api-ts/src/config/x402Networks.ts. That file is the authority; this is
# the Python-side copy so the bot can build a signable authorization without
# calling into the TS stack. tests/test_membership.py asserts the two agree,
# because a wrong domain does not fail loudly — it produces a signature that
# recovers to the wrong address and silently fails settlement.
#
# USDG's `version()` REVERTS, so its version was recovered by brute-forcing the
# domain against the on-chain DOMAIN_SEPARATOR
# (0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036).
# Do not "fix" this by calling version().
X402_EIP712_DOMAINS = {
    "base": {"name": "USD Coin", "version": "2", "chain_id": 8453, "symbol": "USDC"},
    "robinhood": {
        "name": "Global Dollar",
        "version": "1",
        "chain_id": 4663,
        "symbol": "USDG",
    },
}

TIER_LIMITS = {
    SubscriptionTier.FREE: {
        "daily_swaps": None,  # Unlimited — revenue comes from swap fee
        "daily_api_calls": 100,
        "max_swap_usd": None,  # No cap — fee applies to all volume
        "fee_rate": TIER_FEE_RATES[SubscriptionTier.FREE],  # 1%
        "features": ["basic_swap", "balance", "history"],
        "price_usd": 0,
    },
    SubscriptionTier.PRO: {
        "daily_swaps": None,  # Unlimited
        "daily_api_calls": 1000,
        "max_swap_usd": None,  # No per-swap USD cap
        "fee_rate": TIER_FEE_RATES[SubscriptionTier.PRO],  # 0.5%
        "features": [
            "basic_swap",
            "balance",
            "history",
            "alerts",
            "limit_orders",
            "dca",
            "portfolio",
            "copy_trading",
        ],
        "price_usd": 9.99,
    },
    SubscriptionTier.PREMIUM: {
        "daily_swaps": None,  # Unlimited
        "daily_api_calls": 10000,
        "max_swap_usd": None,  # No per-swap USD cap
        "fee_rate": TIER_FEE_RATES[SubscriptionTier.PREMIUM],  # 0.3%
        "features": [
            "basic_swap",
            "balance",
            "history",
            "alerts",
            "limit_orders",
            "dca",
            "portfolio",
            "tax_export",
            "priority_execution",
            "custom_slippage",
            "copy_trading",
        ],
        "price_usd": 29.99,
    },
    SubscriptionTier.ENTERPRISE: {
        "daily_swaps": -1,  # Unlimited (legacy sentinel)
        "daily_api_calls": -1,
        "max_swap_usd": -1,
        "fee_rate": TIER_FEE_RATES[SubscriptionTier.ENTERPRISE],  # 0.1%
        "features": ["all"],
        "price_usd": 99.99,
    },
}


_SETTLE_INTENT_PREFIX = "x402-settle-intent"


@dataclass
class X402PaymentRequest:
    """x402 payment request structure."""

    payment_id: str
    amount: float
    token_symbol: str
    token_address: str
    chain: str
    recipient: str
    memo: str
    expires_at: int  # Unix timestamp

    @property
    def network(self) -> Optional[str]:
        """CAIP-2 id for ``chain`` (``eip155:8453``) — the x402 v2 wire format."""
        return to_caip2(self.chain)

    def to_payment_required(self, decimals: int, resource: str = "") -> Dict[str, Any]:
        """x402 v2 ``PaymentRequired`` body (camelCase wire shape) for this request.

        Native-coin requests have no EIP-3009 rail, so they get no ``accepts``
        entry; clients pay those by plain transfer + tx hash.
        """
        accepts: List[Dict[str, Any]] = []
        is_native = self.token_address.lower() == "0x" + "0" * 40
        if self.network and not is_native:
            extra: Dict[str, Any] = {"paymentId": self.payment_id}
            domain = X402_EIP712_DOMAINS.get(self.chain)
            if domain and domain["symbol"] == self.token_symbol:
                extra.update({"name": domain["name"], "version": domain["version"]})
            else:
                # No verified EIP-712 domain: an EIP-3009 challenge would be
                # unsignable. Advertise nothing; clients pay by transfer + tx hash.
                return {
                    "x402Version": 2,
                    "resource": {
                        "url": resource or f"suwappu://x402/{self.payment_id}",
                        "description": self.memo,
                    },
                    "accepts": [],
                }
            accepts.append(
                {
                    "scheme": "exact",
                    "network": self.network,
                    "asset": self.token_address,
                    "amount": to_atomic_amount(self.amount, decimals),
                    "payTo": self.recipient,
                    "maxTimeoutSeconds": max(0, self.expires_at - int(time.time())),
                    "extra": extra,
                }
            )
        return {
            "x402Version": 2,
            "resource": {
                "url": resource or f"suwappu://x402/{self.payment_id}",
                "description": self.memo,
            },
            "accepts": accepts,
        }


@dataclass
class X402Receipt:
    """x402 payment receipt."""

    payment_id: str
    tx_hash: str
    amount: float
    token_symbol: str
    chain: str
    payer: str
    recipient: str
    timestamp: int
    signature: str


# On-chain decimals for every x402 payment token, verified via decimals() on
# 2026-09-26. Checked before get_decimals_by_address because several of these
# addresses are not in bot/config/tokens.py, where the 18dp fallback read every
# real 6dp payment as 1e-12 of its value (avalanche/linea/mantle/gnosis/scroll).
_X402_TOKEN_DECIMALS: dict[tuple[str, str], int] = {
    ("ethereum", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"): 6,
    ("base", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"): 6,
    ("arbitrum", "0xaf88d065e77c8cc2239327c5edb3a432268e5831"): 6,
    ("optimism", "0x0b2c639c533813f4aa9d7837caf62653d097ff85"): 6,
    ("polygon", "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359"): 6,
    ("bsc", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"): 18,
    ("avalanche", "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e"): 6,
    ("linea", "0x176211869ca2b568f2a7d4ee941e073a821ee1ff"): 6,
    ("mantle", "0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9"): 6,
    ("gnosis", "0xddafbb505ad214d7b80b1f830fccc89b60fb7a83"): 6,
    ("scroll", "0x06efdbff2a14a7c8e15944d1f4a48f9f95f663a4"): 6,
    ("tempo", "0x20c0000000000000000000000000000000000000"): 6,
    ("robinhood", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"): 6,
}


class X402Service:
    """Service for handling x402 payments and token-gated subscriptions."""

    def __init__(self):
        self.wallet_service = WalletService()

        # Payment recipient (your fee collector)
        self.payment_recipient = getattr(settings, "fee_collector_address", None)

        # Supported payment tokens (USDC + native token per chain)
        self.payment_tokens = {
            "ethereum": {
                "USDC": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "base": {
                "USDC": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "arbitrum": {
                "USDC": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "optimism": {
                "USDC": "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "polygon": {
                "USDC": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
                "MATIC": "0x0000000000000000000000000000000000000000",
            },
            "bsc": {
                "USDC": "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
                "BNB": "0x0000000000000000000000000000000000000000",
            },
            "avalanche": {
                "USDC": "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
                "AVAX": "0x0000000000000000000000000000000000000000",
            },
            "fantom": {
                # No USDC: 0x04068DA6... is Multichain-bridged USDC, depegged since
                # the 2023 Multichain exploit — accepting it would credit $1/unit.
                "FTM": "0x0000000000000000000000000000000000000000",
            },
            "linea": {
                "USDC": "0x176211869cA2b568f2A7D4EE941E073a821EE1ff",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "mantle": {
                "USDC": "0x09Bc4E0D864854c6aFB6eB9A9cdF58aC190D0dF9",
                "MNT": "0x0000000000000000000000000000000000000000",
            },
            "gnosis": {
                "USDC": "0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83",
                "xDAI": "0x0000000000000000000000000000000000000000",
            },
            "scroll": {
                "USDC": "0x06eFdBFf2a14a7c8E15944D1F4A48F9F95F663A4",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
            "tempo": {
                # Tempo TIP-20 stablecoin (6 decimals on-chain). Only pathUSD
                # exists on mainnet (4217) — AlphaUSD/BetaUSD/ThetaUSD are
                # testnet-only. Decimals are resolved per-address at verify time
                # via get_decimals_by_address.
                "pathUSD": "0x20c0000000000000000000000000000000000000",
            },
            "robinhood": {
                # Robinhood Chain (4663) has NO USDC. Paxos USDG ("Global Dollar")
                # is the anchor stablecoin, 6 decimals — same base-unit scale as
                # USDC, so credit math needs no special-casing. Decimals are still
                # resolved per-address at verify time via get_decimals_by_address
                # (USDG is registered in bot/config/tokens.py under chain
                # "robinhood"). USDG supports EIP-3009, so the x402 `exact` scheme
                # works; its EIP-712 domain is name="Global Dollar", version="1"
                # (derived by matching the on-chain DOMAIN_SEPARATOR — version()
                # reverts on this contract, so do NOT try to read it).
                "USDG": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
                "ETH": "0x0000000000000000000000000000000000000000",
            },
        }

    # =========================================================================
    # Subscription Management
    # =========================================================================

    async def get_subscription(self, user_id: int) -> Subscription:
        """Get or create user subscription."""
        with get_session() as session:
            sub = session.query(Subscription).filter(Subscription.user_id == user_id).first()

            if not sub:
                sub = Subscription(user_id=user_id, tier=SubscriptionTier.FREE)
                session.add(sub)
                session.flush()

            # Reset daily counters if needed
            if sub.last_reset_date.date() < datetime.now(timezone.utc).date():
                sub.api_calls_today = 0
                sub.last_reset_date = datetime.now(timezone.utc)

            return sub

    async def get_tier(self, user_id: int) -> SubscriptionTier:
        """User's current tier: max(database subscription, on-chain membership).

        The SuwappuMembership NFT on Robinhood Chain is an additional way to hold
        a paid tier (docs/plans/robinhood-membership-integration.md). The max()
        rule keeps the two systems composable: Stripe/x402 subscriptions work
        exactly as before, and the chain can only ever RAISE the tier. The
        on-chain lookup is TTL-cached and fail-open — any failure returns None
        and the DB tier stands, so an RPC outage can never strip a paying
        subscriber mid-swap.
        """
        sub = await self.get_subscription(user_id)

        # Subscription.expires_at is a timestamp-without-time-zone column, so
        # PostgreSQL returns it as a naive datetime even though we persist UTC.
        # Normalize before comparing against an aware UTC clock; otherwise a
        # real paid subscription with an expiry raises TypeError here.
        expires_at = sub.expires_at
        if expires_at is not None and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        db_tier = sub.tier
        if expires_at is not None and expires_at < datetime.now(timezone.utc):
            db_tier = SubscriptionTier.FREE

        try:
            from bot.services.membership_service import membership_service

            onchain = await membership_service.get_onchain_tier(user_id)
            return membership_service.best_tier(db_tier, onchain)
        except Exception as e:  # pragma: no cover - defensive
            logger.warning(f"Membership tier lookup failed for user {user_id}: {e}")
            return db_tier

    async def upgrade_subscription(
        self,
        user_id: int,
        tier: SubscriptionTier,
        duration_days: int = 30,
        payment_id: Optional[str] = None,
    ) -> Subscription:
        """Upgrade user subscription."""
        with get_session() as session:
            sub = session.query(Subscription).filter(Subscription.user_id == user_id).first()

            if not sub:
                sub = Subscription(user_id=user_id)
                session.add(sub)

            sub.tier = tier
            sub.started_at = datetime.now(timezone.utc)
            sub.expires_at = datetime.now(timezone.utc) + timedelta(days=duration_days)

            logger.info(f"User {user_id} upgraded to {tier.value} for {duration_days} days")
            return sub

    async def activate_beta(
        self, user_id: int, password: str
    ) -> tuple[bool, str, Optional[SubscriptionTier]]:
        """
        Activate beta access with a password.

        Returns:
            (success, message, tier_granted)
        """
        password_lower = password.strip().lower()

        if password_lower not in BETA_PASSWORDS:
            return False, "Invalid beta code. Try again!", None

        tier = BETA_PASSWORDS[password_lower]

        # Check if already has this tier or higher
        current_tier = await self.get_tier(user_id)
        tier_order = [
            SubscriptionTier.FREE,
            SubscriptionTier.PRO,
            SubscriptionTier.PREMIUM,
            SubscriptionTier.ENTERPRISE,
        ]

        try:
            if tier_order.index(current_tier) >= tier_order.index(tier):
                return False, f"You already have {current_tier.value.upper()} access!", None
        except ValueError:
            pass  # Unknown tier — proceed with upgrade

        # Grant beta access (lifetime = 365 days)
        await self.upgrade_subscription(user_id, tier, duration_days=365)

        logger.info(f"User {user_id} activated beta code -> {tier.value}")
        return (
            True,
            f"🎉 Beta access activated! You now have **{tier.value.upper()}** for 1 year!",
            tier,
        )

    # =========================================================================
    # Feature Access Control
    # =========================================================================

    async def check_feature_access(self, user_id: int, feature: str) -> bool:
        """Check if user has access to a feature."""
        tier = await self.get_tier(user_id)
        limits = TIER_LIMITS.get(tier, TIER_LIMITS[SubscriptionTier.FREE])

        allowed_features = limits["features"]
        return "all" in allowed_features or feature in allowed_features

    async def check_swap_limit(self, user_id: int, amount_usd: float) -> tuple[bool, str]:
        """Check if user can perform swap of given amount."""
        sub = await self.get_subscription(user_id)
        tier = await self.get_tier(user_id)
        limits = TIER_LIMITS.get(tier, TIER_LIMITS[SubscriptionTier.FREE])

        # Check daily swap count.
        # None = unlimited (paid tiers); -1 = unlimited (legacy ENTERPRISE sentinel).
        daily_limit = limits["daily_swaps"]
        if daily_limit is not None and daily_limit != -1 and sub.api_calls_today >= daily_limit:
            return False, f"Daily swap limit reached ({daily_limit}). Upgrade to increase limits."

        # Check max swap amount.
        # None = no cap (paid tiers); -1 = no cap (legacy ENTERPRISE sentinel).
        max_amount = limits["max_swap_usd"]
        if max_amount is not None and max_amount != -1 and amount_usd > max_amount:
            return (
                False,
                f"Swap amount exceeds limit (${max_amount:,.0f}). Upgrade for higher limits.",
            )

        return True, "OK"

    async def record_api_call(self, user_id: int) -> None:
        """Record an API call for rate limiting."""
        with get_session() as session:
            sub = session.query(Subscription).filter(Subscription.user_id == user_id).first()

            if sub:
                sub.api_calls_today += 1
                sub.api_calls_total += 1

    # =========================================================================
    # x402 Payment Flow
    # =========================================================================

    def create_payment_request(
        self,
        amount: float,
        token_symbol: str = "USDC",
        chain: str = "base",
        memo: str = "",
        expires_in: int = 3600,  # 1 hour
    ) -> X402PaymentRequest:
        """Create an x402 payment request."""
        payment_id = f"x402_{secrets.token_hex(16)}"

        # Accept CAIP-2 (eip155:8453) or a v1 short name; store the short name.
        chain = normalize_network(chain) or chain
        token_address = self.payment_tokens.get(chain, {}).get(token_symbol)
        if not token_address:
            # An empty address would later verify as a *native* transfer. Refuse
            # tokens not listed for this chain instead of issuing that request.
            raise ValueError(f"Unsupported payment token {token_symbol!r} on {chain}")

        return X402PaymentRequest(
            payment_id=payment_id,
            amount=amount,
            token_symbol=token_symbol,
            token_address=token_address,
            chain=chain,
            recipient=self.payment_recipient or "",
            memo=memo,
            expires_at=int(time.time()) + expires_in,
        )

    async def create_subscription_payment(
        self,
        user_id: int,
        tier: SubscriptionTier,
        chain: str = "base",
    ) -> X402PaymentRequest:
        """Create payment request for subscription upgrade."""
        price = TIER_LIMITS[tier]["price_usd"]
        chain = normalize_network(chain) or chain

        payment = self.create_payment_request(
            amount=price,
            token_symbol="USDC",
            chain=chain,
            memo=f"Suwappu {tier.value} subscription",
        )

        # Record pending payment
        with get_session() as session:
            x402_payment = X402Payment(
                user_id=user_id,
                payment_id=payment.payment_id,
                amount=price,
                token_symbol=payment.token_symbol,
                token_address=payment.token_address,
                chain=chain,
                product_type="subscription",
                product_id=tier.value,
                status=PaymentStatus.PENDING,
            )
            session.add(x402_payment)

        return payment

    def _verify_transaction_on_chain_sync(
        self,
        tx_hash: str,
        chain: str,
        expected_recipient: str,
        expected_amount: float,
        token_address: Optional[str] = None,
    ) -> tuple[bool, str, Optional[str]]:
        """Synchronous on-chain verification (runs in thread pool).

        Returns (verified, message, sender) where ``sender`` is the on-chain
        payer (the tx ``from`` for native transfers, or the Transfer event's
        ``from`` for ERC20). SECURITY: callers MUST assert this sender is a wallet
        bound to the authenticated principal (sender-spoof defense) — a stateless
        recipient/amount check alone lets anyone redeem another user's inbound
        payment txHash.
        """
        try:
            from bot.config.chains import get_chain_by_name

            chain_config = get_chain_by_name(chain)
            if not chain_config:
                return False, f"Unsupported chain: {chain}", None

            from bot.services.rpc_manager import rpc_manager

            web3 = rpc_manager.get_web3(chain)

            # Fetch transaction receipt
            try:
                receipt = web3.eth.get_transaction_receipt(tx_hash)
            except Exception as e:
                logger.error(f"Failed to fetch transaction receipt: {e}")
                return False, f"Transaction not found: {tx_hash}", None

            # Check transaction succeeded
            if receipt.get("status") != 1:
                return False, "Transaction failed on-chain", None

            # Normalize addresses
            expected_recipient = Web3.to_checksum_address(expected_recipient)

            # Verify native token transfer
            if not token_address or token_address == "0x0000000000000000000000000000000000000000":
                tx = web3.eth.get_transaction(tx_hash)

                if not tx.get("to"):
                    return False, "Missing recipient address", None

                sender = Web3.to_checksum_address(tx["from"]) if tx.get("from") else None

                actual_recipient = Web3.to_checksum_address(tx["to"])
                if actual_recipient != expected_recipient:
                    return (
                        False,
                        f"Recipient mismatch: expected {expected_recipient}, got {actual_recipient}",
                        sender,
                    )

                actual_amount = Decimal(tx["value"]) / Decimal(10**18)
                expected_decimal = Decimal(str(expected_amount))
                min_amount = expected_decimal * Decimal("0.99")

                if actual_amount < min_amount:
                    return (
                        False,
                        f"Amount too low: expected {expected_amount}, got {actual_amount}",
                        sender,
                    )

                return True, "Native token transfer verified", sender

            # Verify ERC20 token transfer
            else:
                transfer_topic = web3.keccak(text="Transfer(address,address,uint256)").hex()
                token_address_checksum = Web3.to_checksum_address(token_address)

                for log in receipt.get("logs", []):
                    log_address = Web3.to_checksum_address(log.get("address", ""))

                    if log_address != token_address_checksum:
                        continue

                    topics = log.get("topics", [])
                    if not topics or topics[0].hex() != transfer_topic:
                        continue

                    if len(topics) < 3:
                        continue

                    # topics[1] = Transfer `from` (the payer), topics[2] = `to`.
                    from_address = Web3.to_checksum_address("0x" + topics[1].hex()[-40:])
                    to_address = Web3.to_checksum_address("0x" + topics[2].hex()[-40:])

                    if to_address != expected_recipient:
                        continue

                    data = log.get("data", "0x")
                    if isinstance(data, str):
                        amount_wei = int(data, 16) if data != "0x" else 0
                    else:
                        amount_wei = int.from_bytes(data, byteorder="big")

                    # Resolve token decimals from the canonical token config so
                    # non-6dp tokens are scaled correctly (Tempo TIP-20 pathUSD
                    # is 6dp — it was misconfigured as 18dp, which read every real
                    # payment as 1e-12 of its value). get_decimals_by_address
                    # returns 18 for an unknown address (under-credits: safe); the
                    # except below falls back to 6 only if the lookup itself fails.
                    decimals = _X402_TOKEN_DECIMALS.get((chain.lower(), token_address.lower()))
                    if decimals is None:
                        try:
                            from bot.config.tokens import get_decimals_by_address

                            decimals = get_decimals_by_address(token_address, chain)
                        except Exception:
                            decimals = 6
                    actual_amount = Decimal(amount_wei) / Decimal(10**decimals)

                    expected_decimal = Decimal(str(expected_amount))
                    min_amount = expected_decimal * Decimal("0.99")

                    if actual_amount < min_amount:
                        return (
                            False,
                            f"Amount too low: expected {expected_amount}, got {actual_amount}",
                            from_address,
                        )

                    return True, "ERC20 transfer verified", from_address

                return False, f"No matching Transfer event found for token {token_address}", None

        except Exception as e:
            logger.error(f"On-chain verification error: {e}")
            return False, f"Verification failed: {str(e)}", None

    async def _verify_transaction_on_chain(
        self,
        tx_hash: str,
        chain: str,
        expected_recipient: str,
        expected_amount: float,
        token_address: Optional[str] = None,
    ) -> tuple[bool, str, Optional[str]]:
        """Verify a transaction on-chain without blocking the event loop.

        Returns (verified, message, sender) — see the sync variant. ``chain`` may
        be a CAIP-2 id (``eip155:8453``) or a short name; unknown ids fail closed.
        """
        import asyncio

        short = normalize_network(chain)
        if not short:
            return False, f"Unsupported chain: {chain}", None
        chain = short

        return await asyncio.to_thread(
            self._verify_transaction_on_chain_sync,
            tx_hash,
            chain,
            expected_recipient,
            expected_amount,
            token_address,
        )

    # =========================================================================
    # x402 v2 (official SDK) — signed payloads settled via the facilitator
    # =========================================================================

    def resolve_payment_token(self, chain: str, symbol: Optional[str]) -> Optional[str]:
        """Token address for ``symbol`` on ``chain`` (CAIP-2 or short name).

        Case-insensitive on the symbol. Returns None for unlisted tokens — callers
        MUST refuse those (an empty address would verify as a native transfer).
        """
        short = normalize_network(chain)
        if not short or not symbol:
            return None
        tokens = self.payment_tokens.get(short, {})
        if symbol in tokens:
            return tokens[symbol]
        for sym, addr in tokens.items():
            if sym.lower() == symbol.lower():
                return addr
        return None

    @staticmethod
    def token_decimals(chain: str, token_address: str) -> int:
        """On-chain decimals for an x402 payment token (pinned table first)."""
        short = normalize_network(chain) or (chain or "").lower()
        decimals = _X402_TOKEN_DECIMALS.get((short, (token_address or "").lower()))
        if decimals is not None:
            return decimals
        from bot.config.tokens import get_decimals_by_address

        return get_decimals_by_address(token_address, short)

    async def settle_signed_payment(
        self,
        payment_payload: Any,
        chain: str,
        expected_amount: Any,
        token_address: str,
        expected_recipient: str,
    ) -> tuple[bool, str, Optional[str], Optional[str]]:
        """4-tuple wrapper over :meth:`_settle_signed_payment_ex` (drops ``ambiguous``)."""
        ok, msg, payer, tx, _ = await self._settle_signed_payment_ex(
            payment_payload, chain, expected_amount, token_address, expected_recipient
        )
        return ok, msg, payer, tx

    async def _settle_signed_payment_ex(
        self,
        payment_payload: Any,
        chain: str,
        expected_amount: Any,
        token_address: str,
        expected_recipient: str,
    ) -> tuple[bool, str, Optional[str], Optional[str], bool]:
        """Verify + settle a signed x402 ``exact`` payload (v2 or v1).

        Returns (success, message, payer, settlement_tx_hash, ambiguous);
        ``ambiguous`` means funds may have moved although success is False.
        Requirements are
        built from OUR expected amount/asset/recipient (server-authoritative);
        the payload's ``accepted`` block is only cross-checked against them.
        Native coins have no EIP-3009 rail and are refused.
        """
        short = normalize_network(chain)
        if not short:
            return False, f"Unsupported chain: {chain}", None, None, False
        if not token_address or token_address.lower() == "0x" + "0" * 40:
            return False, "Signed x402 payments require an EIP-3009 token", None, None, False
        if not expected_recipient:
            return False, "No payment recipient configured", None, None, False
        try:
            decimals = self.token_decimals(short, token_address)
            amount_atomic = to_atomic_amount(expected_amount, decimals)
        except Exception as e:
            return False, f"Invalid amount: {e}", None, None, False

        domain = X402_EIP712_DOMAINS.get(short)
        tokens = self.payment_tokens.get(short, {})
        if domain and (tokens.get(domain["symbol"]) or "").lower() != token_address.lower():
            domain = None  # domain table only describes the chain's x402 stablecoin

        result = await x402_resource_server.settle_exact(
            payment_payload,
            ExpectedPayment(
                chain=short,
                asset=token_address,
                amount_atomic=amount_atomic,
                pay_to=expected_recipient,
                eip712_name=domain["name"] if domain else None,
                eip712_version=domain["version"] if domain else None,
            ),
        )
        if not result.success:
            return (
                False,
                result.error or "Settlement failed",
                result.payer,
                result.tx_hash,
                result.ambiguous,
            )

        # Don't take the facilitator's word for it: a misconfigured or hostile
        # facilitator could return success with any tx hash. Confirm the
        # settlement tx on-chain (EIP-3009 emits a normal Transfer to pay_to) and
        # use the payer the CHAIN reports, not the facilitator's.
        import asyncio

        # Our RPC can lag the facilitator's by a block: retry receipt-not-found
        # briefly; a real mismatch fails immediately.
        ok, msg, chain_payer = False, "", None
        for attempt in range(6):
            ok, msg, chain_payer = await self._verify_transaction_on_chain(
                tx_hash=result.tx_hash,
                chain=short,
                expected_recipient=expected_recipient,
                expected_amount=float(expected_amount),
                token_address=token_address,
            )
            if ok or not str(msg).startswith("Transaction not found"):
                break
            await asyncio.sleep(2)
        if not ok:
            # Funds may have moved: ALWAYS surface the settlement hash so it can
            # be reconciled (or resubmitted on the tx_hash path, where the same
            # sender-binding + replay-ledger checks apply).
            logger.error(
                f"[x402] facilitator reported settlement {result.tx_hash} on {short} "
                f"but on-chain check failed (reconcile): {msg} payer={result.payer}"
            )
            return (
                False,
                f"Settlement not confirmed on-chain: {msg} (settlement tx {result.tx_hash})",
                result.payer,
                result.tx_hash,
                True,
            )
        return (
            True,
            f"x402 v{result.x402_version} exact settled",
            chain_payer,
            result.tx_hash,
            False,
        )

    def _user_bound_evm_wallets(self, user_id: int) -> List[str]:
        """Lowercased EVM wallet addresses bound to ``user_id`` (sender-spoof set)."""
        try:
            wallets = self.wallet_service.get_user_wallets(user_id, chain_type="evm")
        except Exception as e:  # pragma: no cover - defensive
            logger.error(f"Failed to load bound wallets for user {user_id}: {e}")
            return []
        return [w.address.lower() for w in wallets if getattr(w, "address", None)]

    @staticmethod
    def _sender_is_bound(sender: Optional[str], bound_wallets: List[str]) -> bool:
        """Sender-spoof defense: the on-chain payer must be one of the caller's
        bound EVM wallets. Fail closed if the sender could not be resolved.

        Mirrors api-ts ``assertSenderBound`` (paymentConsumption.ts).
        """
        if not sender:
            return False
        return sender.lower() in bound_wallets

    def _consume_shared_payment(
        self,
        session,
        chain: str,
        tx_hash: str,
        purpose: str,
        consumed_by: Optional[str] = None,
    ) -> bool:
        """Atomically consume ``(chain, tx_hash)`` in the SHARED consumed_payments
        ledger (same table api-ts writes). Uses a SAVEPOINT so a UNIQUE-constraint
        violation (already consumed anywhere — replay or cross-surface reuse) is
        caught WITHOUT poisoning the outer transaction.

        Returns True  → this caller won the consume; safe to credit/grant.
        Returns False → already consumed (replay / cross-path double-redeem) →
                        the caller MUST NOT credit.
        """
        # Canonical short name so "eip155:8453" and "base" can't both consume the
        # same tx (cross-format double redeem). Unknown ids keep the raw value.
        norm_chain = (normalize_network(chain) or chain or "").strip().lower()
        # Write the canonical spelling only (0x + lowercase; x402 is EVM-only), but
        # CHECK every spelling: ledger rows consumed before canonicalization hold the
        # bare form, and a canonical-only read would re-open the replay.
        norm_tx = canonical_tx_hash((tx_hash or "").strip(), "evm")
        if not looks_like_evm_tx_hash(norm_tx):
            # Not hex: canonical_tx_hash passes it through in its original
            # case. Keep the previous lowercase key so this ledger and api-ts
            # (which lowercases) still agree on one spelling.
            norm_tx = (norm_tx or "").lower()
        variants = set(tx_hash_variants(norm_tx)) | {v.lower() for v in tx_hash_variants(tx_hash)}
        if variants:
            prior = (
                session.query(ConsumedPayment.id)
                .filter(
                    ConsumedPayment.chain == norm_chain,
                    ConsumedPayment.tx_hash.in_(variants),
                )
                .first()
            )
            if prior is not None:
                return False
        try:
            with session.begin_nested():
                session.add(
                    ConsumedPayment(
                        chain=norm_chain,
                        tx_hash=norm_tx,
                        purpose=purpose,
                        consumed_by=consumed_by,
                    )
                )
                session.flush()
            return True
        except IntegrityError:
            return False

    async def verify_payment(
        self,
        payment_id: str,
        tx_hash: Optional[str] = None,
        payment_payload: Optional[Any] = None,
    ) -> tuple[bool, str]:
        """Verify an x402 payment.

        Either ``tx_hash`` (an on-chain transfer the user already sent) or
        ``payment_payload`` (a signed x402 v2/v1 ``exact`` authorization, e.g. a
        ``PAYMENT-SIGNATURE`` header value) which is settled via the facilitator.
        Both paths then run the same sender-binding + shared replay-ledger checks.
        """
        if not tx_hash and payment_payload is None:
            return False, "Provide a transaction hash or a signed x402 payment"
        with get_session() as session:
            query = session.query(X402Payment).filter(X402Payment.payment_id == payment_id)
            if payment_payload is not None:
                # Signed-payload path settles (moves funds) inside this txn: lock
                # the order row so two concurrent submits can't both settle.
                query = query.with_for_update()
            payment = query.first()

            if not payment:
                return False, "Payment not found"

            if payment.status == PaymentStatus.COMPLETED:
                return True, "Already completed"

            # A signed-payload settlement was started and never resolved (crash,
            # facilitator timeout, unconfirmed hash). Funds may have moved, and the
            # EIP-3009 nonce is spent either way: fail closed instead of settling
            # again. Resolve by resubmitting the settlement tx on the tx_hash path.
            if payment_payload is not None and (payment.receipt or "").startswith(
                _SETTLE_INTENT_PREFIX
            ):
                logger.error(
                    f"Payment {payment_id} has an unresolved settlement intent "
                    f"({payment.receipt}); refusing to settle again (reconcile)."
                )
                return (
                    False,
                    "A previous settlement attempt for this payment is unresolved. "
                    "Do not pay again; submit the settlement transaction hash or "
                    "contact support.",
                )

            # Rows created before token_address was persisted have it NULL; an
            # empty address verifies as a *native* transfer, so a USDC-priced
            # tier could be bought with ~price units of a sub-$1 gas token.
            # Resolve from config by (chain, symbol) and fail closed otherwise.
            expected_token = payment.token_address or self.payment_tokens.get(
                payment.chain, {}
            ).get(payment.token_symbol or "")
            if not expected_token:
                payment.status = PaymentStatus.FAILED
                return False, "Verification failed: unknown payment token"

            settled_tx: Optional[str] = None  # set once funds may have moved
            # Verify transaction on-chain
            try:
                if payment_payload is not None:
                    # Sender binding BEFORE settlement: settling moves the user's
                    # funds, so an unbound signer must be refused while it is still
                    # free to do so (an intercepted payload must not buy someone
                    # else's order). Fail closed if the signer can't be read.
                    signer = payload_payer(payment_payload)
                    if not self._sender_is_bound(
                        signer, self._user_bound_evm_wallets(payment.user_id)
                    ):
                        payment.status = PaymentStatus.FAILED
                        logger.warning(
                            f"Payment {payment_id} signed-payload rejected pre-settle: "
                            f"signer {signer} is not bound to user {payment.user_id}"
                        )
                        return (
                            False,
                            "Payment signer does not match your wallet (sender-spoof rejected).",
                        )
                    # x402 v2: settle the signed authorization; the settlement tx
                    # hash becomes the replay-ledger key below.
                    # Persist the intent BEFORE funds move (and release nothing
                    # else): a crash or failed commit after settlement then leaves
                    # a durable marker that blocks a second settle and tells ops
                    # which authorization to reconcile.
                    auth = (getattr(payment_payload, "payload", None) or {}).get(
                        "authorization"
                    ) or {}
                    if isinstance(payment_payload, dict):
                        auth = (payment_payload.get("payload") or {}).get("authorization") or auth
                    payment.receipt = (
                        f"{_SETTLE_INTENT_PREFIX} signer={signer} nonce={auth.get('nonce')} "
                        f"at={datetime.now(timezone.utc).isoformat()}"
                    )
                    session.commit()
                    # Re-take the row lock released by the commit.
                    session.refresh(payment, with_for_update=True)
                    # The tx_hash path takes no lock, so it can complete this payment
                    # inside the commit/refresh window. Settling now would charge twice.
                    if payment.status == PaymentStatus.COMPLETED:
                        return True, "Already completed"
                    (
                        success,
                        message,
                        sender,
                        settled_tx,
                        ambiguous,
                    ) = await self._settle_signed_payment_ex(
                        payment_payload,
                        chain=payment.chain,
                        expected_amount=payment.amount,
                        token_address=expected_token,
                        expected_recipient=self.payment_recipient,
                    )
                    if settled_tx:
                        payment.tx_hash = settled_tx  # record for reconciliation
                    if success:
                        tx_hash = settled_tx
                    elif settled_tx or ambiguous:
                        # Funds may have moved: keep PENDING (never FAILED, which
                        # is retryable/re-creditable) and keep the intent marker
                        # plus hash so it can be reconciled.
                        payment.receipt = f"{payment.receipt} tx={settled_tx or 'unknown'}"
                        logger.error(
                            f"Payment {payment_id} settlement ambiguous, left PENDING "
                            f"for reconciliation: {message} tx={settled_tx}"
                        )
                        return False, f"Verification failed: {message}"
                    else:
                        payment.receipt = None  # definite failure: nothing settled
                else:
                    # Verify the transaction matches payment parameters
                    success, message, sender = await self._verify_transaction_on_chain(
                        tx_hash=tx_hash,
                        chain=payment.chain,
                        expected_recipient=self.payment_recipient,
                        expected_amount=payment.amount,
                        token_address=expected_token,
                    )

                if not success:
                    payment.status = PaymentStatus.FAILED
                    logger.warning(f"Payment {payment_id} verification failed: {message}")
                    return False, f"Verification failed: {message}"

                # SECURITY (sender-spoof): the recipient/amount checks alone let
                # ANYONE paste another user's valid inbound tx_hash to the shared
                # collector and get upgraded. Bind the on-chain payer to one of
                # THIS user's EVM wallets. Fail closed if we can't resolve it.
                bound_wallets = self._user_bound_evm_wallets(payment.user_id)
                if not self._sender_is_bound(sender, bound_wallets):
                    if not settled_tx:  # funds moved by our settle: keep PENDING
                        payment.status = PaymentStatus.FAILED
                    logger.warning(
                        f"Payment {payment_id} sender-spoof rejected: on-chain payer "
                        f"{sender} is not a wallet bound to user {payment.user_id}"
                    )
                    return (
                        False,
                        "Payment sender does not match your wallet (sender-spoof rejected).",
                    )

                # SECURITY (replay / cross-surface double-redeem): X402Payment.tx_hash
                # is NOT unique and the per-payment_id status guard only protects THIS
                # order, so one valid tx_hash could be redeemed across many payment_id
                # orders AND on the api-ts surfaces. Consume (chain, tx_hash) in the
                # SHARED ledger FIRST — the same global guard api-ts uses — so a given
                # payment buys exactly one redemption across BOTH settlement domains.
                consumed = self._consume_shared_payment(
                    session,
                    chain=payment.chain,
                    tx_hash=tx_hash,
                    purpose="bot_x402",
                    consumed_by=str(payment.user_id),
                )
                if not consumed:
                    if not settled_tx:
                        payment.status = PaymentStatus.FAILED
                    logger.warning(
                        f"Payment {payment_id} rejected: tx_hash {tx_hash} already "
                        f"consumed (replay / cross-surface double-redeem)."
                    )
                    return (
                        False,
                        "This payment has already been used. Each payment is valid once.",
                    )

                # Mark as completed
                payment.tx_hash = tx_hash
                if (payment.receipt or "").startswith(_SETTLE_INTENT_PREFIX):
                    payment.receipt = f"{payment.receipt} settled tx={tx_hash}"
                payment.status = PaymentStatus.COMPLETED
                payment.completed_at = datetime.now(timezone.utc)

                logger.info(f"Payment {payment_id} verified on-chain: {message}")

                # Grant subscription
                if payment.product_type == "subscription":
                    tier = SubscriptionTier(payment.product_id)
                    await self.upgrade_subscription(
                        payment.user_id, tier, duration_days=30, payment_id=payment_id
                    )
                elif payment.product_type == "api_credits":
                    await self._add_api_credits(payment.user_id, payment.amount)

                logger.info(f"Payment {payment_id} verified and completed")
                return True, "Payment verified"

            except Exception as e:
                if settled_tx:
                    # Settled but not yet credited: never FAILED, never drop the hash.
                    payment.tx_hash = settled_tx
                    logger.error(
                        f"Payment {payment_id} errored AFTER settlement {settled_tx}; "
                        f"left PENDING for reconciliation: {e}"
                    )
                else:
                    payment.status = PaymentStatus.FAILED
                    logger.error(f"Payment verification failed: {e}")
                return False, str(e)

    # =========================================================================
    # API Credits
    # =========================================================================

    async def get_credits(self, user_id: int) -> float:
        """Get user's API credit balance."""
        with get_session() as session:
            credits = session.query(APICredit).filter(APICredit.user_id == user_id).first()

            return credits.balance if credits else 0

    async def _add_api_credits(self, user_id: int, amount: float) -> None:
        """Add API credits to user account.

        Takes the same row lock as every other balance mutation. Locking only
        the debit side still loses updates: an unlocked top-up
        read-modify-write can interleave with a concurrent LLM debit and write
        back a balance computed before that debit, silently erasing it.
        """
        with get_session() as session:

            def _locked():
                return (
                    session.query(APICredit)
                    .filter(APICredit.user_id == user_id)
                    .with_for_update()
                    .first()
                )

            credits = _locked()
            if not credits:
                # FOR UPDATE cannot lock a row that doesn't exist yet: two
                # concurrent first-time grants both reach the INSERT and
                # user_id is UNIQUE, so the loser raises IntegrityError. That
                # would consume an on-chain payment without crediting it, so
                # recover and re-read the winner's row under the lock.
                try:
                    credits = APICredit(user_id=user_id)
                    session.add(credits)
                    session.flush()
                except IntegrityError:
                    session.rollback()
                    credits = _locked()
                    if credits is None:
                        raise

            credits.balance += amount
            credits.lifetime_purchased += amount

    async def use_credits(self, user_id: int, amount: float) -> bool:
        """Use API credits. Returns True if successful."""
        with get_session() as session:
            # Row lock: llm_credit_service.record_usage debits this same row
            # under FOR UPDATE; an unlocked read-modify-write here could
            # interleave and silently erase a concurrent LLM debit.
            credits = (
                session.query(APICredit)
                .filter(APICredit.user_id == user_id)
                .with_for_update()
                .first()
            )

            if not credits or credits.balance < amount:
                return False

            credits.balance -= amount
            credits.lifetime_used += amount
            return True

    # =========================================================================
    # Helpers
    # =========================================================================

    def get_tier_info(self, tier: SubscriptionTier) -> Dict[str, Any]:
        """Get information about a subscription tier."""
        return TIER_LIMITS.get(tier, TIER_LIMITS[SubscriptionTier.FREE])

    def get_all_tiers(self) -> Dict[SubscriptionTier, Dict[str, Any]]:
        """Get all tier information."""
        return TIER_LIMITS


# Global instance
x402_service = X402Service()
