"""Display-only route breakdown for a swap quote.

``build_route_steps`` turns the route data a provider ALREADY returned with its
quote (``SwapQuote.raw_quote``) into one flat, provider-neutral list of legs the
terminal can draw. It is a pure read: no network calls, no mutation of the
quote, and nothing here feeds quote ranking or execution.

Rule for every field: if the provider did not state it, it is ``None``. Engine
placeholders (hardcoded bridge times, rough fee guesses) are not surfaced. When
a route can't be laid out reliably the whole breakdown is ``None`` and the
client falls back to a single "A -> B via <provider>" hop.
"""

import logging
import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, Iterable, List, Optional, Tuple

from bot.config.chains import CHAINS, get_chain_by_name
from bot.config.tokens import TOKENS, get_token_decimals

logger = logging.getLogger(__name__)

# A route wider than this is unreadable as a diagram; show the one-hop summary
# rather than silently dropping legs.
MAX_STEPS = 24

_NATIVE_SENTINELS = {
    0,
    int("0x" + "e" * 40, 16),
}

# Providers whose whole quote is one leg on one known venue.
_DIRECT_SWAPS = {
    "cow": "CoW Protocol",
    "goatswap": "GoatSwap",
    "juiceswap": "JuiceSwap",
    "propamm_titan": "PropAMM · Titan",
    "tempo_dex": "Tempo DEX",
}
_DIRECT_BRIDGES = {
    "across": "Across",
    "ccip": "Chainlink CCIP",
    "cctp": "Circle CCTP",
    "layerzero": "LayerZero",
    "usdt0": "USDT0",
    "wormhole": "Wormhole",
}
_USD_STABLES = {"USDC", "USDT", "DAI"}


@dataclass
class RouteStep:
    """One leg: a swap on one venue, or one bridge crossing."""

    kind: str  # "swap" | "bridge"
    provider: Optional[str] = None
    fromToken: Optional[str] = None
    toToken: Optional[str] = None
    fromChain: Optional[str] = None
    toChain: Optional[str] = None
    fromAmount: Optional[str] = None  # human units, plain decimal string
    toAmount: Optional[str] = None
    estimatedSeconds: Optional[int] = None
    feeUsd: Optional[float] = None
    # Share of the input token that takes this leg. Set only where the route
    # splits that token across several legs.
    percent: Optional[float] = None


@dataclass
class RouteBreakdown:
    steps: Optional[List[RouteStep]] = None
    # Every fee the provider listed for the route, including ones charged
    # outside a hop. None unless all of them are known in USD.
    fee_usd: Optional[float] = None


@dataclass
class _Edge:
    src: str
    dst: str
    venue: Optional[str]
    weight: Optional[float] = None
    in_raw: Optional[int] = None
    out_raw: Optional[int] = None


@dataclass
class _Tokens:
    """Symbol/decimals the provider itself reported, keyed by address key."""

    known: Dict[str, Tuple[Optional[str], Optional[int]]] = field(default_factory=dict)

    def add(self, address: Any, symbol: Any = None, decimals: Any = None) -> str:
        key = _address_key(address)
        if key and key not in self.known:
            self.known[key] = (_text(symbol, 16), _int(decimals))
        return key


def _text(value: Any, limit: int) -> Optional[str]:
    text = str(value) if isinstance(value, (str, int)) else ""
    # Lone surrogates can't be encoded and would fail the whole quote response;
    # bidi and zero-width marks would garble the label.
    return "".join(ch for ch in text if ch.isprintable()).strip()[:limit] or None


def _int(value: Any) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return int(value) if isinstance(value, (int, float)) else int(str(value), 0)
    except (TypeError, ValueError, OverflowError):
        return None


def _seconds(value: Any) -> Optional[int]:
    try:
        seconds = round(float(value))
    except (TypeError, ValueError, OverflowError):
        return None
    return seconds if seconds >= 0 else None


def _usd(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if 0 <= number < float("inf") else None


def _decimal_str(value: Any, decimals: Optional[int] = 0) -> Optional[str]:
    """``value`` base units (or human units with decimals=0) as a plain string."""
    if value is None or decimals is None:
        return None
    try:
        number = Decimal(str(value)).scaleb(-decimals)
    except (InvalidOperation, ValueError):
        return None
    # An absurd exponent would print as megabytes of zeros.
    if not number.is_finite() or number < 0 or abs(number.adjusted()) > 80:
        return None
    text = format(number, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _venue(name: Any) -> Optional[str]:
    """Provider venue id -> readable label ("uniswapv3" -> "Uniswap V3")."""
    text = _text(name, 40)
    if not text:
        return None
    text = re.sub(r"[_\-]+", " ", text)
    if text.islower():
        text = re.sub(r"(?<=[a-z])v(\d)", r" v\1", text)
        text = " ".join(word[:1].upper() + word[1:] for word in text.split())
    return text


def _address_key(address: Any) -> str:
    """Comparable form of a token address.

    Hex addresses compare by value (providers disagree on checksum case and, on
    Starknet, on zero padding); base58 addresses are case-sensitive.
    """
    text = str(address or "").strip()
    if text[:2] in ("0x", "0X"):
        try:
            number = int(text, 16)
        except ValueError:
            return ""
        return "native" if number in _NATIVE_SENTINELS else hex(number)
    return text


def _chain_key(chain_id: Any) -> Optional[str]:
    wanted = str(chain_id) if chain_id is not None else ""
    if not wanted:
        return None
    for name, chain in CHAINS.items():
        if wanted in (str(chain.lifi_chain_id), str(chain.chain_id)):
            return name
    return None


def _lookup(address: str, chain: str, tokens: _Tokens) -> Tuple[Optional[str], Optional[int]]:
    """(symbol, decimals) for an address key: our registry, then the provider.

    An unlisted token is shown by its shortened address, never by a guess, and
    gets no decimals (so no amount) unless the provider stated them.
    """
    if not address:
        return None, None
    if address == "native":
        config = get_chain_by_name(chain)
        return (config.native_token, config.native_decimals) if config else (None, None)
    for symbol, token in TOKENS.items():
        listed = token.addresses.get(chain)
        if listed and _address_key(listed) == address:
            return symbol, get_token_decimals(symbol, chain)
    symbol, decimals = tokens.known.get(address, (None, None))
    return symbol or _text(f"{address[:6]}…{address[-4:]}", 16), decimals


def _end_decimals(symbol: str, chain: str) -> Optional[int]:
    return get_token_decimals(symbol, chain) if symbol.upper() in TOKENS else None


def _dicts(value: Any) -> List[dict]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _total(values: Iterable[Optional[float]]) -> Optional[float]:
    """Sum, or None as soon as one part is unknown."""
    items = list(values)
    return None if not items or any(v is None for v in items) else sum(items)


# --- same-chain aggregators: a graph of token -> token legs -----------------


def _layout(quote, edges: List[_Edge], tokens: _Tokens) -> Optional[List[RouteStep]]:
    """Order legs from the sold token to the bought one and label splits."""
    merged: Dict[Tuple[str, str, Optional[str]], _Edge] = {}
    for edge in edges:
        if not edge.src or not edge.dst or edge.src == edge.dst:
            return None
        key = (edge.src, edge.dst, edge.venue)
        seen = merged.get(key)
        if seen is None:
            merged[key] = _Edge(**vars(edge))
            continue
        for name in ("weight", "in_raw", "out_raw"):
            setattr(seen, name, _total([getattr(seen, name), getattr(edge, name)]))

    legs = list(merged.values())
    sources = {e.src for e in legs} - {e.dst for e in legs}
    sinks = {e.dst for e in legs} - {e.src for e in legs}
    if len(sources) != 1 or len(sinks) != 1 or len(legs) > MAX_STEPS:
        return None
    source, sink = next(iter(sources)), next(iter(sinks))

    # Emit a token's outgoing legs once every leg into it has been emitted.
    ordered: List[_Edge] = []
    pending = legs
    while pending:
        waiting = {e.dst for e in pending}
        ready = next((e.src for e in pending if e.src not in waiting), None)
        if ready is None:
            return None  # circular route
        ordered += [e for e in pending if e.src == ready]
        pending = [e for e in pending if e.src != ready]

    chain = quote.from_chain.lower()
    steps = []
    for edge in ordered:
        siblings = [e for e in ordered if e.src == edge.src]
        whole = _total(e.weight for e in siblings)
        from_symbol, from_decimals = _lookup(edge.src, chain, tokens)
        to_symbol, to_decimals = _lookup(edge.dst, chain, tokens)
        # Routers quote the wrapped token for a native one; keep the ends named
        # the way the user picked them.
        if edge.src == source:
            from_symbol, from_decimals = quote.from_token, _end_decimals(quote.from_token, chain)
        if edge.dst == sink:
            to_symbol, to_decimals = quote.to_token, _end_decimals(quote.to_token, chain)
        steps.append(
            RouteStep(
                kind="swap",
                provider=edge.venue,
                fromToken=from_symbol,
                toToken=to_symbol,
                fromChain=chain,
                toChain=chain,
                fromAmount=_decimal_str(edge.in_raw, from_decimals),
                toAmount=_decimal_str(edge.out_raw, to_decimals),
                percent=(
                    round(edge.weight / whole * 100, 1) if len(siblings) > 1 and whole else None
                ),
            )
        )
    return steps


def _jupiter(quote, raw: dict) -> Optional[List[RouteStep]]:
    tokens, edges = _Tokens(), []
    plan = _dicts(raw.get("routePlan"))
    infos = [_dict(leg.get("swapInfo")) for leg in plan]
    by_amount = all(_int(info.get("inAmount")) is not None for info in infos)
    for leg, info in zip(plan, infos):
        in_raw = _int(info.get("inAmount"))
        edges.append(
            _Edge(
                src=tokens.add(info.get("inputMint")),
                dst=tokens.add(info.get("outputMint")),
                venue=_venue(info.get("label")),
                weight=in_raw if by_amount else _usd(leg.get("percent")),
                in_raw=in_raw,
                out_raw=_int(info.get("outAmount")),
            )
        )
    return _layout(quote, edges, tokens)


def _kyberswap(quote, raw: dict) -> Optional[List[RouteStep]]:
    tokens, edges = _Tokens(), []
    summary = _dict(_dict(raw.get("kyberswap_quote")).get("routeSummary"))
    paths = summary.get("route")
    for path in paths if isinstance(paths, list) else []:
        for hop in _dicts(path):
            in_raw = _int(hop.get("swapAmount"))
            edges.append(
                _Edge(
                    src=tokens.add(hop.get("tokenIn")),
                    dst=tokens.add(hop.get("tokenOut")),
                    venue=_venue(hop.get("exchange")),
                    weight=in_raw,
                    in_raw=in_raw,
                    out_raw=_int(hop.get("amountOut")),
                )
            )
    return _layout(quote, edges, tokens)


def _zerox(quote, raw: dict) -> Optional[List[RouteStep]]:
    tokens = _Tokens()
    route = _dict(_dict(raw.get("zerox_quote")).get("route"))
    for token in _dicts(route.get("tokens")):
        tokens.add(token.get("address"), token.get("symbol"))
    edges = [
        _Edge(
            src=_address_key(fill.get("from")),
            dst=_address_key(fill.get("to")),
            venue=_venue(fill.get("source")),
            weight=_usd(fill.get("proportionBps")),
        )
        for fill in _dicts(route.get("fills"))
    ]
    return _layout(quote, edges, tokens)


def _okx(quote, raw: dict) -> Optional[List[RouteStep]]:
    tokens, edges = _Tokens(), []
    for leg in _dicts(_dict(raw.get("okx_quote")).get("dexRouterList")):
        venue, src, dst = (_dict(leg.get(k)) for k in ("dexProtocol", "fromToken", "toToken"))
        edges.append(
            _Edge(
                src=tokens.add(
                    src.get("tokenContractAddress"), src.get("tokenSymbol"), src.get("decimal")
                ),
                dst=tokens.add(
                    dst.get("tokenContractAddress"), dst.get("tokenSymbol"), dst.get("decimal")
                ),
                venue=_venue(venue.get("dexName")),
                weight=_usd(venue.get("percent")),
            )
        )
    return _layout(quote, edges, tokens)


def _avnu(quote, raw: dict) -> Optional[List[RouteStep]]:
    edges: List[_Edge] = []

    def walk(routes: Any, top: bool) -> None:
        for route in _dicts(routes):
            src = _address_key(route.get("sellTokenAddress"))
            nested = _dicts(route.get("routes"))
            # A route that only wraps its own hops isn't a leg itself.
            if not any(_address_key(n.get("sellTokenAddress")) == src for n in nested):
                edges.append(
                    _Edge(
                        src=src,
                        dst=_address_key(route.get("buyTokenAddress")),
                        venue=_venue(route.get("name")),
                        # Nested shares are relative to their parent, so they
                        # can't be compared across parents.
                        weight=_usd(route.get("percent")) if top else None,
                    )
                )
            walk(nested, False)

    walk(raw.get("routes"), True)
    return _layout(quote, edges, _Tokens())


def _sunswap(quote, raw: dict) -> Optional[List[RouteStep]]:
    path, amounts = raw.get("path"), raw.get("amounts")
    if not isinstance(path, list) or not isinstance(amounts, list) or len(path) != len(amounts):
        return None
    edges = [
        _Edge(
            src=_address_key(path[i]),
            dst=_address_key(path[i + 1]),
            venue="SunSwap V2",
            in_raw=_int(amounts[i]),
            out_raw=_int(amounts[i + 1]),
        )
        for i in range(len(path) - 1)
    ]
    return _layout(quote, edges, _Tokens())


# --- cross-chain aggregators: a plain sequence of legs ----------------------


def _name_ends(quote, steps: List[RouteStep]) -> Optional[List[RouteStep]]:
    """Use the user's own token names at both ends (native vs wrapped)."""
    if not steps or len(steps) > MAX_STEPS:
        return None
    if steps[0].fromChain == quote.from_chain.lower():
        steps[0].fromToken = quote.from_token
    if steps[-1].toChain == quote.to_chain.lower():
        steps[-1].toToken = quote.to_token
    return steps


def _lifi_fee(estimate: dict) -> Optional[float]:
    costs = estimate.get("feeCosts")
    if not isinstance(costs, list):
        return None
    return _total([0.0] + [_usd(_dict(cost).get("amountUSD")) for cost in costs])


def _lifi(quote, raw: dict) -> RouteBreakdown:
    steps: List[RouteStep] = []
    fees: List[Optional[float]] = []
    for item in _dicts(raw.get("includedSteps")) or [raw]:
        action, estimate = _dict(item.get("action")), _dict(item.get("estimate"))
        src, dst = _dict(action.get("fromToken")), _dict(action.get("toToken"))
        if not src or not dst:
            return RouteBreakdown()
        fee = _lifi_fee(estimate)
        fees.append(fee)
        from_chain = _chain_key(action.get("fromChainId"))
        to_chain = _chain_key(action.get("toChainId"))
        crosses = action.get("fromChainId") != action.get("toChainId")
        if not crosses and _address_key(src.get("address")) == _address_key(dst.get("address")):
            continue  # fee collection: moves no token, but its fee counts above
        steps.append(
            RouteStep(
                kind="bridge" if crosses else "swap",
                provider=_venue(
                    _dict(item.get("toolDetails")).get("name") or item.get("tool"),
                ),
                fromToken=_text(src.get("symbol"), 16),
                toToken=_text(dst.get("symbol"), 16),
                fromChain=from_chain,
                toChain=to_chain,
                fromAmount=_decimal_str(
                    estimate.get("fromAmount") or action.get("fromAmount"),
                    _int(src.get("decimals")),
                ),
                toAmount=_decimal_str(estimate.get("toAmount"), _int(dst.get("decimals"))),
                estimatedSeconds=_seconds(estimate.get("executionDuration")),
                feeUsd=fee,
            )
        )
    return RouteBreakdown(steps=_name_ends(quote, steps), fee_usd=_total(fees))


def _socket(quote, raw: dict) -> Optional[List[RouteStep]]:
    steps = []
    for tx in _dicts(raw.get("userTxs")):
        for item in _dicts(tx.get("steps")) or [tx]:
            src, dst = _dict(item.get("fromAsset")), _dict(item.get("toAsset"))
            if not src or not dst:
                return None
            from_id = item.get("fromChainId") or src.get("chainId")
            to_id = item.get("toChainId") or dst.get("chainId")
            protocol = _dict(item.get("protocol"))
            steps.append(
                RouteStep(
                    kind="bridge" if str(from_id) != str(to_id) else "swap",
                    provider=_venue(protocol.get("displayName") or protocol.get("name")),
                    fromToken=_text(src.get("symbol"), 16),
                    toToken=_text(dst.get("symbol"), 16),
                    fromChain=_chain_key(from_id),
                    toChain=_chain_key(to_id),
                    fromAmount=_decimal_str(item.get("fromAmount"), _int(src.get("decimals"))),
                    toAmount=_decimal_str(item.get("toAmount"), _int(dst.get("decimals"))),
                    estimatedSeconds=_seconds(item.get("serviceTime")),
                    feeUsd=_usd(_dict(item.get("protocolFees")).get("feesInUsd")),
                )
            )
    return _name_ends(quote, steps)


def _zerox_crosschain(quote, raw: dict) -> Optional[List[RouteStep]]:
    routes = _dicts(_dict(raw.get("zerox_crosschain_quote")).get("quotes"))
    steps = []
    for item in _dicts(routes[0].get("steps")) if routes else []:
        kind = item.get("type")
        if kind in ("wrap", "unwrap"):
            continue  # same asset, same chain: not a hop
        if kind not in ("swap", "bridge"):
            return None
        from_chain = _chain_key(item.get("originChainId" if kind == "bridge" else "chainId"))
        to_chain = _chain_key(item.get("destinationChainId" if kind == "bridge" else "chainId"))
        if not from_chain or not to_chain:
            return None
        from_symbol, from_decimals = _lookup(
            _address_key(item.get("sellToken")), from_chain, _Tokens()
        )
        to_symbol, to_decimals = _lookup(_address_key(item.get("buyToken")), to_chain, _Tokens())
        steps.append(
            RouteStep(
                kind=kind,
                provider=_venue(item.get("provider")) if kind == "bridge" else "0x",
                fromToken=from_symbol,
                toToken=to_symbol,
                fromChain=from_chain,
                toChain=to_chain,
                fromAmount=_decimal_str(item.get("sellAmount"), from_decimals),
                toAmount=_decimal_str(item.get("buyAmount"), to_decimals),
                estimatedSeconds=_seconds(item.get("estimatedTimeSeconds")),
            )
        )
    return _name_ends(quote, steps)


def _direct(quote, raw: dict) -> List[RouteStep]:
    """The whole quote is one leg on a known venue."""
    is_bridge = quote.provider in _DIRECT_BRIDGES
    seconds = fee = None
    if quote.provider == "across":
        # The live fill estimate and relay fee; the engine's own fallbacks for
        # these are constants, and its non-stablecoin USD prices are static.
        seconds = _seconds(raw.get("estimatedFillTimeSec"))
        if quote.from_token.upper() in _USD_STABLES and "total" in _dict(raw.get("totalRelayFee")):
            fee = _usd(quote.fee_cost_usd)
    elif quote.provider == "cctp":
        fee = _usd(quote.fee_cost_usd)  # Circle's own fee, charged in USDC
    return [
        RouteStep(
            kind="bridge" if is_bridge else "swap",
            provider=_DIRECT_BRIDGES.get(quote.provider) or _DIRECT_SWAPS[quote.provider],
            fromToken=quote.from_token,
            toToken=quote.to_token,
            fromChain=quote.from_chain.lower(),
            toChain=quote.to_chain.lower(),
            fromAmount=_decimal_str(quote.from_amount_human),
            toAmount=_decimal_str(quote.to_amount_human),
            estimatedSeconds=seconds,
            feeUsd=fee,
        )
    ]


# 1inch is absent on purpose: its /quote response carries no route unless the
# request asks for one, so there is nothing to show beyond the venue.
_PARSERS = {
    "0x": _zerox,
    "0x_crosschain": _zerox_crosschain,
    "avnu": _avnu,
    "jupiter": _jupiter,
    "kyberswap": _kyberswap,
    "okx_dex": _okx,
    "socket": _socket,
    "sunswap": _sunswap,
}


def build_route_steps(quote) -> RouteBreakdown:
    """Best-effort breakdown of ``quote``. Never raises: a diagram must not be
    able to cost the user their quote."""
    try:
        raw = _dict(quote.raw_quote)
        if quote.provider == "lifi":
            return _lifi(quote, raw)
        if quote.provider in _DIRECT_BRIDGES or quote.provider in _DIRECT_SWAPS:
            steps: Optional[List[RouteStep]] = _direct(quote, raw)
        elif quote.provider in _PARSERS:
            steps = _PARSERS[quote.provider](quote, raw)
        else:
            steps = None
        return RouteBreakdown(steps=steps or None, fee_usd=_total(s.feeUsd for s in steps or []))
    except Exception as exc:
        logger.debug(f"Route breakdown unavailable for {quote.provider} (non-fatal): {exc}")
        return RouteBreakdown()
