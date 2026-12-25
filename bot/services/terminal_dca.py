"""Recurring buys created and resumed from the terminal. MONEY-PATH.

A plan spends by itself, so everything a person would normally check at the
swap ticket is checked here before one may start: the feature flag, the wallet,
the tokens, the size, and the user's spending limits. Execution stays in
bot/services/orders.py, where SwapEngine enforces the same limits on every buy.

Amounts are Decimal here and base-unit integers in ``dca_orders``, which is the
unit the executor reads.
"""

import logging
import re
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional

from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from bot.config.chains import get_chain_by_name
from bot.config.protocols import is_gated_token
from bot.config.settings import settings
from bot.config.tokens import TOKENS, get_token_address, get_token_decimals
from bot.models.advanced import DCAOrder, DCAPlanDetail, DCAStatus
from bot.models.user import User, Wallet

logger = logging.getLogger(__name__)

FREQUENCY_HOURS = {"hourly": 1, "daily": 24, "weekly": 168, "monthly": 720}

# Only tokens the price service pins to $1. Every size and limit here is in
# dollars, and SwapEngine skips its spending limit when a token has no price.
FUNDING_TOKENS = ("USDC", "USDT", "DAI")
PLAN_CHAINS = ("base", "arbitrum", "optimism", "polygon", "bsc", "ethereum")

MIN_BUY = Decimal("5")
MAX_BUY = Decimal("1000")
MIN_BUYS = 2
MAX_BUYS = 365
MAX_PLAN_TOTAL = Decimal("25000")
MAX_OPEN_PLANS = 10

OPEN_STATUSES = (DCAStatus.ACTIVE.value, DCAStatus.PAUSED.value)

_AMOUNT_RE = re.compile(r"[0-9]{1,7}(\.[0-9]{1,18})?")
_KEY_RE = re.compile(r"[A-Za-z0-9_-]{8,128}")

DISABLED_MESSAGE = "New recurring buys are turned off right now."


class DCAPlanError(Exception):
    """A plan was refused. ``message`` is safe to show to the user."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def is_enabled() -> bool:
    return bool(getattr(settings, "terminal_dca_enabled", False))


def buyable_tokens(chain: str) -> List[Dict[str, str]]:
    """Tokens a plan may buy on ``chain``: resolvable, not a dollar token, not gated."""
    return [
        {"symbol": symbol, "name": token.name}
        for symbol, token in TOKENS.items()
        if not token.is_stablecoin
        and get_token_address(symbol, chain)
        and not is_gated_token(symbol, chain)
    ]


def funding_tokens(chain: str) -> List[str]:
    return [symbol for symbol in FUNDING_TOKENS if get_token_address(symbol, chain)]


def plan_wallet(db: Session, user_id: int) -> Optional[Wallet]:
    """The EVM wallet the server can sign for, preferring the user's default."""
    wallets = (
        db.query(Wallet)
        .filter(
            Wallet.user_id == user_id,
            Wallet.is_active == True,  # noqa: E712
            Wallet.chain_type == "evm",
        )
        .order_by(Wallet.is_default.desc(), Wallet.id.asc())
        .all()
    )
    return next((wallet for wallet in wallets if wallet.can_server_sign), None)


def config(db: Session, user_id: int) -> Dict[str, Any]:
    """What the create form may offer. The client reads the flag from here."""
    wallet = plan_wallet(db, user_id)
    chains = []
    for name in PLAN_CHAINS:
        chain = get_chain_by_name(name)
        chains.append(
            {
                "id": name,
                "name": chain.display_name if chain else name,
                "nativeToken": chain.native_token if chain else None,
                "fundingTokens": funding_tokens(name),
                "tokens": buyable_tokens(name),
            }
        )
    return {
        "enabled": is_enabled(),
        "walletAddress": wallet.address if wallet else None,
        "chains": chains,
        "frequencies": [
            {"id": name, "intervalHours": hours} for name, hours in FREQUENCY_HOURS.items()
        ],
        "limits": {
            "minPerBuy": str(MIN_BUY),
            "maxPerBuy": str(MAX_BUY),
            "minBuys": MIN_BUYS,
            "maxBuys": MAX_BUYS,
            "maxTotal": str(MAX_PLAN_TOTAL),
            "maxOpenPlans": MAX_OPEN_PLANS,
        },
    }


def parse_amount(text: str) -> Decimal:
    """A plain positive decimal. No exponent, sign, NaN or infinity gets through."""
    cleaned = (text or "").strip()
    if not _AMOUNT_RE.fullmatch(cleaned):
        raise DCAPlanError("Enter the amount per buy as a number, like 25 or 25.50")
    return Decimal(cleaned)


def to_base_units(amount: Decimal, decimals: int, symbol: str) -> int:
    """Exact conversion; refuses an amount the token cannot represent."""
    scaled = amount * (Decimal(10) ** decimals)
    if scaled != scaled.to_integral_value():
        raise DCAPlanError(f"{symbol} amounts can have at most {decimals} decimals")
    return int(scaled)


def from_base_units(raw: Any, symbol: str, chain: str) -> Optional[str]:
    """Token amount as text, or None when the stored value is not base units."""
    if raw is None or not re.fullmatch(r"[0-9]{1,78}", str(raw)):
        return None
    value = Decimal(int(raw)).scaleb(-get_token_decimals(symbol, chain))
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _daily_spend(amount: Decimal, buys: int, interval_hours: int) -> Decimal:
    """The most a plan can spend in any 24 hours."""
    per_day = max(1, 24 // max(1, interval_hours))
    return amount * min(per_day, buys)


def _check_limits(
    db: Session,
    user_id: int,
    amount: Decimal,
    buys: int,
    interval_hours: int,
    exclude_order_id: Optional[int] = None,
) -> None:
    """Refuse a plan that the user's own limits would stop part-way through."""
    from bot.services.spending_limits import spending_limit_service
    from bot.services.twofa import twofa_service

    allowed, _ = spending_limit_service.check(user_id, float(amount))
    limits = spending_limit_service.get_limits(user_id)
    if not allowed:
        raise DCAPlanError(
            f"This is above your spending limits (${limits.per_swap_usd:,.0f} per swap, "
            f"${limits.daily_usd:,.0f} per day, counting today's trades).",
            409,
        )

    committed = Decimal(0)
    for order in (
        db.query(DCAOrder)
        .filter(DCAOrder.user_id == user_id, DCAOrder.status == DCAStatus.ACTIVE.value)
        .all()
    ):
        held = from_base_units(order.amount_per_execution, order.from_token, order.from_chain)
        if order.id == exclude_order_id or order.from_token not in FUNDING_TOKENS or not held:
            continue
        left = MAX_BUYS
        if order.max_executions:
            left = max(0, order.max_executions - (order.executions_completed or 0))
        committed += _daily_spend(Decimal(held), left, order.interval_hours)
    if committed + _daily_spend(amount, buys, interval_hours) > Decimal(str(limits.daily_usd)):
        raise DCAPlanError(
            f"Together with your other plans this could pass your daily limit of "
            f"${limits.daily_usd:,.0f}. Lower the amount or buy less often.",
            409,
        )

    # Nobody is there to type a code when a buy runs, so a plan must stay under
    # the amount for which this user asked to be challenged.
    if twofa_service.is_2fa_enabled(user_id):
        threshold = spending_limit_service.effective_2fa_threshold(user_id)
        if amount * buys >= Decimal(str(threshold)):
            raise DCAPlanError(
                f"You ask for a 2FA code from ${threshold:,.0f}. Recurring buys can't take a "
                f"code, so keep the plan's total below that.",
                409,
            )


def _find_by_key(db: Session, user_id: int, key: str) -> Optional[DCAOrder]:
    return (
        db.query(DCAOrder)
        .join(DCAPlanDetail, DCAPlanDetail.dca_order_id == DCAOrder.id)
        .filter(DCAPlanDetail.user_id == user_id, DCAPlanDetail.idempotency_key == key)
        .first()
    )


def _lock_user_plans(db: Session, user_id: int) -> None:
    """Serialize one user's creates and resumes until this session ends.

    The plan cap and the limit check both read other plans, and two parallel
    requests must not each see the old state.
    """
    db.query(User.id).filter(User.id == user_id).with_for_update(key_share=True).first()


def create_plan(
    db: Session,
    user_id: int,
    *,
    chain: str,
    from_token: str,
    to_token: str,
    amount_per_buy: str,
    buys: int,
    frequency: str,
    idempotency_key: str,
) -> DCAOrder:
    """Validate and store a plan. The first buy is due at once."""
    if not is_enabled():
        raise DCAPlanError(DISABLED_MESSAGE, 403)
    if not _KEY_RE.fullmatch(idempotency_key or ""):
        raise DCAPlanError("idempotencyKey is required")

    chain = (chain or "").strip().lower()
    from_token = (from_token or "").strip().upper()
    to_token = (to_token or "").strip().upper()
    if chain not in PLAN_CHAINS:
        raise DCAPlanError("Recurring buys are not available on this chain")
    if from_token not in funding_tokens(chain):
        raise DCAPlanError(f"Pay with one of: {', '.join(funding_tokens(chain))}")
    if to_token not in {token["symbol"] for token in buyable_tokens(chain)}:
        raise DCAPlanError("This token can't be bought on a schedule on this chain")
    interval_hours = FREQUENCY_HOURS.get(frequency)
    if interval_hours is None:
        raise DCAPlanError("Unsupported frequency")
    if not MIN_BUYS <= buys <= MAX_BUYS:
        raise DCAPlanError(f"Choose between {MIN_BUYS} and {MAX_BUYS} buys")
    amount = parse_amount(amount_per_buy)
    if not MIN_BUY <= amount <= MAX_BUY:
        raise DCAPlanError(f"Each buy must be between ${MIN_BUY} and ${MAX_BUY:,}")
    if amount * buys > MAX_PLAN_TOTAL:
        raise DCAPlanError(f"One plan can spend at most ${MAX_PLAN_TOTAL:,} in total")
    raw = to_base_units(amount, get_token_decimals(from_token, chain), from_token)

    def replay() -> Optional[DCAOrder]:
        order = _find_by_key(db, user_id, idempotency_key)
        if order is None:
            return None
        same = (
            order.from_chain == chain
            and order.to_chain == chain
            and order.from_token == from_token
            and order.to_token == to_token
            and order.amount_per_execution == str(raw)
            and order.interval_hours == interval_hours
            and order.max_executions == buys
        )
        if not same:
            raise DCAPlanError("This request was already used for a different plan", 409)
        return order

    _lock_user_plans(db, user_id)
    existing = replay()
    if existing is not None:
        return existing

    wallet = plan_wallet(db, user_id)
    if wallet is None:
        raise DCAPlanError(
            "Recurring buys need a Suwappu wallet. A wallet you sign with yourself can't "
            "approve a buy while you are away.",
            409,
        )
    open_plans = (
        db.query(DCAOrder)
        .filter(
            DCAOrder.user_id == user_id,
            DCAOrder.status.in_(OPEN_STATUSES),
            # A plan that made its last buy stays "active" until its next due
            # time. It is shown as completed, so it must not use up a slot.
            or_(
                func.coalesce(DCAOrder.max_executions, 0) == 0,
                func.coalesce(DCAOrder.executions_completed, 0) < DCAOrder.max_executions,
            ),
        )
        .count()
    )
    if open_plans >= MAX_OPEN_PLANS:
        raise DCAPlanError(f"You have {MAX_OPEN_PLANS} open plans. Cancel one to add another.", 409)
    _check_limits(db, user_id, amount, buys, interval_hours)

    order = DCAOrder(
        user_id=user_id,
        wallet_id=wallet.id,
        status=DCAStatus.ACTIVE.value,
        from_chain=chain,
        from_token=from_token,
        to_chain=chain,
        to_token=to_token,
        amount_per_execution=str(raw),
        interval_hours=interval_hours,
        next_execution_at=datetime.utcnow(),
        max_executions=buys,
        max_total_amount=str(raw * buys),
        executions_completed=0,
        total_spent="0",
    )
    db.add(order)
    try:
        db.flush()
        db.add(
            DCAPlanDetail(dca_order_id=order.id, user_id=user_id, idempotency_key=idempotency_key)
        )
        db.commit()
    except IntegrityError:
        # The unique key decided a race that the row lock did not (SQLite).
        db.rollback()
        existing = replay()
        if existing is None:
            raise
        return existing
    db.refresh(order)
    return order


def get_plan(db: Session, user_id: int, order_id: int) -> DCAOrder:
    order = db.query(DCAOrder).filter(DCAOrder.id == order_id, DCAOrder.user_id == user_id).first()
    if order is None:
        raise DCAPlanError("Plan not found", 404)
    return order


def resume_plan(db: Session, user_id: int, order_id: int) -> DCAOrder:
    """Restart a paused plan, re-checking what may have changed since it began."""
    from bot.services.orders import order_service

    if not is_enabled():
        raise DCAPlanError(DISABLED_MESSAGE, 403)
    _lock_user_plans(db, user_id)
    order = get_plan(db, user_id, order_id)
    status = effective_status(order)
    if status == DCAStatus.ACTIVE.value:
        return order
    if status != DCAStatus.PAUSED.value:
        raise DCAPlanError("Only a paused plan can be resumed", 409)

    wallet = (
        db.query(Wallet).filter(Wallet.id == order.wallet_id, Wallet.user_id == user_id).first()
    )
    if wallet is None or not wallet.is_active or not wallet.can_server_sign:
        raise DCAPlanError("The wallet for this plan can no longer sign. Create a new plan.", 409)
    held = from_base_units(order.amount_per_execution, order.from_token, order.from_chain)
    if order.from_token in FUNDING_TOKENS and held:
        left = MAX_BUYS
        if order.max_executions:
            left = order.max_executions - (order.executions_completed or 0)
        _check_limits(db, user_id, Decimal(held), left, order.interval_hours, order.id)

    if not order_service.resume_dca(order_id, user_id, keep_schedule=True):
        raise DCAPlanError(
            "The last buy may already be on-chain and is not confirmed yet, so the plan can't "
            "resume. Try again in a few minutes, or contact support if this stays.",
            409,
        )
    db.refresh(order)
    return order


def effective_status(order: DCAOrder) -> str:
    """Status as the user should see it.

    The executor marks a finished plan completed on the next due time, which is
    one interval after its last buy.
    """
    if (
        order.status in OPEN_STATUSES
        and order.max_executions
        and (order.executions_completed or 0) >= order.max_executions
    ):
        return DCAStatus.COMPLETED.value
    return order.status


def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


def details_for(db: Session, orders: List[DCAOrder]) -> Dict[int, DCAPlanDetail]:
    ids = [order.id for order in orders]
    if not ids:
        return {}
    rows = db.query(DCAPlanDetail).filter(DCAPlanDetail.dca_order_id.in_(ids)).all()
    return {row.dca_order_id: row for row in rows}


def plan_response(order: DCAOrder, detail: Optional[DCAPlanDetail] = None) -> Dict[str, Any]:
    """JSON for the terminal. Unknown values are null, never a guess."""
    status = effective_status(order)
    is_open = status in OPEN_STATUSES

    def human(raw: Any) -> Optional[str]:
        return from_base_units(raw, order.from_token, order.from_chain)

    frequency = next(
        (name for name, hours in FREQUENCY_HOURS.items() if hours == order.interval_hours), None
    )
    total = None
    if order.max_executions and human(order.amount_per_execution) is not None:
        total = human(int(order.amount_per_execution) * order.max_executions)
    return {
        "id": str(order.id),
        "chain": order.from_chain,
        "toChain": order.to_chain,
        "fromToken": order.from_token,
        "toToken": order.to_token,
        "amountPerOrder": human(order.amount_per_execution),
        "totalAmount": total,
        "totalInvested": human(order.total_spent or "0"),
        "frequency": frequency,
        "intervalHours": order.interval_hours,
        "totalOrders": order.max_executions,
        "completedOrders": int(order.executions_completed or 0),
        "status": status,
        "nextExecution": _iso(order.next_execution_at) if is_open else None,
        "lastError": detail.last_error if detail and is_open else None,
        "lastErrorAt": _iso(detail.last_error_at) if detail and is_open else None,
        "createdAt": _iso(order.created_at) or "",
    }
