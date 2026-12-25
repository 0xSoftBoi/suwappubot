"""Filterable swap history, per-swap USD values and per-swap realized PnL.

Read-only. Backs ``GET /webapp/swaps/history`` and ``GET /webapp/swaps/summary``.

Realized PnL uses the same average-cost rules as the rest of the server
(``SwapEngine._settle_user_position`` going forward, ``positions_service`` for
the backfill): a swap disposes ``from_token`` and acquires ``to_token``, both
legs share one USD value, and basis is tracked per (token, chain). Those keep only
a running total per token, so the per-swap figure is recovered here by replaying
the user's swaps oldest first.

Where those running totals have to settle for an approximation, a per-swap figure
does not: anything that is not known exactly comes back as ``None`` with a reason
code, never as an estimate or a zero. In particular:

* Today's price is never used to value an old swap.
* ``from_amount_usd`` / ``to_amount_usd`` held TOKEN amounts until
  ``USD_COLUMNS_FIXED_AT`` (see ``bot/services/spending_limits.py``), so those
  columns are ignored on older rows, and on any row where the "USD" figure is
  just the token amount repeated.
* Selling more than Suwappu saw arrive means part of the cost is unknown.

Amounts on a row are in one of two units: raw base units from the swap engine and
api-ts, and human units from ``POST /webapp/swap/record`` (client-broadcast swaps,
``idempotency_key`` starting ``ext:``). Everything is normalized before use.
"""

import json
import math
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import func, or_

from bot.config.chains import get_chain_by_name
from bot.config.tokens import TOKENS, TokenConfig, get_token_decimals
from bot.models.swap import SwapStatus, SwapTransaction
from bot.services import error_guidance
from bot.utils.tx_hash import canonical_tx_hash

# When the *_amount_usd columns started holding USD (commit 5fe0fe5d, 2026-06-18
# UTC). Rounded up two days so a late deploy cannot let a token amount through.
USD_COLUMNS_FIXED_AT = datetime(2026, 6, 20)

# Most swaps read for one user in one request. Average cost is only right when
# replayed from the first swap, so past this PnL is unknown rather than truncated.
MAX_LEDGER_SWAPS = 5000

# The two legs of one swap are worth about the same. Further apart than this, one
# of the two prices is wrong and there is no way to tell which.
_MAX_LEG_DISAGREEMENT = 2.0

# Quotes and fills differ slightly, so selling a hair more than was tracked is
# still a full sale of a known position.
_OVERSELL_TOLERANCE = 0.02

_TERMINAL_STATUSES = (
    SwapStatus.COMPLETED.value,
    SwapStatus.FAILED.value,
    SwapStatus.CANCELLED.value,
    SwapStatus.UNKNOWN.value,
)
# Broadcast, so holdings changed. Same set as positions_service.
_REPLAY_STATUSES = (
    SwapStatus.SUBMITTED.value,
    SwapStatus.CONFIRMING.value,
    SwapStatus.COMPLETED.value,
)

# Reason codes for an unknown PnL. The client owns the wording.
PNL_NOT_COMPLETED = "not_completed"
PNL_PURCHASE = "purchase"
PNL_NO_COST_BASIS = "no_cost_basis"
PNL_PARTIAL_COST_BASIS = "partial_cost_basis"
PNL_UNPRICED_COST_BASIS = "unpriced_cost_basis"
PNL_NO_USD_VALUE = "no_usd_value"
PNL_HISTORY_TOO_LONG = "history_too_long"

SORT_NEWEST = "newest"
SORT_OLDEST = "oldest"
SORT_LARGEST = "largest"
SORT_BEST_PNL = "best_pnl"

# The columns valuation needs. Everything else (route_data especially) stays in
# the database until a row is actually shown.
_LEDGER_COLUMNS = (
    SwapTransaction.id,
    SwapTransaction.status,
    SwapTransaction.from_chain,
    SwapTransaction.from_token,
    SwapTransaction.from_amount,
    SwapTransaction.from_amount_usd,
    SwapTransaction.to_chain,
    SwapTransaction.to_token,
    SwapTransaction.to_amount,
    SwapTransaction.to_amount_usd,
    SwapTransaction.realized_to_amount,
    SwapTransaction.realized_to_amount_usd,
    SwapTransaction.idempotency_key,
    SwapTransaction.created_at,
)

_TOKENS_BY_SYMBOL: Dict[str, TokenConfig] = {k.upper(): t for k, t in TOKENS.items()}


# --- Amounts and USD values ---------------------------------------------------


def _number(value: Any) -> Optional[float]:
    """A finite, positive float, or None."""
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) and n > 0 else None


def _known_decimals(symbol: str, chain: str) -> Optional[int]:
    """Decimals when the registry lists this token on this chain, else None.

    ``get_token_decimals`` answers 18 for anything it doesn't know, which would
    turn an unlisted 6-decimal token into an amount a trillion times too small.
    """
    token = _TOKENS_BY_SYMBOL.get((symbol or "").upper())
    if not token or (chain or "").lower() not in token.addresses:
        return None
    return get_token_decimals(symbol, chain)


def _is_dollar_stable(symbol: str) -> bool:
    token = _TOKENS_BY_SYMBOL.get((symbol or "").upper())
    return bool(token and token.is_stablecoin and token.symbol.upper() != "EURC")


def _stored_in_human_units(row: Any) -> bool:
    return (row.idempotency_key or "").startswith("ext:")


def human_amount(
    amount: Any, symbol: str, chain: str, already_human: bool, decimals: Optional[int] = None
) -> Optional[Decimal]:
    """A stored amount in human units, or None when its scale is unknown."""
    if amount is None:
        return None
    try:
        value = Decimal(str(amount))
    except InvalidOperation:
        return None
    if not value.is_finite() or value < 0:
        return None
    if already_human:
        return value
    if decimals is None:
        decimals = _known_decimals(symbol, chain)
    return None if decimals is None else value.scaleb(-decimals)


def _output(row: Any) -> Tuple[Any, bool]:
    """(amount, already in human units) of what the swap paid out.

    The settled amount, always base units, when a provider reported one. Using the
    quote instead would leave units that never arrived holding part of the cost.
    """
    if _number(row.realized_to_amount) is not None:
        return row.realized_to_amount, False
    return row.to_amount, _stored_in_human_units(row)


def _trusted_usd(
    stored: Any, amount: Optional[Decimal], symbol: str, created_at: Optional[datetime]
) -> Optional[float]:
    """The stored USD figure, unless the column may be holding a token amount."""
    usd = _number(stored)
    if usd is None or created_at is None or _naive_utc(created_at) < USD_COLUMNS_FIXED_AT:
        return None
    repeats_amount = amount is not None and math.isclose(usd, float(amount), rel_tol=1e-6)
    if repeats_amount and not _is_dollar_stable(symbol):
        return None
    return usd


@dataclass
class SwapValue:
    """What one swap was worth when it happened. None means unknown."""

    usd: Optional[float] = None
    usd_in: Optional[float] = None
    usd_out: Optional[float] = None


def value_swap(row: Any) -> SwapValue:
    """Value a swap from what its own row recorded at the time.

    Most faithful source first: what settled, then a dollar stablecoin leg (the
    quantity is the value), then the figures quoted at execution.
    """
    human = _stored_in_human_units(row)
    amount_in = human_amount(row.from_amount, row.from_token, row.from_chain, human)
    out, out_is_human = _output(row)
    amount_out = human_amount(out, row.to_token, row.to_chain, out_is_human)

    exact_in = _number(amount_in) if _is_dollar_stable(row.from_token) else None
    exact_out = _number(row.realized_to_amount_usd) or (
        _number(amount_out) if _is_dollar_stable(row.to_token) else None
    )
    usd_in = exact_in or _trusted_usd(
        row.from_amount_usd, amount_in, row.from_token, row.created_at
    )
    usd_out = exact_out or _trusted_usd(row.to_amount_usd, amount_out, row.to_token, row.created_at)

    if usd_in and usd_out and max(usd_in, usd_out) > _MAX_LEG_DISAGREEMENT * min(usd_in, usd_out):
        # An exact leg outranks a quoted one; two of the same kind cancel out.
        if bool(exact_in) == bool(exact_out):
            return SwapValue()
        usd_in, usd_out = exact_in, exact_out
    usd = exact_out or exact_in or usd_out or usd_in
    return SwapValue(usd=usd, usd_in=usd_in, usd_out=usd_out)


# --- Realized PnL -------------------------------------------------------------


@dataclass
class SwapPnl:
    usd: Optional[float] = None
    cost_usd: Optional[float] = None
    reason: Optional[str] = None


@dataclass
class _Holding:
    qty: float = 0.0
    cost_usd: float = 0.0
    unpriced: bool = False  # some of qty was bought at a value we don't know


def _ledger_key(token: str, chain: str, human: bool) -> Tuple[str, str, str]:
    """Holdings are only comparable in one unit.

    With known decimals every row is normalized to human units. Without them, raw
    rows still net off against each other, but not against human-unit rows.
    """
    known = human or _known_decimals(token, chain) is not None
    return (token, (chain or "").lower(), "human" if known else "raw")


def _quantity(amount: Any, token: str, chain: str, human: bool) -> float:
    normalized = human_amount(amount, token, chain, human)
    return _number(normalized if normalized is not None else amount) or 0.0


def replay_pnl(rows: Iterable[Any]) -> Dict[int, SwapPnl]:
    """Average-cost realized PnL per swap id. ``rows`` must be oldest first and
    reach back to the user's first swap."""
    holdings: Dict[Tuple[str, str, str], _Holding] = {}
    results: Dict[int, SwapPnl] = {}

    for row in rows:
        if row.status not in _REPLAY_STATUSES:
            results[row.id] = SwapPnl(reason=PNL_NOT_COMPLETED)
            continue

        human = _stored_in_human_units(row)
        usd = value_swap(row).usd
        sold = _quantity(row.from_amount, row.from_token, row.from_chain, human)
        out, out_is_human = _output(row)
        bought = _quantity(out, row.to_token, row.to_chain, out_is_human)

        pnl = _sell(holdings, row, sold, usd, human)
        if row.status != SwapStatus.COMPLETED.value:
            pnl = SwapPnl(reason=PNL_NOT_COMPLETED)
        elif _is_dollar_stable(row.from_token):
            pnl = SwapPnl(reason=PNL_PURCHASE)
        results[row.id] = pnl

        if bought > 0:
            key = _ledger_key(row.to_token, row.to_chain, out_is_human)
            holding = holdings.setdefault(key, _Holding())
            holding.qty += bought
            holding.cost_usd += usd or 0.0
            holding.unpriced = holding.unpriced or usd is None

    return results


def _sell(holdings: Dict, row: Any, sold: float, usd: Optional[float], human: bool) -> SwapPnl:
    """Take ``sold`` out of the holding and work out what it realized."""
    key = _ledger_key(row.from_token, row.from_chain, human)
    holding = holdings.get(key)
    if sold <= 0 or not holding or holding.qty <= 0:
        return SwapPnl(reason=PNL_NO_COST_BASIS)

    tracked = min(sold, holding.qty)
    cost = holding.cost_usd * (tracked / holding.qty)
    unpriced = holding.unpriced
    if holding.qty - tracked <= holding.qty * 1e-9:
        del holdings[key]  # sold out, so whatever comes next starts clean
    else:
        holding.qty -= tracked
        holding.cost_usd = max(0.0, holding.cost_usd - cost)

    if sold > tracked * (1 + _OVERSELL_TOLERANCE):
        return SwapPnl(reason=PNL_PARTIAL_COST_BASIS)
    if unpriced:
        return SwapPnl(reason=PNL_UNPRICED_COST_BASIS)
    if usd is None:
        return SwapPnl(reason=PNL_NO_USD_VALUE)
    return SwapPnl(usd=usd * (tracked / sold) - cost, cost_usd=cost)


# --- Queries ------------------------------------------------------------------


@dataclass
class SwapFilters:
    chain: Optional[str] = None
    status: Optional[str] = None
    created_from: Optional[datetime] = None  # inclusive
    created_before: Optional[datetime] = None  # exclusive
    token: Optional[str] = None


def _naive_utc(value: datetime) -> datetime:
    """created_at is stored as naive UTC."""
    return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value


def _filtered(query, user_id: int, filters: SwapFilters):
    query = query.filter(SwapTransaction.user_id == user_id)
    if filters.chain:
        chain = filters.chain.lower()
        query = query.filter(
            or_(
                func.lower(SwapTransaction.from_chain) == chain,
                func.lower(SwapTransaction.to_chain) == chain,
            )
        )
    if filters.status == "pending":
        query = query.filter(
            func.coalesce(SwapTransaction.status, SwapStatus.PENDING.value).notin_(
                _TERMINAL_STATUSES
            )
        )
    elif filters.status:
        stored = SwapStatus.UNKNOWN.value if filters.status == "unverified" else filters.status
        query = query.filter(SwapTransaction.status == stored)
    if filters.created_from:
        query = query.filter(SwapTransaction.created_at >= _naive_utc(filters.created_from))
    if filters.created_before:
        query = query.filter(SwapTransaction.created_at < _naive_utc(filters.created_before))
    if filters.token:
        token = filters.token.lower()
        query = query.filter(
            or_(
                func.lower(SwapTransaction.from_token).contains(token, autoescape=True),
                func.lower(SwapTransaction.to_token).contains(token, autoescape=True),
            )
        )
    return query


_NEWEST_FIRST = (SwapTransaction.created_at.desc(), SwapTransaction.id.desc())
_OLDEST_FIRST = (SwapTransaction.created_at.asc(), SwapTransaction.id.asc())


def _load_pnl(db, user_id: int) -> Callable[[int], SwapPnl]:
    """One query, whatever the page: every earlier swap can affect a later one."""
    rows = (
        db.query(*_LEDGER_COLUMNS)
        .filter(SwapTransaction.user_id == user_id)
        .order_by(*_OLDEST_FIRST)
        .limit(MAX_LEDGER_SWAPS + 1)
        .all()
    )
    if len(rows) > MAX_LEDGER_SWAPS:
        return lambda _id: SwapPnl(reason=PNL_HISTORY_TOO_LONG)
    results = replay_pnl(rows)
    return lambda swap_id: results.get(swap_id) or SwapPnl(reason=PNL_NOT_COMPLETED)


def _matching_ledger(db, user_id: int, filters: SwapFilters) -> List[Any]:
    """The newest matching swaps, newest first, at most MAX_LEDGER_SWAPS."""
    return (
        _filtered(db.query(*_LEDGER_COLUMNS), user_id, filters)
        .order_by(*_NEWEST_FIRST)
        .limit(MAX_LEDGER_SWAPS)
        .all()
    )


def get_history_page(
    db, user_id: int, filters: SwapFilters, sort: str, limit: int, offset: int
) -> Dict[str, Any]:
    """One page of the user's swaps with values and realized PnL."""
    pnl_for = _load_pnl(db, user_id)
    end = offset + limit

    if sort in (SORT_LARGEST, SORT_BEST_PNL):
        ledger = _matching_ledger(db, user_id, filters)

        def rank(row) -> float:
            value = value_swap(row).usd if sort == SORT_LARGEST else pnl_for(row.id).usd
            return -math.inf if value is None else value  # unknown always sorts last

        ledger.sort(key=rank, reverse=True)  # stable, so ties stay newest first
        total = len(ledger)
        ids = [row.id for row in ledger[offset:end]]
        found = {
            swap.id: swap
            for swap in db.query(SwapTransaction).filter(
                SwapTransaction.user_id == user_id, SwapTransaction.id.in_(ids)
            )
        }
        swaps = [found[i] for i in ids if i in found]
    else:
        matching = _filtered(db.query(SwapTransaction), user_id, filters)
        total = matching.count()
        order = _OLDEST_FIRST if sort == SORT_OLDEST else _NEWEST_FIRST
        swaps = matching.order_by(*order).offset(offset).limit(limit).all()

    return {
        "items": [_serialize(swap, pnl_for(swap.id)) for swap in swaps],
        "total": total,
        "nextOffset": end if end < total else None,
    }


def get_summary(db, user_id: int, filters: SwapFilters) -> Dict[str, Any]:
    """Totals for every matching swap, not just the pages loaded so far."""
    pnl_for = _load_pnl(db, user_id)
    ledger = _matching_ledger(db, user_id, filters)
    swap_count = len(ledger)
    if swap_count == MAX_LEDGER_SWAPS:
        swap_count = _filtered(db.query(SwapTransaction.id), user_id, filters).count()

    completed = [row for row in ledger if row.status == SwapStatus.COMPLETED.value]
    values = [value_swap(row).usd for row in completed]
    known_values = [v for v in values if v is not None]
    pnls = [pnl_for(row.id) for row in completed]
    known_pnls = [p for p in pnls if p.usd is not None]

    pairs: Dict[Tuple[str, str], int] = {}
    chains: Dict[str, int] = {}
    for row in completed:
        pair = (row.from_token, row.to_token)
        pairs[pair] = pairs.get(pair, 0) + 1
        # A bridge swap uses both of its chains, a same-chain swap uses one.
        for chain in {row.from_chain.lower(), row.to_chain.lower()}:
            chains[chain] = chains.get(chain, 0) + 1
    top_pair = max(pairs, key=pairs.get) if pairs else None
    top_chain = max(sorted(chains), key=chains.get) if chains else None

    return {
        "swapCount": swap_count,
        "completedCount": len(completed),
        "volumeUsd": sum(known_values) if known_values else None,
        "volumeUnknownCount": len(values) - len(known_values),
        "realizedPnlUsd": sum(p.usd for p in known_pnls) if known_pnls else None,
        "realizedCostUsd": sum(p.cost_usd for p in known_pnls) if known_pnls else None,
        "pnlCount": len(known_pnls),
        "pnlUnknownCount": sum(p.usd is None and p.reason != PNL_PURCHASE for p in pnls),
        "unverifiedCount": sum(row.status == SwapStatus.UNKNOWN.value for row in ledger),
        "topPair": (
            {"fromToken": top_pair[0], "toToken": top_pair[1], "count": pairs[top_pair]}
            if top_pair
            else None
        ),
        "topChain": (
            {"id": top_chain, "name": _chain_name(top_chain), "count": chains[top_chain]}
            if top_chain
            else None
        ),
        # Totals above then cover only the newest MAX_LEDGER_SWAPS matches.
        "truncated": swap_count > len(ledger),
        "chains": _chains_used(db, user_id),
    }


def _chains_used(db, user_id: int) -> List[Dict[str, str]]:
    """Every chain the user has swapped on, ignoring filters: the filter options."""
    mine = SwapTransaction.user_id == user_id
    sources = db.query(func.lower(SwapTransaction.from_chain)).filter(mine)
    destinations = db.query(func.lower(SwapTransaction.to_chain)).filter(mine)
    ids = [row[0] for row in sources.union(destinations) if row[0]]
    return sorted(
        ({"id": chain, "name": _chain_name(chain)} for chain in ids),
        key=lambda chain: chain["name"].lower(),
    )


# --- Presentation -------------------------------------------------------------


# Chains whose display_name is a ticker, which next to a token reads as the coin.
_FULL_CHAIN_NAMES = {
    "ethereum": "Ethereum",
    "bsc": "BNB Chain",
    "polygon": "Polygon",
    "arbitrum": "Arbitrum",
    "optimism": "Optimism",
    "avalanche": "Avalanche",
    "fantom": "Fantom",
    "gnosis": "Gnosis",
    "solana": "Solana",
    "tron": "TRON",
}


def _chain_name(chain: str) -> str:
    config = get_chain_by_name(chain or "")
    if not config:
        return chain or ""
    return _FULL_CHAIN_NAMES.get(config.name, config.display_name)


_HASH_SHAPES = {
    "evm": re.compile(r"^0x[0-9a-f]{64}$"),
    "starknet": re.compile(r"^0x[0-9a-f]{1,64}$"),
    "solana": re.compile(r"^[1-9A-HJ-NP-Za-km-z]{43,100}$"),
    "tron": re.compile(r"^[0-9a-fA-F]{64}$"),
}


def explorer_tx_url(chain: Optional[str], tx_hash: Optional[str]) -> Optional[str]:
    """Explorer link, or None when the stored value isn't a hash on that chain."""
    config = get_chain_by_name(chain or "")
    if not config or not config.explorer_url or not tx_hash:
        return None
    canonical = canonical_tx_hash(tx_hash, config)
    shape = _HASH_SHAPES.get(config.chain_type.value)
    if not canonical or not shape or not shape.match(canonical):
        return None
    path = "#/transaction" if config.chain_type.value == "tron" else "tx"
    return f"{config.explorer_url.rstrip('/')}/{path}/{canonical}"


# Past-tense copy for a finished swap. error_guidance's copy is written for the
# moment of failure ("top up, then retry"). Claims about funds appear only where
# the category or the poller's own marker proves them.
_FAILURE_COPY = {
    error_guidance.CAT_INSUFFICIENT_GAS: "There wasn't enough of the network's own coin to pay the network fee.",
    error_guidance.CAT_INSUFFICIENT_BALANCE: "The wallet didn't hold enough of the token for this swap.",
    error_guidance.CAT_SLIPPAGE_EXCEEDED: "The price moved past your slippage limit, so the swap was stopped.",
    error_guidance.CAT_ALLOWANCE_MISSING: "The token approval that has to come before the swap didn't go through.",
    error_guidance.CAT_RPC_TIMEOUT: "The network didn't respond in time.",
    error_guidance.CAT_BRIDGE_TIMEOUT: "The bridge didn't confirm delivery in time. Check the transaction before trying again.",
    error_guidance.CAT_SIMULATION_REVERT: "The network rejected the transaction.",
    error_guidance.CAT_USER_REJECTED: "The transaction was declined in the wallet.",
    error_guidance.CAT_NO_ROUTE: "No route was available for this pair and amount.",
    error_guidance.CAT_UNSUPPORTED: "This token or chain wasn't supported for the swap.",
    error_guidance.CAT_ALLOWLIST_GATED: "The token's issuer only allows approved wallets to hold it.",
}
_FAILURE_FALLBACK = "The swap failed and no specific cause was recorded."
_UNVERIFIED_COPY = (
    "We couldn't confirm whether this swap went through. Check your wallet before trying it again."
)


def _failure_text(swap: SwapTransaction) -> Optional[str]:
    """Plain words for why a swap didn't finish. Raw provider errors never leave."""
    from bot.services.tx_poller import TransactionPoller

    if swap.status == SwapStatus.UNKNOWN.value:
        return _UNVERIFIED_COPY
    if swap.status != SwapStatus.FAILED.value:
        return None
    message = swap.error_message or ""
    if message == TransactionPoller.NONCE_UNSPENT_REASON:
        return "The transaction never reached the network. No funds moved."
    if message == TransactionPoller.LIFI_REFUNDED_REASON:
        return "The bridge couldn't finish and returned the funds on the starting chain."
    if message == TransactionPoller.BRIDGE_UNSETTLED_TIMEOUT_REASON:
        return _FAILURE_COPY[error_guidance.CAT_BRIDGE_TIMEOUT]
    category = swap.error_category
    if category not in _FAILURE_COPY:
        # Not classify_swap_failure(): it logs a new failure on every call.
        category = error_guidance._classify_category(message, message)
    return _FAILURE_COPY.get(category, _FAILURE_FALLBACK)


def _route_decimals(swap: SwapTransaction, side: str) -> Optional[int]:
    """Token decimals from the saved Li.Fi route, for tokens the registry lacks."""
    try:
        decimals = json.loads(swap.route_data or "{}")["action"][side]["decimals"]
    except (ValueError, TypeError, KeyError):
        return None
    return decimals if type(decimals) is int and 0 <= decimals <= 36 else None


def _display_amount(
    swap: SwapTransaction, amount: Any, symbol: str, chain: str, side: str, human: bool
) -> Optional[str]:
    value = human_amount(amount, symbol, chain, human)
    if value is None and amount is not None:
        value = human_amount(amount, symbol, chain, human, _route_decimals(swap, side))
    if value is None:
        return None
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _iso(value: Optional[datetime]) -> Optional[str]:
    return f"{_naive_utc(value).isoformat()}Z" if value else None


def _serialize(swap: SwapTransaction, pnl: SwapPnl) -> Dict[str, Any]:
    value = value_swap(swap)
    human = _stored_in_human_units(swap)
    to_side = (swap.to_token, swap.to_chain, "toToken")
    # What arrived, in base units whoever wrote the row; to_amount is only what
    # the quote promised.
    received = _display_amount(swap, swap.realized_to_amount, *to_side, human=False)
    quoted = _display_amount(swap, swap.to_amount, *to_side, human=human)
    from_hash = canonical_tx_hash(swap.tx_hash, swap.from_chain)
    destination_hash = canonical_tx_hash(swap.destination_tx_hash, swap.to_chain)
    duration = None
    if swap.created_at and swap.completed_at:
        seconds = (_naive_utc(swap.completed_at) - _naive_utc(swap.created_at)).total_seconds()
        duration = round(seconds) if seconds >= 0 else None

    return {
        "id": str(swap.id),
        "status": swap.status or SwapStatus.PENDING.value,
        "fromChain": swap.from_chain,
        "fromChainName": _chain_name(swap.from_chain),
        "toChain": swap.to_chain,
        "toChainName": _chain_name(swap.to_chain),
        "fromToken": swap.from_token,
        "toToken": swap.to_token,
        "fromAmount": _display_amount(
            swap, swap.from_amount, swap.from_token, swap.from_chain, "fromToken", human
        ),
        "toAmount": received or quoted,
        "toAmountIsQuote": received is None,
        "valueUsd": value.usd,
        "fromAmountUsd": value.usd_in,
        "toAmountUsd": value.usd_out,
        "realizedPnlUsd": pnl.usd,
        "realizedPnlPercent": (
            pnl.usd / pnl.cost_usd * 100 if pnl.usd is not None and pnl.cost_usd else None
        ),
        "pnlUnknownReason": pnl.reason,
        "provider": swap.route_provider,
        "txHash": from_hash,
        "txUrl": explorer_tx_url(swap.from_chain, from_hash),
        "bridgeTxHash": swap.bridge_tx_hash,
        "destinationTxHash": destination_hash,
        "destinationTxUrl": explorer_tx_url(swap.to_chain, destination_hash),
        "createdAt": _iso(swap.created_at),
        "completedAt": _iso(swap.completed_at),
        "durationSeconds": duration,
        "failureReason": _failure_text(swap),
    }
