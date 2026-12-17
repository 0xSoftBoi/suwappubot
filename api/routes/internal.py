"""
Internal API routes for cross-service communication.

Authenticated via INTERNAL_API_KEY (shared secret between Python and TS services).
"""

import hashlib
import hmac
import logging
from fastapi import APIRouter, HTTPException, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError

from typing import Any, Dict, List, Optional, Union

from bot.config.settings import settings
from bot.services.wallet import WalletService
from bot.services.x402_service import x402_service
from bot.services.x402_protocol import payload_payer, to_caip2
from bot.models.user import Wallet
from database.db import get_session

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/internal", tags=["internal"])

wallet_service = WalletService()


class SignTransactionRequest(BaseModel):
    wallet_id: int
    # Required: the caller (TS API) MUST assert which user owns this wallet so we
    # can enforce ownership before signing. The api-ts caller sends this field.
    user_id: int
    unsigned_transaction: dict
    chain_type: str = "evm"


class SignTransactionResponse(BaseModel):
    signed_transaction: str
    used_fallback: bool = False


def _verify_internal_key(x_internal_key: str = Header(None)):
    import os

    # Accept ONLY a dedicated internal secret. The agent_api_key (shared with
    # external AI agents) must NEVER unlock internal signing — falling back to it
    # let any agent key authenticate to /internal/sign-transaction. If no internal
    # secret is configured, fail closed (503) rather than open.
    expected = os.environ.get("INTERNAL_API_KEY") or getattr(settings, "internal_api_key", None)
    if not expected:
        raise HTTPException(status_code=503, detail="internal signing not configured")
    if not x_internal_key or not hmac.compare_digest(str(x_internal_key), str(expected)):
        raise HTTPException(status_code=401, detail="Invalid internal API key")


@router.post("/sign-transaction", response_model=SignTransactionResponse)
async def sign_transaction(
    request: SignTransactionRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """
    Sign a transaction using a wallet's backup key.

    Used by the TS API when Turnkey is unavailable and it needs to delegate
    signing to the Python service (which has KMS access for backup keys).
    """
    _verify_internal_key(x_internal_key)

    with get_session() as session:
        wallet = session.query(Wallet).filter(Wallet.id == request.wallet_id).first()
        if not wallet:
            raise HTTPException(status_code=404, detail="Wallet not found")

        # Session-key wallets (inactive, "session_*") are only ever used by the
        # swap engine's session-execution path; never sign for them here.
        if not wallet.is_active or (wallet.name or "").startswith("session_"):
            logger.warning("Internal sign refused for session/inactive wallet %s", wallet.id)
            raise HTTPException(status_code=403, detail="Wallet is not signable via this route")

        # Ownership enforcement: the caller must prove the wallet belongs to the
        # user it claims to act for. Without this, possession of the internal key
        # let the caller sign a transaction for ANY wallet_id.
        if wallet.user_id != request.user_id:
            logger.warning(
                "Internal sign ownership mismatch: wallet %s belongs to user %s, "
                "request claimed user %s",
                request.wallet_id,
                wallet.user_id,
                request.user_id,
            )
            raise HTTPException(status_code=403, detail="Wallet does not belong to user")

        try:
            if request.chain_type == "evm":
                signed = await wallet_service.sign_evm_transaction(
                    wallet, request.unsigned_transaction
                )
            elif request.chain_type == "solana":
                tx_bytes = bytes.fromhex(request.unsigned_transaction.get("hex", ""))
                signed_bytes = await wallet_service.sign_solana_transaction(wallet, tx_bytes)
                signed = signed_bytes.hex()
            else:
                raise HTTPException(
                    status_code=400, detail=f"Unsupported chain type: {request.chain_type}"
                )

            # Check if fallback was used
            from bot.services.turnkey_fallback import get_circuit_breaker

            used_fallback = get_circuit_breaker().is_open

            return SignTransactionResponse(
                signed_transaction=signed,
                used_fallback=used_fallback,
            )

        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            logger.error(f"Internal signing failed for wallet {request.wallet_id}: {e}")
            raise HTTPException(status_code=500, detail="Signing failed") from e


# ─── Tempo TIP-20 metadata ─────────────────────────────────


class TIP20InfoResponse(BaseModel):
    address: str
    name: str
    symbol: str
    decimals: int
    currency_code: str  # ISO-4217 (e.g. "USD") — empty for plain ERC-20s
    compliance_policy: Optional[str] = None
    is_tip20: bool


@router.get("/tempo/tip20/{token_address}", response_model=TIP20InfoResponse)
async def tempo_tip20_info(
    token_address: str,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Return TIP-20 metadata (currency code, compliance policy, is_tip20) for a
    Tempo token. Lets api-ts / the bot surface native TIP-20 details on demand
    without an on-chain call on every balance render.
    """
    _verify_internal_key(x_internal_key)

    from bot.services.tempo_tip20 import tempo_tip20

    try:
        info = await tempo_tip20.get_tip20_info(token_address)
    except Exception as e:
        logger.warning(f"TIP-20 info fetch failed for {token_address}: {e}")
        raise HTTPException(status_code=502, detail="TIP-20 info unavailable") from e

    return TIP20InfoResponse(
        address=info.address,
        name=info.name,
        symbol=info.symbol,
        decimals=info.decimals,
        currency_code=info.currency_code,
        compliance_policy=info.compliance_policy,
        is_tip20=info.is_tip20,
    )


# ─── x402 Payment Verification ─────────────────────────────


class VerifyPaymentRequest(BaseModel):
    """Contract with api-ts ``lib/x402Verify.ts``. ADDITIVE ONLY.

    Legacy shape (unchanged): ``tx_hash`` + short ``chain`` ("base", "tempo").
    x402 v2 additions: ``chain`` may be a CAIP-2 id ("eip155:8453"), and a signed
    ``payment_payload`` (PAYMENT-SIGNATURE value: base64 or JSON) may be sent
    instead of ``tx_hash`` — it is verified AND settled via the facilitator.
    """

    tx_hash: Optional[str] = None
    payment_payload: Optional[Union[str, Dict[str, Any]]] = None
    chain: str = "tempo"
    expected_amount: str
    expected_token: str = "pathUSD"
    expected_recipient: str
    # REQUIRED with payment_payload: the EVM wallets bound to the authenticated
    # principal. The signer is checked against these BEFORE settlement, because
    # settling moves funds — an intercepted payload submitted under another
    # account must be refused while that is still free.
    expected_payers: Optional[List[str]] = None


class VerifyPaymentResponse(BaseModel):
    verified: bool
    error: Optional[str] = None
    # On-chain payer (tx `from`). SECURITY: the TS caller MUST assert this maps to
    # a wallet bound to the authenticated agent/user (sender-spoof defense) before
    # crediting. May be None if the tx could not be resolved.
    sender: Optional[str] = None
    # Additive (v2). `tx_hash` is the settlement tx for the signed-payload path
    # (echo of the input otherwise) — the replay-ledger key. `chain` is the
    # canonical short name to consume under, so "eip155:8453" and "base" never
    # key the same tx twice. `network` is the CAIP-2 id.
    tx_hash: Optional[str] = None
    chain: Optional[str] = None
    network: Optional[str] = None


@router.post("/x402/verify", response_model=VerifyPaymentResponse)
async def verify_x402_payment(
    request: VerifyPaymentRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """
    Verify an on-chain payment for MPP/x402 402 flow.

    Called by the TS API mppAuth middleware to confirm that a payment
    transaction matches the expected amount, token, and recipient. Accepts
    either a ``tx_hash`` (legacy) or a signed x402 v2/v1 ``payment_payload``.
    """
    _verify_internal_key(x_internal_key)

    has_tx = bool(request.tx_hash and request.tx_hash.strip())
    has_payload = request.payment_payload not in (None, "", {})

    # SECURITY (replay): api-ts consumes (chain, tx_hash) under the chain string
    # it SENT. Accepting CAIP-2 aliases here would let one tx be redeemed once as
    # "base" and again as "eip155:8453" — on BOTH paths, since a payload's
    # settlement tx is an ordinary Transfer that also passes the tx_hash path.
    # Until every api-ts consumer keys on the canonical `chain` returned below,
    # this endpoint takes short names only. (CAIP-2 is accepted inside
    # payloads and by the bot-side service, whose ledger normalizes.)
    chain = (request.chain or "").strip().lower()
    if chain not in x402_service.payment_tokens:
        return VerifyPaymentResponse(
            verified=False,
            error=f"Unsupported chain: {request.chain} (use the short name, e.g. 'base')",
        )
    network = to_caip2(chain)
    if has_tx == has_payload:
        return VerifyPaymentResponse(
            verified=False,
            error="Provide exactly one of tx_hash or payment_payload",
            chain=chain,
            network=network,
        )

    # Resolve token address from symbol (case-insensitive). Unknown/unlisted
    # token: refuse. Passing an empty address through made
    # _verify_transaction_on_chain treat it as a *native* transfer. Listed
    # native coins map to the zero address and still verify as native.
    token_address = x402_service.resolve_payment_token(chain, request.expected_token)
    if not token_address:
        return VerifyPaymentResponse(
            verified=False,
            error=f"Unsupported payment token {request.expected_token!r} on {request.chain}",
            chain=chain,
            network=network,
        )

    try:
        amount = float(request.expected_amount)
        if not amount > 0:
            raise ValueError
    except (ValueError, TypeError):
        return VerifyPaymentResponse(
            verified=False,
            error=f"Invalid amount: {request.expected_amount}",
            chain=chain,
            network=network,
        )

    try:
        if has_payload:
            signer = payload_payer(request.payment_payload)
            bound = [w.lower() for w in (request.expected_payers or []) if isinstance(w, str)]
            if not signer or signer.lower() not in bound:
                return VerifyPaymentResponse(
                    verified=False,
                    error="Payment signer is not a wallet bound to this account",
                    sender=signer,
                    chain=chain,
                    network=network,
                )
            success, message, sender, tx_hash = await x402_service.settle_signed_payment(
                request.payment_payload,
                chain=chain,
                expected_amount=request.expected_amount,
                token_address=token_address,
                expected_recipient=request.expected_recipient,
            )
        else:
            tx_hash = request.tx_hash
            success, message, sender = await x402_service._verify_transaction_on_chain(
                tx_hash=tx_hash,
                chain=chain,
                expected_recipient=request.expected_recipient,
                expected_amount=amount,
                token_address=token_address,
            )

        return VerifyPaymentResponse(
            verified=success,
            error=message if not success else None,
            sender=sender,
            tx_hash=tx_hash,
            chain=chain,
            network=network,
        )
    except Exception as e:
        logger.error(f"x402 verification error: {e}")
        return VerifyPaymentResponse(
            verified=False,
            error=f"Verification error: {str(e)}",
            chain=chain,
            network=network,
        )


# ─── Agent Wallet Provisioning ─────────────────────────────


class AgentProvisionRequest(BaseModel):
    agent_uuid: str
    chain_type: str = "evm"
    # The Turnkey wallet api-ts already created for this agent. The agent is
    # shown (and funds) this address, so it is the one we must sign with.
    turnkey_wallet_id: str
    turnkey_sub_org_id: str
    address: str


def _agent_telegram_id(agent_uuid: str) -> int:
    """Stable synthetic telegram_id for an agent's User row.

    Derived from sha256 (Python's hash() is salted per process, which made every
    restart provision a fresh User). Negative so it can never collide with a real
    Telegram user id, which are always positive.
    """
    digest = hashlib.sha256(agent_uuid.encode()).digest()
    return -(int.from_bytes(digest[:7], "big") + 1)


@router.post("/agent/provision-wallet")
async def provision_agent_wallet(
    request: AgentProvisionRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Register an agent's api-ts-created Turnkey wallet for swap execution.

    Idempotent per Turnkey wallet. Does not create a new key: the Python signer
    uses the same Turnkey sub-org/address the agent sees, which requires
    python-api and api-ts to share the Turnkey API keypair (the sub-org root user).
    """
    _verify_internal_key(x_internal_key)

    try:
        from bot.models.user import User

        agent_tg_id = _agent_telegram_id(request.agent_uuid)
        name = f"agent_{request.agent_uuid[:8]}"

        # Concurrent calls for one agent race on the unique telegram_id: the loser
        # gets IntegrityError, so re-read the winner's row instead of 500ing.
        try:
            with get_session() as session:
                user = session.query(User).filter(User.telegram_id == agent_tg_id).first()
                if not user:
                    user = User(telegram_id=agent_tg_id, username=name, first_name="Agent")
                    from bot.services.attribution import record_first_touch

                    record_first_touch(user, surface="agent_api", source="agent_backing")
                    session.add(user)
                    session.flush()
                    logger.info(f"Created agent user: id={user.id}, telegram_id={agent_tg_id}")
                user_id = user.id
        except IntegrityError:
            with get_session() as session:
                user_id = session.query(User.id).filter(User.telegram_id == agent_tg_id).scalar()
            if user_id is None:
                raise

        with get_session() as session:

            wallet = (
                session.query(Wallet)
                .filter(
                    Wallet.user_id == user_id,
                    Wallet.turnkey_wallet_id == request.turnkey_wallet_id,
                )
                .first()
            )
            if not wallet:
                wallet = Wallet(
                    user_id=user_id,
                    address=request.address,
                    encrypted_private_key="turnkey_managed",
                    encryption_scheme="turnkey",
                    wallet_provider="turnkey",
                    turnkey_sub_org_id=request.turnkey_sub_org_id,
                    turnkey_wallet_id=request.turnkey_wallet_id,
                    chain_type=request.chain_type,
                    name=name,
                    is_default=False,
                )
                session.add(wallet)
                session.flush()
            wallet_id, address = wallet.id, wallet.address

        logger.info(
            f"Provisioned wallet for agent {request.agent_uuid[:8]}: user_id={user_id}, wallet_id={wallet_id}"
        )

        return {
            "internal_user_id": user_id,
            "internal_wallet_id": wallet_id,
            "address": address,
        }

    except Exception as e:
        logger.error(f"Agent provision failed: {e}")
        raise HTTPException(status_code=500, detail=str(e)) from e


class AgentSessionWalletRequest(BaseModel):
    user_id: int  # the agent's synthetic internal user id
    agent_id: int


@router.post("/agent/session-wallet")
async def create_agent_session_wallet(
    request: AgentSessionWalletRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Create a NEW local EVM session-key wallet for an agent's internal user.

    The key is encrypted by WalletService.save_wallet (default envelope scheme)
    and is never returned or logged. The row is created is_active=False,
    is_default=False, name "session_<agent_id>_<hex>": every selection path
    (get_default_wallet, get_user_wallets, balance scans) filters is_active, and
    execute-swap ownership binds on name == agent_<uuid8> + provider turnkey, so
    this wallet can never become the agent's primary wallet. It is still loadable
    BY ID for signing (the session-execution path does exactly that).
    """
    _verify_internal_key(x_internal_key)
    import secrets

    from bot.models.user import User

    with get_session() as session:
        user = session.get(User, request.user_id)
        is_agent_user = (
            user is not None
            and user.telegram_id is not None
            and user.telegram_id < 0
            and (user.username or "").startswith("agent_")
        )
    if not is_agent_user:
        raise HTTPException(status_code=403, detail="user is not an agent user")

    # Idempotent per agent: a session wallet that no delegation row references
    # (a setup attempt that failed before anything was signed for it) is reused,
    # so retries do not pile up orphan keys. A wallet that any delegation row
    # has ever referenced is never handed out again.
    from bot.models.agent_session_delegation import AgentSessionDelegation

    with get_session() as session:
        used_ids = {
            row[0]
            for row in session.query(AgentSessionDelegation.session_wallet_id)
            .filter(AgentSessionDelegation.agent_id == request.agent_id)
            .all()
        }
        candidates = (
            session.query(Wallet)
            .filter(
                Wallet.user_id == request.user_id,
                Wallet.is_active.is_(False),
                Wallet.wallet_provider == "local",
                Wallet.name.startswith(f"session_{int(request.agent_id)}_", autoescape=True),
            )
            .order_by(Wallet.id.asc())
            .all()
        )
        for w in candidates:
            if w.id not in used_ids:
                return {"wallet_id": w.id, "address": w.address}

    try:
        address, pk = wallet_service.create_evm_wallet()
        created = wallet_service.save_wallet(
            user_id=request.user_id,
            address=address,
            private_key=pk,
            chain_type="evm",
            name=f"session_{request.agent_id}_{secrets.token_hex(4)}",
            is_default=False,
            is_active=False,
        )
        wallet_id = created.id
        pk = None  # noqa: F841
    except Exception as e:
        logger.error(f"Session wallet creation failed for agent {request.agent_id}: {type(e)}")
        raise HTTPException(status_code=500, detail="session wallet creation failed") from e

    logger.info(f"Created session wallet {wallet_id} for agent {request.agent_id}")
    return {"wallet_id": wallet_id, "address": address}


# ─── Agent Swap Execution ─────────────────────────────


class AgentSwapRequest(BaseModel):
    agent_id: int
    agent_uuid: str
    wallet_address: str
    internal_user_id: int
    internal_wallet_id: int
    chain_type: str = "evm"
    idempotency_key: Optional[str] = None
    quote_data: Dict[str, Any]
    # Session-key execution (see SwapEngine._load_session_context). Optional:
    # absent => behaviour unchanged.
    session_execution: Optional[Dict[str, Any]] = None


def _normalize_chain(value) -> str:
    """Canonical chain name for a quote chain field.

    api-ts sends LI.FI's chain key or, when absent, the numeric chain id as a
    string ("8453"). The swap engine only understands names ("base"): an
    unresolved chain read the balance as 0 and rejected every managed swap.
    """
    from bot.config.chains import get_chain_by_id, get_chain_by_name

    raw = str(value or "").strip()
    chain = get_chain_by_name(raw) if raw else None
    if chain is None and raw.isdigit():
        chain = get_chain_by_id(int(raw))
    if chain is None:
        raise HTTPException(status_code=400, detail=f"Unsupported chain: {raw or '(missing)'}")
    return chain.name


def _verify_agent_owns_wallet(request: "AgentSwapRequest") -> None:
    """Reject internal IDs that weren't provisioned for this agent.

    The IDs come from agent metadata on the TS side; don't let a metadata bug
    there turn into signing with someone else's custodial wallet. Binds on the
    rows /agent/provision-wallet creates (user + wallet named agent_<uuid8>).
    """
    from bot.models.user import User

    expected = f"agent_{request.agent_uuid[:8]}"
    with get_session() as session:
        wallet = session.get(Wallet, request.internal_wallet_id)
        user = session.get(User, request.internal_user_id)
        owned = (
            wallet is not None
            and user is not None
            and wallet.user_id == user.id
            and wallet.name == expected
            and user.username == expected
            # username is only a 32-bit uuid prefix; bind on the full uuid too.
            and user.telegram_id == _agent_telegram_id(request.agent_uuid)
            and wallet.wallet_provider == "turnkey"
            and (wallet.address or "").lower() == request.wallet_address.lower()
        )
    if not owned:
        logger.warning(
            f"execute-swap ownership mismatch: agent {request.agent_uuid[:8]} "
            f"user_id={request.internal_user_id} wallet_id={request.internal_wallet_id}"
        )
        raise HTTPException(status_code=403, detail="Wallet not provisioned for this agent")


@router.post("/agent/execute-swap")
async def execute_agent_swap(
    request: AgentSwapRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Execute a swap using the full Python swap pipeline. Called by TS API."""
    _verify_internal_key(x_internal_key)
    _verify_agent_owns_wallet(request)
    if request.session_execution is not None and not settings.agent_session_execution_enabled:
        raise HTTPException(status_code=400, detail="session execution disabled")

    try:
        # There is no module-level swap_engine instance; importing one raised
        # ImportError, so every managed-wallet /swap/execute failed with 400.
        from bot.services.swap_engine import SwapEngine, SwapQuote
        from bot.services.fee_service import fee_service
        from datetime import datetime, timezone

        qd = request.quote_data
        from_chain = _normalize_chain(qd.get("from_chain"))
        to_chain = _normalize_chain(qd.get("to_chain"))

        # Carry the platform fee onto the rehydrated quote so EVM execution
        # re-fetches the swap tx WITH the fee param (agent/webapp swaps were
        # previously dropping it → collecting $0). Use the value the caller sent;
        # fall back to the default rate so collection still happens. On-chain
        # collection stays gated per-provider on a configured collector.
        quote = SwapQuote(
            provider=qd.get("provider", "lifi"),
            from_chain=from_chain,
            to_chain=to_chain,
            from_token=str(qd.get("from_token", "")),
            to_token=str(qd.get("to_token", "")),
            from_amount=str(qd.get("from_amount", "0")),
            from_amount_human=float(qd.get("from_amount_human", 0)),
            to_amount=str(qd.get("to_amount", "0")),
            to_amount_human=float(qd.get("to_amount_human", 0)),
            to_amount_min=str(qd.get("to_amount_min", qd.get("to_amount", "0"))),
            gas_cost_usd=float(qd.get("gas_cost_usd", 0)),
            fee_cost_usd=float(qd.get("fee_cost_usd", 0)),
            total_cost_usd=float(qd.get("total_cost_usd", 0)),
            estimated_time=int(qd.get("estimated_time", 60)),
            price_impact=float(qd.get("price_impact", 0)),
            exchange_rate=float(qd.get("exchange_rate", 0)),
            raw_quote=qd.get("raw_quote", {}),
            timestamp=datetime.now(timezone.utc),  # engine compares against aware UTC
            platform_fee_bps=qd.get("platform_fee_bps") or fee_service.get_fee_bps(),
        )

        logger.info(
            f"Executing swap for agent {request.agent_uuid[:8]}: {quote.from_amount} {quote.from_token} → {quote.to_token}"
        )

        swap_tx = await SwapEngine().execute_swap(
            quote=quote,
            wallet_id=request.internal_wallet_id,
            user_id=request.internal_user_id,
            idempotency_key=request.idempotency_key,
            agent_id=request.agent_id,
            agent_uuid=request.agent_uuid,
            session_execution=request.session_execution,
        )

        logger.info(
            f"Swap executed: id={swap_tx.id}, status={swap_tx.status}, tx_hash={swap_tx.tx_hash}"
        )

        return {
            "swap_id": swap_tx.id,
            "tx_hash": swap_tx.tx_hash,
            "status": swap_tx.status,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Agent swap execution failed: {e}")
        # Outcome-unknown broadcast (tx may be live): 502 so api-ts keeps the
        # charge for reconciliation instead of refunding on a 4xx.
        from bot.utils.exceptions import SwapBroadcastUnknown

        seen: set[int] = set()
        cur: Optional[BaseException] = e
        while cur is not None and id(cur) not in seen:
            seen.add(id(cur))
            if isinstance(cur, SwapBroadcastUnknown):
                return JSONResponse(
                    status_code=502,
                    content={
                        "outcome": "unknown",
                        "tx_hash": cur.tx_hash,
                        "detail": "Swap broadcast outcome unknown; reconcile by tx_hash.",
                    },
                )
            cur = cur.__cause__ or cur.__context__
        raise HTTPException(status_code=400, detail=str(e)) from e


# ─── Internal Wallet Provisioning ─────────────────────────────


class ProvisionInternalWalletRequest(BaseModel):
    label: str
    chain_type: str = "evm"
    purpose: Optional[str] = None
    owner: Optional[str] = None
    ttl_days: Optional[int] = 30


class ProvisionInternalWalletResponse(BaseModel):
    name: str
    address: str
    chain_type: str
    created: bool


class RetireInternalWalletRequest(BaseModel):
    label: str
    reason: str
    retired_by: Optional[str] = None
    force: bool = False


@router.post("/provision-internal-wallet", response_model=ProvisionInternalWalletResponse)
async def provision_internal_wallet(
    request: ProvisionInternalWalletRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Provision an internal (non-operational) wallet for testing and deployments.

    Internal wallets are namespaced under 'internal/' and have both is_deposit_wallet
    and is_gas_payer flags set to False, preventing them from participating in
    operational flows (swap routing, gas payment, deposit cycles).
    """
    _verify_internal_key(x_internal_key)

    try:
        from bot.services.hot_wallet import hot_wallet_service

        wallet, created = await hot_wallet_service.provision_internal_wallet(
            label=request.label,
            chain_type=request.chain_type,
            purpose=request.purpose,
            owner=request.owner,
            ttl_days=request.ttl_days,
        )

        logger.info(
            f"{'Provisioned' if created else 'Reused'} internal wallet: "
            f"name={wallet.name}, address={wallet.address}, chain={wallet.chain_type}"
        )

        return ProvisionInternalWalletResponse(
            name=wallet.name,
            address=wallet.address,
            chain_type=wallet.chain_type,
            created=created,
        )

    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Internal wallet provision failed: {e}")
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/retire-internal-wallet")
async def retire_internal_wallet(
    request: RetireInternalWalletRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Decommission an internal wallet. Refuses if it still holds funds.

    Returns retired=False with the balances found rather than raising, so an
    automated caller can sweep and retry instead of treating it as an error.
    """
    _verify_internal_key(x_internal_key)

    try:
        from bot.services.hot_wallet import hot_wallet_service

        return await hot_wallet_service.retire_internal_wallet(
            label_or_name=request.label,
            reason=request.reason,
            retired_by=request.retired_by,
            force=request.force,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Internal wallet retire failed: {e}")
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.get("/internal-wallets")
async def audit_internal_wallets(
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Roster + balances: what is live, what is expired, what still holds funds."""
    _verify_internal_key(x_internal_key)

    try:
        from bot.services.hot_wallet import hot_wallet_service

        return await hot_wallet_service.audit_internal_wallets()
    except Exception as e:
        logger.error(f"Internal wallet audit failed: {e}")
        raise HTTPException(status_code=500, detail=str(e)) from e


class TokenSecurityRequest(BaseModel):
    chain: str
    token_address: str


class TokenSecurityResponse(BaseModel):
    """
    Token-security verdict for the autopilot's `security_scan_present` gate.

    Every field is optional and only set when we actually determined it. The
    caller treats a missing field as "unknown" and refuses the trade rather than
    assuming safe, so reporting a value we did not measure would be worse than
    reporting nothing.
    """

    chain: str
    token_address: str
    is_honeypot: Optional[bool] = None
    buy_tax_bps: Optional[int] = None
    sell_tax_bps: Optional[int] = None
    top_holder_pct: Optional[float] = None
    # Supply sitting in contracts (pools, vesting, bridges). Reported separately
    # from wallet concentration on purpose — a deep pool is not a whale.
    contract_held_pct: Optional[float] = None
    lp_locked: Optional[bool] = None
    mintable: Optional[bool] = None
    freezable: Optional[bool] = None
    verified: Optional[bool] = None
    flags: list = []
    sources: list = []


@router.post("/token-security", response_model=TokenSecurityResponse)
async def token_security(
    request: TokenSecurityRequest,
    x_internal_key: str = Header(None, alias="X-Internal-Key"),
):
    """Run the token-security stack for one token. Called by the api-ts autopilot."""
    _verify_internal_key(x_internal_key)

    chain = (request.chain or "").lower().strip()
    token = (request.token_address or "").strip()
    if not chain or not token:
        raise HTTPException(status_code=400, detail="chain and token_address are required")

    out = TokenSecurityResponse(chain=chain, token_address=token)
    sources = []
    flags = []

    # Holder concentration, deployer history and cluster/bundle flags — both stacks.
    try:
        from bot.services.token_intel.intel_service import token_intel_service

        # quick=True: the gate needs holder distribution and token info, not the
        # deployer-history walk that makes a full report take tens of seconds.
        report = await token_intel_service.analyze(token, chain, quick=True)
        if report.top10_pct is not None:
            out.top_holder_pct = float(report.top10_pct)
        if getattr(report, "contract_held_pct", None) is not None:
            out.contract_held_pct = float(report.contract_held_pct)
        if chain == "solana" and report.mint_authority is not None:
            # A live mint authority means supply can still be inflated.
            out.mintable = bool(report.mint_authority)
        flags.extend(report.flags or [])
        sources.append("token_intel")
    except Exception as e:
        logger.warning("token-security: intel failed for %s/%s: %s", chain, token, e)

    # Buy/sell simulation is Solana-only today (Jupiter round-trip). On EVM we
    # leave the tax fields unset rather than guessing.
    if chain == "solana":
        try:
            from bot.services.token_security.honeypot_detector import HoneypotDetector

            result = await HoneypotDetector().quick_check(token)
            out.is_honeypot = bool(result.is_honeypot)
            if result.buy_tax is not None:
                out.buy_tax_bps = int(round(float(result.buy_tax) * 100))
            if result.sell_tax is not None:
                out.sell_tax_bps = int(round(float(result.sell_tax) * 100))
            if result.reason is not None:
                flags.append(str(result.reason.value))
            sources.append("honeypot_detector")
        except Exception as e:
            logger.warning("token-security: honeypot check failed for %s: %s", token, e)

    out.flags = sorted(set(flags))
    out.sources = sources
    return out
