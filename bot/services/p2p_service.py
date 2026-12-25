"""P2P marketplace service — aggregation + native on-chain escrow.

Mirrors the swap engine: one entry point (``list_offers``) races every liquidity
source (native escrow book, NoOnes, P2P.me) concurrently and returns a single
ranked list. Trade execution then forks by source:

  - ``native``  → lock USDC in on-chain escrow, run the fiat-payment handshake,
                  release to the taker. Fully non-custodial.
  - ``noones``  → custodial escrow on NoOnes' side; we record an external trade
                  and hand the user off to complete it.
  - ``p2p_me``  → self-custody LP handoff (deeplink) until their API ships.

The on-chain escrow leg is isolated behind :class:`P2PEscrow` so the lock/release
mechanism (escrow contract vs. managed address) can evolve without touching the
state machine. ``P2PEscrow`` fails loudly when no executor is configured rather
than silently pretending a trade settled.
"""

import asyncio
import json
import logging
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Optional

from bot.config.settings import settings
from bot.models.p2p import (
    P2POffer,
    P2PTrade,
    P2PSource,
    P2POfferType,
    P2POfferStatus,
    P2PTradeStatus,
)
from bot.services.evm_broadcast import SignedTx, tx_outcome
from bot.services.hot_wallet import PostBroadcastAmbiguous
from bot.services.p2p_providers import (
    P2POfferQuote,
    noones_client,
    p2p_me_client,
)
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)


class P2PError(Exception):
    """Base error for P2P operations (safe to surface to the user)."""


class EscrowNotConfiguredError(P2PError):
    """Raised when a native escrow lock/release is attempted with no executor."""


def _restricted_regions() -> set[str]:
    raw = settings.p2p_restricted_regions or ""
    return {r.strip().upper() for r in raw.split(",") if r.strip()}


class P2PEscrow:
    """Non-custodial USDC escrow for native trades.

    Locking moves the seller's USDC into a Suwappu escrow address for the trade
    window; releasing forwards it to the buyer once fiat is confirmed; a refund
    returns it to the seller on cancel/timeout.

    The actual on-chain transfer is delegated to ``_executor`` — an injectable
    callable wired to the wallet signing path. Until that executor + escrow
    address are configured (``settings.p2p_escrow_*`` + a deployed escrow), every
    lock/release raises :class:`EscrowNotConfiguredError` so we never mark a trade
    settled without a real transaction.
    """

    def __init__(self):
        self.chain = settings.p2p_escrow_chain
        self.token = settings.p2p_escrow_token
        # Injected at startup once the on-chain send path is wired. Signature:
        #   async def executor(action, *, from_wallet_id, to_address, amount, chain, token,
        #                      on_signed) -> str  # tx hash
        # ``on_signed(SignedTx)`` is awaited before the broadcast; if it raises,
        # nothing may be sent. PostBroadcastAmbiguous means "may be on-chain";
        # any other error means nothing moved.
        self._executor = None

    def set_executor(self, executor) -> None:
        self._executor = executor

    @property
    def is_ready(self) -> bool:
        return self._executor is not None

    @staticmethod
    def _allowed_chains() -> set[str]:
        raw = settings.p2p_escrow_allowed_chains or ""
        return {c.strip().lower() for c in raw.split(",") if c.strip()}

    def _guard_chain(self, chain: Optional[str]) -> None:
        """Reject escrow settlement on chains outside the allowlist.

        Central guard so an armed executor cannot move funds on an unintended
        chain (e.g. base mainnet) while native P2P is still testnet-only. An empty
        allowlist permits all chains.
        """
        target = (chain or self.chain).lower()
        allowed = self._allowed_chains()
        if allowed and target not in allowed:
            raise P2PError(f"Native P2P escrow is not enabled on chain '{target}'.")

    async def lock(
        self, *, seller_wallet_id: int, amount: str, chain: Optional[str] = None, on_signed=None
    ) -> str:
        if not self._executor:
            raise EscrowNotConfiguredError(
                "Native P2P escrow is not yet wired to the on-chain signer. "
                "Configure the escrow executor before enabling native trades."
            )
        self._guard_chain(chain)
        return await self._executor(
            "lock",
            from_wallet_id=seller_wallet_id,
            to_address=None,
            amount=amount,
            chain=chain or self.chain,
            token=self.token,
            on_signed=on_signed,
        )

    async def release(
        self, *, buyer_address: str, amount: str, chain: Optional[str] = None, on_signed=None
    ) -> str:
        if not self._executor:
            raise EscrowNotConfiguredError(
                "Native P2P escrow is not yet wired to the on-chain signer."
            )
        self._guard_chain(chain)
        return await self._executor(
            "release",
            from_wallet_id=None,
            to_address=buyer_address,
            amount=amount,
            chain=chain or self.chain,
            token=self.token,
            on_signed=on_signed,
        )

    async def refund(
        self, *, seller_address: str, amount: str, chain: Optional[str] = None, on_signed=None
    ) -> str:
        if not self._executor:
            raise EscrowNotConfiguredError(
                "Native P2P escrow is not yet wired to the on-chain signer."
            )
        self._guard_chain(chain)
        return await self._executor(
            "refund",
            from_wallet_id=None,
            to_address=seller_address,
            amount=amount,
            chain=chain or self.chain,
            token=self.token,
            on_signed=on_signed,
        )


class P2PService:
    """Aggregates P2P liquidity and runs the native trade lifecycle."""

    # Anti-griefing cap on simultaneously-open disputes per user.
    MAX_OPEN_DISPUTES_PER_USER = 5

    # Column values of a trade with no payout in flight.
    _NO_PAYOUT = {
        "escrow_release_tx": None,
        "escrow_payout": None,
        "escrow_tx_from": None,
        "escrow_tx_nonce": None,
    }

    def __init__(self):
        self.escrow = P2PEscrow()
        self._providers = [noones_client, p2p_me_client]

    # ── Discovery / aggregation ──────────────────────────────────────────────

    async def list_offers(
        self,
        *,
        offer_type: str,
        fiat_currency: str,
        crypto_asset: str,
        fiat_amount: Optional[float] = None,
        region: Optional[str] = None,
        limit: int = 20,
    ) -> list[P2POfferQuote]:
        """Race the native book + every external provider, return ranked offers.

        ``offer_type`` is the *maker* side the taker is looking for: a taker who
        wants to BUY crypto searches ``sell_crypto`` offers, and vice-versa.
        """
        if not settings.p2p_enabled:
            return []

        tasks = [
            self._native_offers(
                offer_type=offer_type,
                fiat_currency=fiat_currency,
                crypto_asset=crypto_asset,
                fiat_amount=fiat_amount,
                region=region,
                limit=limit,
            )
        ]
        for provider in self._providers:
            if provider.is_configured:
                tasks.append(
                    provider.list_offers(
                        offer_type=offer_type,
                        fiat_currency=fiat_currency,
                        crypto_asset=crypto_asset,
                        fiat_amount=fiat_amount,
                        region=region,
                        limit=limit,
                    )
                )

        results = await asyncio.gather(*tasks, return_exceptions=True)
        offers: list[P2POfferQuote] = []
        for r in results:
            if isinstance(r, Exception):
                logger.warning("P2P source failed during aggregation: %s", r)
                continue
            offers.extend(r)

        return self._rank(offers, offer_type)[:limit]

    @staticmethod
    def _rank(offers: list[P2POfferQuote], offer_type: str) -> list[P2POfferQuote]:
        """Best price first; handoff/zero-price offers (no live quote) go last."""
        # Taker buying crypto wants the LOWEST price; taker selling wants HIGHEST.
        buying = offer_type == "sell_crypto"

        def key(o: P2POfferQuote):
            has_price = o.price_per_unit > 0
            # Sort: priced offers first, then by price direction, then reputation.
            price_key = o.price_per_unit if buying else -o.price_per_unit
            return (0 if has_price else 1, price_key, -o.completion_rate, -o.trade_count)

        return sorted(offers, key=key)

    async def _native_offers(
        self,
        *,
        offer_type: str,
        fiat_currency: str,
        crypto_asset: str,
        fiat_amount: Optional[float],
        region: Optional[str],
        limit: int,
    ) -> list[P2POfferQuote]:
        def _query() -> list[P2POfferQuote]:
            with get_session() as session:
                q = session.query(P2POffer).filter(
                    P2POffer.status == P2POfferStatus.ACTIVE.value,
                    P2POffer.offer_type == offer_type,
                    P2POffer.fiat_currency == fiat_currency.upper(),
                    P2POffer.crypto_asset == crypto_asset.upper(),
                )
                if fiat_amount:
                    q = q.filter(
                        P2POffer.min_fiat_amount <= fiat_amount,
                        P2POffer.max_fiat_amount >= fiat_amount,
                    )
                rows = q.limit(limit).all()
                return [self._offer_to_quote(o) for o in rows]

        return await run_in_db(_query)

    @staticmethod
    def _offer_to_quote(o: P2POffer) -> P2POfferQuote:
        try:
            methods = json.loads(o.payment_methods or "[]")
        except (ValueError, TypeError):
            methods = []
        return P2POfferQuote(
            source=P2PSource.NATIVE.value,
            offer_id=str(o.id),
            offer_type=o.offer_type,
            fiat_currency=o.fiat_currency,
            crypto_asset=o.crypto_asset,
            crypto_chain=o.crypto_chain,
            price_per_unit=float(o.price_per_unit or 0),
            min_fiat_amount=float(o.min_fiat_amount or 0),
            max_fiat_amount=float(o.max_fiat_amount or 0),
            payment_methods=methods,
            region=o.region,
            maker_handle=f"user:{o.maker_user_id}",
            completion_rate=float(o.completion_rate or 1.0),
            trade_count=int(o.trade_count or 0),
            execution_url=None,  # executable in-app
            raw={"offer_id": o.id},
        )

    # ── Native offer book ────────────────────────────────────────────────────

    async def create_offer(
        self,
        *,
        maker_user_id: int,
        maker_wallet_id: Optional[int],
        offer_type: str,
        fiat_currency: str,
        crypto_asset: str,
        crypto_chain: str,
        price_per_unit: float,
        min_fiat_amount: float,
        max_fiat_amount: float,
        payment_methods: list[str],
        region: Optional[str] = None,
        terms: Optional[str] = None,
        payment_window_minutes: int = 30,
        available_crypto: Optional[str] = None,
    ) -> int:
        if offer_type not in (P2POfferType.SELL_CRYPTO.value, P2POfferType.BUY_CRYPTO.value):
            raise P2PError(f"Invalid offer_type: {offer_type}")
        if max_fiat_amount < min_fiat_amount:
            raise P2PError("max_fiat_amount must be >= min_fiat_amount")
        if price_per_unit <= 0:
            raise P2PError("price_per_unit must be positive")

        def _create() -> int:
            with get_session() as session:
                offer = P2POffer(
                    maker_user_id=maker_user_id,
                    maker_wallet_id=maker_wallet_id,
                    source=P2PSource.NATIVE.value,
                    offer_type=offer_type,
                    status=P2POfferStatus.ACTIVE.value,
                    fiat_currency=fiat_currency.upper(),
                    crypto_asset=crypto_asset.upper(),
                    crypto_chain=crypto_chain,
                    price_per_unit=Decimal(str(price_per_unit)),
                    min_fiat_amount=Decimal(str(min_fiat_amount)),
                    max_fiat_amount=Decimal(str(max_fiat_amount)),
                    available_crypto=available_crypto,
                    payment_methods=json.dumps(payment_methods),
                    region=region.upper() if region else None,
                    terms=terms,
                    payment_window_minutes=payment_window_minutes,
                )
                session.add(offer)
                session.commit()
                session.refresh(offer)
                return offer.id

        return await run_in_db(_create)

    async def set_offer_status(self, *, offer_id: int, maker_user_id: int, status: str) -> bool:
        def _update() -> bool:
            with get_session() as session:
                offer = (
                    session.query(P2POffer)
                    .filter(P2POffer.id == offer_id, P2POffer.maker_user_id == maker_user_id)
                    .first()
                )
                if not offer:
                    return False
                offer.status = status
                session.commit()
                return True

        return await run_in_db(_update)

    # ── Trade lifecycle ──────────────────────────────────────────────────────

    async def start_trade(
        self,
        *,
        taker_user_id: int,
        taker_wallet_address: Optional[str],
        offer: P2POfferQuote,
        fiat_amount: float,
        payment_method: str,
        region: Optional[str] = None,
    ) -> P2PTrade:
        """Open a trade against an offer. Forks by source.

        For native offers this records the trade as INITIATED and locks escrow
        when the taker is the buyer of crypto (seller's funds get escrowed). For
        external sources it records an external trade and returns the handoff URL
        on the trade object's ``error_message``-free path (via execution_url).
        """
        if region and region.upper() in _restricted_regions():
            raise P2PError(f"P2P is not available in your region ({region.upper()}).")
        if fiat_amount <= 0:
            raise P2PError("Amount must be positive.")
        if offer.price_per_unit > 0 and (
            fiat_amount < offer.min_fiat_amount or fiat_amount > offer.max_fiat_amount
        ):
            raise P2PError(
                f"Amount must be between {offer.min_fiat_amount} and "
                f"{offer.max_fiat_amount} {offer.fiat_currency}."
            )

        crypto_amount = str(fiat_amount / offer.price_per_unit) if offer.price_per_unit > 0 else "0"
        expires_at = datetime.utcnow() + timedelta(minutes=30)

        # For native trades, capture the maker id + both parties' payout addresses
        # now, so settlement (release→buyer, refund→seller) never trusts free-text
        # operator input. offer_type is from the MAKER's perspective: SELL_CRYPTO
        # means the maker sells crypto (maker=seller, taker=buyer); BUY_CRYPTO means
        # the maker buys crypto (maker=buyer, taker=seller).
        maker_user_id: Optional[int] = None
        buyer_address: Optional[str] = None
        seller_address: Optional[str] = None
        if offer.source == P2PSource.NATIVE.value:

            def _load_maker() -> tuple[Optional[int], Optional[str]]:
                from bot.models.user import Wallet

                with get_session() as session:
                    row = session.query(P2POffer).filter(P2POffer.id == int(offer.offer_id)).first()
                    if not row:
                        return (None, None)
                    addr = None
                    if row.maker_wallet_id:
                        w = session.query(Wallet).filter(Wallet.id == row.maker_wallet_id).first()
                        addr = w.address if w else None
                    return (row.maker_user_id, addr)

            maker_user_id, maker_address = await run_in_db(_load_maker)

            from web3 import Web3

            def _checksum(a: Optional[str]) -> Optional[str]:
                return Web3.to_checksum_address(a) if a and Web3.is_address(a) else None

            taker_norm = _checksum(taker_wallet_address)
            maker_norm = _checksum(maker_address)
            if offer.offer_type == P2POfferType.SELL_CRYPTO.value:
                buyer_address = taker_norm
                seller_address = maker_norm
            else:
                buyer_address = maker_norm
                seller_address = taker_norm
            # Fail closed: a native trade must have a verified buyer payout address
            # (the normal completion path) recorded up front, never deferred to
            # free-text operator input at release time.
            if not buyer_address:
                raise P2PError(
                    "Cannot start native trade: no verified payout address for the "
                    "crypto buyer. Both parties need a valid wallet on file."
                )

        def _persist() -> int:
            with get_session() as session:
                trade = P2PTrade(
                    source=offer.source,
                    offer_id=(
                        int(offer.offer_id) if offer.source == P2PSource.NATIVE.value else None
                    ),
                    external_offer_id=(
                        offer.offer_id if offer.source != P2PSource.NATIVE.value else None
                    ),
                    taker_user_id=taker_user_id,
                    maker_user_id=maker_user_id,
                    counterparty_handle=offer.maker_handle,
                    status=P2PTradeStatus.INITIATED.value,
                    offer_type=offer.offer_type,
                    fiat_currency=offer.fiat_currency,
                    crypto_asset=offer.crypto_asset,
                    crypto_chain=offer.crypto_chain,
                    fiat_amount=Decimal(str(fiat_amount)),
                    crypto_amount=crypto_amount,
                    price_per_unit=Decimal(str(offer.price_per_unit)),
                    payment_method=payment_method,
                    expires_at=expires_at,
                    buyer_address=buyer_address,
                    seller_address=seller_address,
                )
                session.add(trade)
                session.commit()
                session.refresh(trade)
                session.expunge(trade)
                return trade.id

        trade_id = await run_in_db(_persist)
        return await self.get_trade(trade_id)

    async def _resolve_seller_wallet_id(self, trade: P2PTrade) -> int:
        """Resolve which Suwappu wallet holds the crypto leg to escrow.

        The seller is determined by offer_type, NOT by whoever drives the trade:
        on a SELL_CRYPTO offer the maker is the seller (escrow the offer's maker
        wallet); on a BUY_CRYPTO offer the taker is the seller (escrow the taker's
        default EVM wallet). Resolving this server-side prevents escrowing the wrong
        party's funds (e.g. the taker's wallet on a SELL_CRYPTO offer).
        """

        def _resolve() -> Optional[int]:
            if trade.offer_type == P2POfferType.SELL_CRYPTO.value:
                with get_session() as session:
                    offer = session.query(P2POffer).filter(P2POffer.id == trade.offer_id).first()
                    return offer.maker_wallet_id if offer else None
            # BUY_CRYPTO: the taker is the seller of crypto.
            from bot.services.wallet import WalletService

            w = WalletService().get_default_wallet(trade.taker_user_id, "evm")
            return w.id if w else None

        wallet_id = await run_in_db(_resolve)
        if not wallet_id:
            raise P2PError("Could not resolve the seller's escrow wallet for this trade.")
        return int(wallet_id)

    async def lock_escrow(
        self, *, trade_id: int, seller_wallet_id: Optional[int] = None
    ) -> P2PTrade:
        """Lock the seller's crypto into native escrow (native trades only).

        The seller wallet is resolved from the trade (by offer_type), so a caller
        cannot escrow the wrong party. An explicitly-passed ``seller_wallet_id`` is
        accepted only as a guard that must match the resolved wallet.
        """
        trade = await self.get_trade(trade_id)
        if trade.source != P2PSource.NATIVE.value:
            raise P2PError("Escrow lock only applies to native trades.")
        if trade.status != P2PTradeStatus.INITIATED.value:
            raise P2PError("Escrow can only be locked once, on a new trade.")
        resolved_wallet_id = await self._resolve_seller_wallet_id(trade)
        if seller_wallet_id is not None and int(seller_wallet_id) != resolved_wallet_id:
            raise P2PError("Provided seller wallet does not match the trade's seller wallet.")
        # Recorded before the broadcast, in a state nothing treats as funded, so an
        # unclear result (or a crash) can neither lose the transaction nor lock twice.
        unconfirmed = P2PTradeStatus.LOCK_UNCONFIRMED.value
        initiated = P2PTradeStatus.INITIATED.value
        recorded: list[str] = []

        async def _record(tx: SignedTx) -> None:
            if not await self._transition(
                trade_id,
                (initiated,),
                status=unconfirmed,
                escrow_lock_tx=tx.tx_hash,
                escrow_tx_from=tx.sender,
                escrow_tx_nonce=tx.nonce,
            ):
                raise P2PError("This trade is no longer waiting for escrow.")
            recorded.append(tx.tx_hash)

        try:
            tx_hash = await self.escrow.lock(
                seller_wallet_id=resolved_wallet_id,
                amount=trade.crypto_amount,
                chain=trade.crypto_chain,
                on_signed=_record,
            )
        except PostBroadcastAmbiguous as e:
            await self._transition(
                trade_id, (initiated, unconfirmed), status=unconfirmed, escrow_lock_tx=e.tx_hash
            )
            raise
        except Exception:
            # Undo only our own record: a concurrent lock may have won instead.
            if recorded:
                await self._transition(
                    trade_id,
                    (unconfirmed,),
                    P2PTrade.escrow_lock_tx == recorded[0],
                    status=initiated,
                    escrow_lock_tx=None,
                    escrow_tx_from=None,
                    escrow_tx_nonce=None,
                )
            raise
        await self._transition(
            trade_id,
            (initiated, unconfirmed),
            status=P2PTradeStatus.ESCROW_LOCKED.value,
            escrow_lock_tx=tx_hash,
        )
        return await self.get_trade(trade_id)

    async def mark_fiat_sent(self, *, trade_id: int, payment_ref: Optional[str] = None) -> P2PTrade:
        """Mark the fiat leg sent — only from a pre-settlement state.

        Guarded compare-and-set so it cannot un-freeze a DISPUTED trade or reopen a
        terminal/released one (which would defeat arbitration or re-enable release).
        """

        def _cas() -> int:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(
                        P2PTrade.id == trade_id,
                        P2PTrade.status.in_(
                            [
                                P2PTradeStatus.INITIATED.value,
                                P2PTradeStatus.ESCROW_LOCKED.value,
                                P2PTradeStatus.FIAT_PENDING.value,
                            ]
                        ),
                    )
                    .update(
                        {
                            P2PTrade.status: P2PTradeStatus.FIAT_SENT.value,
                            P2PTrade.fiat_payment_ref: payment_ref,
                        },
                        synchronize_session=False,
                    )
                )
                session.commit()
                return rows

        if not await run_in_db(_cas):
            raise P2PError("This trade can't be marked paid in its current state.")
        return await self.get_trade(trade_id)

    @staticmethod
    def _resolve_payout(recorded: Optional[str], override: Optional[str], label: str) -> str:
        """Resolve a settlement address from the trade — never free-text operator input.

        The server-recorded address (captured at trade creation) is authoritative and
        mandatory: settlement fails closed if it is missing, so funds can never go to
        an unvalidated operator-supplied address. An operator override is permitted
        ONLY as a confirmation that must checksum-match the recorded address (guards
        typos / swapped args / a compromised admin redirecting funds).
        """
        from web3 import Web3

        def _norm(a: Optional[str]) -> Optional[str]:
            return Web3.to_checksum_address(a) if a and Web3.is_address(a) else None

        rec = _norm(recorded)
        if not rec:
            raise P2PError(
                f"No verified {label} address on record for this trade — cannot settle "
                f"automatically; resolve via dispute."
            )
        if override:
            ovr = _norm(override)
            if not ovr:
                raise P2PError(f"Invalid {label} address.")
            if ovr != rec:
                raise P2PError(
                    f"Provided {label} address does not match the recorded {label} "
                    f"address for this trade."
                )
        return rec

    async def release_escrow(
        self, *, trade_id: int, buyer_address: Optional[str] = None
    ) -> P2PTrade:
        trade = await self.get_trade(trade_id)
        if trade.source != P2PSource.NATIVE.value:
            raise P2PError("Escrow release only applies to native trades.")
        if not trade.escrow_lock_tx:
            raise P2PError("Escrow was never locked for this trade — nothing to release.")
        buyer_address = self._resolve_payout(trade.buyer_address, buyer_address, "buyer")
        # RELEASED without a recorded payout is an earlier release that failed before
        # anything was sent; it stays releasable.
        if trade.status not in (
            P2PTradeStatus.ESCROW_LOCKED.value,
            P2PTradeStatus.FIAT_SENT.value,
            P2PTradeStatus.RELEASED.value,
        ):
            raise P2PError(
                "Trade is not in a releasable state (already released, cancelled, "
                "or not yet escrowed)."
            )
        return await self._pay_out(trade, "release", buyer_address)

    async def _pay_out(
        self, trade: P2PTrade, action: str, to_address: str, **resolution
    ) -> P2PTrade:
        """Move a trade's escrow once: ``release`` to the buyer or ``refund`` to the seller.

        The trade is claimed into RESOLVING first (one winner, see _claim_payout)
        and the signed transaction is recorded before it is broadcast. Then:
          - sent: the trade becomes COMPLETED (release) or CANCELLED (refund);
          - nothing was sent: it returns to the state it came from;
          - unclear: it stays in RESOLVING, which no payout accepts, until
            settle_from_chain reads the outcome from the chain.
        ``resolution`` holds the arbiter's fields when this settles a dispute.
        """
        if not await self._claim_payout(trade.id, trade.status, action, **resolution):
            raise P2PError("Trade is already settled or being settled.")

        resolving = (P2PTradeStatus.RESOLVING.value,)
        recorded: list[str] = []

        async def _record(tx: SignedTx) -> None:
            # Compare-and-set on "no payout recorded": at most one signed payout
            # per claim ever gets past this point to be broadcast.
            if not await self._transition(
                trade.id,
                resolving,
                P2PTrade.escrow_release_tx.is_(None),
                P2PTrade.escrow_payout == action,
                escrow_release_tx=tx.tx_hash,
                escrow_tx_from=tx.sender,
                escrow_tx_nonce=tx.nonce,
            ):
                raise P2PError("This payout is no longer in progress. Nothing was sent.")
            recorded.append(tx.tx_hash)

        def _still_ours():
            if recorded:
                return P2PTrade.escrow_release_tx == recorded[0]
            return P2PTrade.escrow_release_tx.is_(None)

        try:
            if action == "release":
                tx_hash = await self.escrow.release(
                    buyer_address=to_address,
                    amount=trade.crypto_amount,
                    chain=trade.crypto_chain,
                    on_signed=_record,
                )
            else:
                tx_hash = await self.escrow.refund(
                    seller_address=to_address,
                    amount=trade.crypto_amount,
                    chain=trade.crypto_chain,
                    on_signed=_record,
                )
        except PostBroadcastAmbiguous as e:
            await self._transition(trade.id, resolving, _still_ours(), escrow_release_tx=e.tx_hash)
            logger.error("P2P trade %s: %s outcome unknown, tx %s", trade.id, action, e.tx_hash)
            raise P2PError(
                f"The {action} for trade {trade.id} was sent but its result is unknown "
                f"(transaction {e.tx_hash}). The trade is on hold so it can't be paid twice. "
                f"Run /p2psettle {trade.id} in a few minutes to settle it from the chain."
            ) from e
        except Exception:
            await self._transition(
                trade.id,
                resolving,
                _still_ours(),
                status=trade.status,
                **self._NO_PAYOUT,
                **{field: None for field in resolution},
            )
            raise
        return await self._finish_payout(trade.id, action, tx_hash, _still_ours())

    async def _finish_payout(self, trade_id: int, action: str, tx_hash: str, *where) -> P2PTrade:
        """Move a paid-out trade from RESOLVING to its final state, once."""
        released = action == "release"
        status = P2PTradeStatus.COMPLETED if released else P2PTradeStatus.CANCELLED
        won = await self._transition(
            trade_id,
            (P2PTradeStatus.RESOLVING.value,),
            *where,
            status=status.value,
            escrow_release_tx=tx_hash,
            completed_at=datetime.utcnow() if released else None,
        )
        trade = await self.get_trade(trade_id)
        # Whole-product points: reward both legs of a completed native P2P trade.
        # Only the caller that made the transition awards them. Trade value proxy =
        # fiat_amount; this is exact when fiat_currency == USD and an approximation
        # otherwise (no FX conversion here). No Suwappu platform fee is charged on
        # native P2P, so fee_usd is None and season accrual uses the volume-derived
        # base. Points failures must never break the on-chain escrow release.
        if won and released:
            try:
                self._award_p2p_points(trade)
            except Exception as e:
                logger.debug("p2p_trade award skipped: %s", e)
        return trade

    @staticmethod
    def _award_p2p_points(trade: "P2PTrade") -> None:
        """Award p2p_trade points to both legs of a completed trade (best-effort)."""
        from bot.services.points_service import points_service

        try:
            value_usd = float(trade.fiat_amount or 0)
        except (TypeError, ValueError):
            value_usd = 0.0
        amount = max(1, int(value_usd / 10))
        metadata = {"amount_usd": value_usd, "fee_usd": None}

        for uid in {trade.taker_user_id, trade.maker_user_id}:
            if not uid:
                continue
            try:
                points_service.award_points(
                    user_id=int(uid),
                    action="p2p_trade",
                    amount=amount,
                    description=f"P2P trade completed (${value_usd:,.2f})",
                    metadata=metadata,
                )
            except Exception as e:
                logger.debug("p2p_trade award skipped for user %s: %s", uid, e)

    async def cancel_trade(
        self, *, trade_id: int, seller_address: Optional[str] = None
    ) -> P2PTrade:
        trade = await self.get_trade(trade_id)
        # A trade frozen in DISPUTED (or mid-resolution RESOLVING) can only be
        # settled by an arbiter (resolve_dispute) — never a unilateral cancel
        # (which would skip the refund and strand the escrowed crypto).
        if trade.source == P2PSource.NATIVE.value and trade.status in (
            P2PTradeStatus.DISPUTED.value,
            P2PTradeStatus.RESOLVING.value,
        ):
            raise P2PError("Trade is under dispute — resolve it via arbitration.")
        # A fiat-paid trade must not be unilaterally refunded — that would let a
        # buyer pay and a seller reclaim the crypto. Force the dispute path instead
        # of silently cancelling without a refund (and falsely reporting success).
        if (
            trade.source == P2PSource.NATIVE.value
            and trade.status == P2PTradeStatus.FIAT_SENT.value
        ):
            raise P2PError(
                "Buyer has marked fiat sent — resolve via dispute, not a unilateral refund."
            )
        if trade.source == P2PSource.NATIVE.value:
            if trade.status == P2PTradeStatus.LOCK_UNCONFIRMED.value:
                raise P2PError(
                    "The escrow lock for this trade is unconfirmed, so the crypto may "
                    f"already be in escrow. Run /p2psettle {trade_id} first."
                )
            if trade.status == P2PTradeStatus.ESCROW_LOCKED.value:
                seller_address = self._resolve_payout(
                    trade.seller_address, seller_address, "seller"
                )
                return await self._pay_out(trade, "refund", seller_address)
            cancellable = (P2PTradeStatus.INITIATED.value,)
        else:
            cancellable = (
                P2PTradeStatus.INITIATED.value,
                P2PTradeStatus.FIAT_PENDING.value,
                P2PTradeStatus.FIAT_SENT.value,
            )
        # Nothing is escrowed here, so there is nothing to refund.
        if not await self._transition(trade_id, cancellable, status=P2PTradeStatus.CANCELLED.value):
            raise P2PError(f"This trade can't be cancelled (status: {trade.status}).")
        return await self.get_trade(trade_id)

    async def open_dispute(self, *, trade_id: int, reason: str, opened_by: int) -> P2PTrade:
        """Open a dispute on a native trade whose escrow is locked.

        Only a party to the trade (taker or maker) may open it, and only while the
        crypto is escrowed (ESCROW_LOCKED / FIAT_SENT) and not yet released. Freezes
        the trade in DISPUTED so neither side can unilaterally release/refund — only
        an arbiter (``resolve_dispute``) can move the funds afterwards.
        """
        trade = await self.get_trade(trade_id)
        if trade.source != P2PSource.NATIVE.value:
            raise P2PError("Disputes apply to native escrow trades only.")
        # Fail closed: a dispute may only be opened by a party to the trade. A
        # missing opener is never allowed to freeze someone else's escrow.
        if opened_by is None or int(opened_by) not in {
            int(trade.taker_user_id or 0),
            int(trade.maker_user_id or 0),
        }:
            raise P2PError("Only a party to this trade can open a dispute.")
        # Anti-griefing: cap how many escrows one user can freeze at once.
        if await self._count_open_disputes(int(opened_by)) >= self.MAX_OPEN_DISPUTES_PER_USER:
            raise P2PError(
                "You have too many open disputes. Wait for the current ones to be "
                "resolved before opening another."
            )
        # Atomic freeze: only a locked, unreleased trade can enter DISPUTED, and only
        # once — this also races safely against a concurrent release/refund.
        if not await self._reserve_for_dispute(trade_id):
            raise P2PError(
                "This trade can't be disputed (not escrowed, already settled, or "
                "already disputed)."
            )
        return await self._update_trade(
            trade_id,
            dispute_reason=reason,
            disputed_at=datetime.utcnow(),
            disputed_by=opened_by,
        )

    async def resolve_dispute(
        self,
        *,
        trade_id: int,
        resolution: str,
        resolver_id: int,
        note: Optional[str] = None,
    ) -> P2PTrade:
        """Arbiter resolves a disputed trade by moving the escrow.

        ``resolution='release'`` awards the crypto to the buyer (buyer wins);
        ``'refund'`` returns it to the seller (seller wins). Reuses the recorded
        payout addresses + the trade's own chain, with an atomic guard so a dispute
        can't be resolved twice (double-spend).
        """
        if resolution not in ("release", "refund"):
            raise P2PError("Resolution must be 'release' or 'refund'.")
        trade = await self.get_trade(trade_id)
        if trade.source != P2PSource.NATIVE.value:
            raise P2PError("Disputes apply to native escrow trades only.")
        if trade.status != P2PTradeStatus.DISPUTED.value:
            raise P2PError("Trade is not under dispute.")
        if not trade.escrow_lock_tx:
            raise P2PError("Escrow was never locked for this trade — nothing to move.")

        # Resolve the destination BEFORE reserving, so a bad/missing address can't
        # consume the reservation. Recorded-authoritative, fail-closed.
        if resolution == "release":
            payout = self._resolve_payout(trade.buyer_address, None, "buyer")
        else:
            payout = self._resolve_payout(trade.seller_address, None, "seller")

        return await self._pay_out(
            trade,
            resolution,
            payout,
            dispute_resolution=resolution,
            resolved_by=resolver_id,
            resolved_at=datetime.utcnow(),
            resolution_note=note,
        )

    async def settle_from_chain(self, *, trade_id: int, admin_id: int) -> tuple[P2PTrade, str]:
        """Settle a held escrow transaction from what the chain says. Never pays.

        For a payout in RESOLVING: mined means COMPLETED or CANCELLED, by the
        recorded direction; reverted, or its nonce used by another transaction,
        means the payout can never happen and the trade goes back to DISPUTED for
        an arbiter. For a lock in LOCK_UNCONFIRMED: mined means ESCROW_LOCKED,
        otherwise CANCELLED, since no crypto was escrowed. Returns the trade and
        the outcome; ``"pending"`` leaves the trade unchanged.
        """
        trade = await self.get_trade(trade_id)
        is_lock = trade.status == P2PTradeStatus.LOCK_UNCONFIRMED.value
        if not is_lock and trade.status != P2PTradeStatus.RESOLVING.value:
            raise P2PError(f"Trade {trade_id} is not on hold (status: {trade.status}).")

        tx_hash = trade.escrow_lock_tx if is_lock else trade.escrow_release_tx
        if not tx_hash and trade.escrow_payout:
            # Claimed, but no signed transaction was ever recorded, and _record
            # must succeed before a broadcast. So nothing was sent, and once the
            # claim is gone nothing can be.
            outcome = "never_sent"
        elif not tx_hash or trade.escrow_tx_nonce is None or not trade.escrow_tx_from:
            raise P2PError(
                f"Trade {trade_id} has no complete record of its escrow transaction. "
                "Check the escrow wallet's transfers by hand."
            )
        else:
            outcome = await asyncio.to_thread(
                tx_outcome,
                trade.crypto_chain or self.escrow.chain,
                SignedTx(tx_hash, trade.escrow_tx_from, int(trade.escrow_tx_nonce)),
            )
        logger.info(
            "P2P trade %s settle by admin %s: tx %s is %s", trade_id, admin_id, tx_hash, outcome
        )
        if outcome == "pending":
            return trade, outcome

        if is_lock:
            landed = outcome == "success"
            status = P2PTradeStatus.ESCROW_LOCKED if landed else P2PTradeStatus.CANCELLED
            await self._transition(
                trade_id,
                (trade.status,),
                P2PTrade.escrow_lock_tx == tx_hash,
                status=status.value,
                error_message=None if landed else f"Escrow lock {tx_hash}: {outcome}",
            )
            return await self.get_trade(trade_id), outcome

        same_payout = (
            P2PTrade.escrow_release_tx == tx_hash
            if tx_hash
            else P2PTrade.escrow_release_tx.is_(None)
        )
        if outcome == "success":
            action = trade.escrow_payout
            return await self._finish_payout(trade_id, action, tx_hash, same_payout), outcome

        await self._transition(
            trade_id,
            (trade.status,),
            same_payout,
            status=P2PTradeStatus.DISPUTED.value,
            disputed_at=trade.disputed_at or datetime.utcnow(),
            dispute_reason=trade.dispute_reason
            or f"Escrow {trade.escrow_payout} did not go through",
            error_message=f"Escrow {trade.escrow_payout} {tx_hash}: {outcome}",
            dispute_resolution=None,
            resolved_by=None,
            resolved_at=None,
            resolution_note=None,
            **self._NO_PAYOUT,
        )
        return await self.get_trade(trade_id), outcome

    # ── Reads ────────────────────────────────────────────────────────────────

    async def _count_open_disputes(self, user_id: int) -> int:
        def _count() -> int:
            with get_session() as session:
                return (
                    session.query(P2PTrade)
                    .filter(
                        P2PTrade.disputed_by == user_id,
                        P2PTrade.status == P2PTradeStatus.DISPUTED.value,
                    )
                    .count()
                )

        return await run_in_db(_count)

    async def get_disputed_trades(self, *, limit: int = 50) -> list[P2PTrade]:
        """All native trades currently under dispute (arbiter queue)."""

        def _list() -> list[P2PTrade]:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(P2PTrade.status == P2PTradeStatus.DISPUTED.value)
                    .order_by(P2PTrade.disputed_at.asc())
                    .limit(limit)
                    .all()
                )
                for r in rows:
                    session.expunge(r)
                return rows

        return await run_in_db(_list)

    async def get_held_trades(self, *, limit: int = 15) -> list[P2PTrade]:
        """Native trades whose escrow transaction has no confirmed outcome yet."""

        def _list() -> list[P2PTrade]:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(
                        P2PTrade.status.in_(
                            [
                                P2PTradeStatus.RESOLVING.value,
                                P2PTradeStatus.LOCK_UNCONFIRMED.value,
                            ]
                        )
                    )
                    .order_by(P2PTrade.id.asc())
                    .limit(limit)
                    .all()
                )
                for r in rows:
                    session.expunge(r)
                return rows

        return await run_in_db(_list)

    async def get_trade(self, trade_id: int) -> P2PTrade:
        def _get() -> Optional[P2PTrade]:
            with get_session() as session:
                trade = session.query(P2PTrade).filter(P2PTrade.id == trade_id).first()
                if trade:
                    session.expunge(trade)
                return trade

        trade = await run_in_db(_get)
        if not trade:
            raise P2PError(f"Trade {trade_id} not found.")
        return trade

    async def get_user_trades(self, *, user_id: int, limit: int = 20) -> list[P2PTrade]:
        def _list() -> list[P2PTrade]:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(P2PTrade.taker_user_id == user_id)
                    .order_by(P2PTrade.created_at.desc())
                    .limit(limit)
                    .all()
                )
                for r in rows:
                    session.expunge(r)
                return rows

        return await run_in_db(_list)

    async def get_user_offers(self, *, user_id: int, limit: int = 20) -> list[P2POffer]:
        def _list() -> list[P2POffer]:
            with get_session() as session:
                rows = (
                    session.query(P2POffer)
                    .filter(P2POffer.maker_user_id == user_id)
                    .order_by(P2POffer.created_at.desc())
                    .limit(limit)
                    .all()
                )
                for r in rows:
                    session.expunge(r)
                return rows

        return await run_in_db(_list)

    async def _update_trade(self, trade_id: int, **fields) -> P2PTrade:
        def _update() -> Optional[P2PTrade]:
            with get_session() as session:
                trade = session.query(P2PTrade).filter(P2PTrade.id == trade_id).first()
                if not trade:
                    return None
                for k, v in fields.items():
                    setattr(trade, k, v)
                session.commit()
                session.refresh(trade)
                session.expunge(trade)
                return trade

        trade = await run_in_db(_update)
        if not trade:
            raise P2PError(f"Trade {trade_id} not found.")
        return trade

    async def _transition(self, trade_id: int, from_statuses: tuple, *where, **fields) -> bool:
        """Compare-and-set: update a trade only while it is in one of these states.

        One guarded UPDATE, so of several concurrent callers exactly one wins.
        """

        def _update() -> bool:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(P2PTrade.id == trade_id, P2PTrade.status.in_(from_statuses), *where)
                    .update(
                        {getattr(P2PTrade, k): v for k, v in fields.items()},
                        synchronize_session=False,
                    )
                )
                session.commit()
                return rows > 0

        return await run_in_db(_update)

    async def _claim_payout(self, trade_id: int, from_status: str, action: str, **fields) -> bool:
        """Atomically claim an escrowed trade for one payout (→ RESOLVING).

        RESOLVING is a source state for nothing but this payout and
        settle_from_chain, so concurrent or repeated release, refund and resolve
        calls contend on one row UPDATE and exactly one goes on to send. Requires
        the escrow to be locked and no payout recorded.
        """
        return await self._transition(
            trade_id,
            (from_status,),
            P2PTrade.source == P2PSource.NATIVE.value,
            P2PTrade.escrow_lock_tx.isnot(None),
            P2PTrade.escrow_release_tx.is_(None),
            status=P2PTradeStatus.RESOLVING.value,
            escrow_payout=action,
            **fields,
        )

    async def _reserve_for_dispute(self, trade_id: int) -> bool:
        """Atomically freeze a locked, unreleased native trade into DISPUTED.

        Compare-and-set from ESCROW_LOCKED/FIAT_SENT → DISPUTED (release_tx NULL),
        so opening a dispute can't race a concurrent release/refund and a trade
        can't be disputed twice. Returns True iff this caller won the freeze.
        """

        def _reserve() -> bool:
            with get_session() as session:
                rows = (
                    session.query(P2PTrade)
                    .filter(
                        P2PTrade.id == trade_id,
                        P2PTrade.source == P2PSource.NATIVE.value,
                        P2PTrade.escrow_lock_tx.isnot(None),
                        P2PTrade.escrow_release_tx.is_(None),
                        P2PTrade.status.in_(
                            [
                                P2PTradeStatus.ESCROW_LOCKED.value,
                                P2PTradeStatus.FIAT_SENT.value,
                            ]
                        ),
                    )
                    .update(
                        {P2PTrade.status: P2PTradeStatus.DISPUTED.value},
                        synchronize_session=False,
                    )
                )
                session.commit()
                return rows > 0

        return await run_in_db(_reserve)


# Module-level singleton (mirrors order_service / swap_engine convention).
p2p_service = P2PService()
