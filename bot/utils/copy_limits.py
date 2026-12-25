"""Money limits for automatic copy trading (MONEY-PATH).

Dependency-free on purpose: the Terminal routes (``api/webapp.py``) validate with
these numbers and ``copy_service`` enforces the same rules before every automatic
copy, so the two can never drift apart.

All amounts are USD. All percentages are whole percents (``1.0`` means 1%).
"""

from dataclasses import dataclass, field
from typing import Dict, FrozenSet, Iterable, Optional, Set, Tuple

# (minimum, maximum, default) for each setting. The defaults are deliberately
# small: someone who accepts them can spend $50 a day and $200 in total.
COPY_SETTING_RANGES: Dict[str, Tuple[float, float, float]] = {
    "fixedAmount": (1.0, 1_000.0, 10.0),
    "percentageAmount": (0.1, 100.0, 5.0),
    "maxPerTrade": (1.0, 1_000.0, 25.0),
    "dailyLimit": (1.0, 5_000.0, 50.0),
    "totalLimit": (1.0, 25_000.0, 200.0),
    "stopLoss": (1.0, 25_000.0, 50.0),
    "maxSlippage": (0.1, 5.0, 1.0),
}

# Why the server paused a follow by itself.
PAUSED_BY_USER = "user"
PAUSED_BY_LOSS_LIMIT = "loss_limit"

# Cash legs. Selling into or buying with these is not a position to profit from.
STABLECOINS = frozenset({"USDC", "USDT", "DAI", "USDS", "USDG", "PYUSD", "FDUSD"})

# Below this much remaining allowance there is nothing useful left to copy.
MIN_COPY_USD = 1.0


@dataclass(frozen=True)
class CopyRules:
    """The part of a follow that decides how much it may spend unattended."""

    automatic: bool
    paused: bool = False
    copy_type: str = "fixed"
    copy_amount_usd: Optional[float] = None
    copy_percentage: Optional[float] = None
    max_trade_usd: Optional[float] = None
    daily_limit_usd: Optional[float] = None
    # None means "no limit": follows created before these limits existed.
    total_limit_usd: Optional[float] = None
    stop_loss_usd: Optional[float] = None
    max_slippage_percent: Optional[float] = None
    # Empty means "every chain".
    chains: FrozenSet[str] = field(default_factory=frozenset)


def parse_chains(raw: Optional[str]) -> FrozenSet[str]:
    return frozenset(chain.strip().lower() for chain in (raw or "").split(",") if chain.strip())


def _is_higher(new: Optional[float], old: Optional[float]) -> bool:
    """True when ``new`` allows more than ``old``, ignoring float storage noise."""
    if new is None:
        return old is not None
    if old is None:
        return True
    return float(new) > float(old) * (1 + 1e-6) + 1e-9


def _is_higher_optional_limit(new: Optional[float], old: Optional[float]) -> bool:
    """Same, for limits where a missing old value meant "unlimited"."""
    if old is None:
        return False
    return new is None or _is_higher(new, old)


def adds_risk(current: Optional[CopyRules], requested: CopyRules) -> bool:
    """Whether moving to ``requested`` lets the server spend more, or sooner.

    Anything that is not clearly a reduction counts as added risk. Turning
    automatic copying off, pausing, and lowering limits never do, so they stay
    available when the feature flag is off or a subscription has lapsed.
    """
    if not requested.automatic:
        return False
    if current is None or not current.automatic:
        return True
    if current.paused and not requested.paused:
        return True
    if current.copy_type != requested.copy_type:
        return True
    if requested.copy_type == "percentage":
        sizing_up = _is_higher(requested.copy_percentage, current.copy_percentage)
    else:
        sizing_up = _is_higher(requested.copy_amount_usd, current.copy_amount_usd)
    if (
        sizing_up
        or _is_higher(requested.max_trade_usd, current.max_trade_usd)
        or _is_higher(requested.daily_limit_usd, current.daily_limit_usd)
        or _is_higher(requested.max_slippage_percent, current.max_slippage_percent)
        or _is_higher_optional_limit(requested.total_limit_usd, current.total_limit_usd)
        or _is_higher_optional_limit(requested.stop_loss_usd, current.stop_loss_usd)
    ):
        return True
    if not current.chains:
        return False
    return not requested.chains or not requested.chains <= current.chains


@dataclass(frozen=True)
class CopyFill:
    """One finished automatic copy, sized in tokens by its prices at the time."""

    trade_id: int
    amount_usd: float
    from_key: Tuple[str, str]  # (symbol, chain)
    to_key: Tuple[str, str]
    from_price: Optional[float]
    to_price: Optional[float]


@dataclass
class CopyLedger:
    """Average-cost result of a follow's copies."""

    # (symbol, chain) -> [quantity, cost in USD]
    positions: Dict[Tuple[str, str], list] = field(default_factory=dict)
    # Realized profit per trade. A trade that sold nothing we had a recorded
    # cost for is absent: its result is unknown, not zero.
    realized_by_trade: Dict[int, float] = field(default_factory=dict)
    # Positions partly bought at an unrecorded price, and the sales made from
    # them. Their cost is complete but their quantity is not, so the result is
    # only a worst case: right for a loss limit, wrong to show as a profit or loss.
    unpriced: Set[Tuple[str, str]] = field(default_factory=set)
    worst_case_trades: Set[int] = field(default_factory=set)

    @property
    def realized_usd(self) -> float:
        return sum(self.realized_by_trade.values())


def build_ledger(fills: Iterable[CopyFill]) -> CopyLedger:
    """Replay copies oldest first, realizing profit on tokens bought by copying.

    Only the part of a sale covered by earlier copies is counted: tokens the
    person already held have no recorded cost here.
    """
    ledger = CopyLedger()
    for fill in fills:
        if fill.amount_usd <= 0:
            continue
        # Stablecoins are never added to positions, so spending them realizes nothing.
        position = ledger.positions.get(fill.from_key)
        if position and position[0] > 0 and fill.from_price and fill.from_price > 0:
            quantity = fill.amount_usd / fill.from_price
            sold = min(quantity, position[0])
            cost = position[1] * (sold / position[0])
            ledger.realized_by_trade[fill.trade_id] = sold * fill.from_price - cost
            if fill.from_key in ledger.unpriced:
                ledger.worst_case_trades.add(fill.trade_id)
            position[0] -= sold
            position[1] -= cost
            if position[0] <= 1e-12:
                del ledger.positions[fill.from_key]
                ledger.unpriced.discard(fill.from_key)
        if fill.to_key[0].upper() in STABLECOINS:
            continue
        held = ledger.positions.setdefault(fill.to_key, [0.0, 0.0])
        # Without a recorded price the quantity is unknown, so only the cost is
        # added: the loss limit then treats that spend as lost, never as safe.
        held[1] += fill.amount_usd
        if fill.to_price and fill.to_price > 0:
            held[0] += fill.amount_usd / fill.to_price
        else:
            ledger.unpriced.add(fill.to_key)
    return ledger


def ledger_loss_usd(
    ledger: CopyLedger, prices: Dict[Tuple[str, str], Optional[float]]
) -> Optional[float]:
    """Current loss (positive) across realized and still-held copies.

    Returns None when a held token has no price, because the loss is unknown.
    A follow in profit returns a negative number.
    """
    result = ledger.realized_usd
    for key, (quantity, cost) in ledger.positions.items():
        price = prices.get(key)
        if not price or price <= 0:
            return None
        result += quantity * price - cost
    return -result
