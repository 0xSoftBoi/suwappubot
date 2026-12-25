"""For You ranking: a small, explainable sum of capped parts.

``score`` is pure. The same inputs and the same ``as_of`` always give the same
number, which is what lets a cursor resume an identical order.

Trade size is one capped part worth at most 0.1, so a large trade alone can never
outrank a followed or proven trader. A size the trader did not share counts as
average, so hiding amounts is not punished.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

HALF_LIFE_HOURS = 6.0

WEIGHTS = {
    "following": 0.30,
    "recency": 0.30,
    "trader_quality": 0.20,
    "token_relevance": 0.10,
    "significance": 0.10,
}
REPEAT_ACTOR_PENALTY = 0.12
MAX_REPEAT_PENALTY = 0.60


@dataclass(frozen=True)
class Signals:
    age_seconds: float
    is_followed: bool = False
    trades: int = 0
    win_rate: float = 0.0  # percent
    holds_token: bool = False
    amount_usd: float | None = None
    trader_count: int = 0
    safety_penalty: float = 0.0  # 0 to 1


def trader_quality(trades: int, win_rate: float) -> float:
    """Win rate pulled toward 50% until there is enough history to trust it."""
    wins = max(0.0, trades * win_rate / 100)
    shrunk = (wins + 10) / (trades + 20)
    experience = min(1.0, trades / 50)
    return max(0.0, min(1.0, (shrunk - 0.3) / 0.4)) * (0.4 + 0.6 * experience)


def score(signals: Signals, weights: dict[str, float] = WEIGHTS) -> tuple[float, dict[str, float]]:
    """The total and what each part contributed to it."""
    if signals.trader_count:
        quality = min(1.0, signals.trader_count / 10)
        significance = quality
    else:
        quality = trader_quality(signals.trades, signals.win_rate)
        significance = (
            0.5
            if signals.amount_usd is None
            else min(1.0, math.log10(max(1.0, signals.amount_usd)) / 4)
        )
    parts = {
        "following": 1.0 if signals.is_followed else 0.0,
        "recency": 0.5 ** (max(0.0, signals.age_seconds) / 3600 / HALF_LIFE_HOURS),
        "trader_quality": quality,
        "token_relevance": 1.0 if signals.holds_token else 0.0,
        "significance": significance,
    }
    reasons = {name: round(weights[name] * value, 4) for name, value in parts.items()}
    if signals.safety_penalty:
        reasons["safety"] = -round(min(1.0, max(0.0, signals.safety_penalty)), 4)
    return round(sum(reasons.values()), 6), reasons


def spread(ranked: list[tuple[float, int, int | None]]) -> list[tuple[float, int]]:
    """Lower each further card by the same trader, then sort again.

    Input is (score, event id, trader), output is (score, event id), best first.
    """
    seen: dict[int, int] = {}
    out: list[tuple[float, int]] = []
    for value, event_id, trader in sorted(ranked, key=lambda r: (-r[0], -r[1])):
        if trader is not None:
            repeats = seen.get(trader, 0)
            seen[trader] = repeats + 1
            value -= min(MAX_REPEAT_PENALTY, REPEAT_ACTOR_PENALTY * repeats)
        out.append((round(value, 6), event_id))
    out.sort(key=lambda r: (-r[0], -r[1]))
    return out
