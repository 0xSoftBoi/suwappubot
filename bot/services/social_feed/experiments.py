"""Ranking experiments: who gets which weights, and when to stop.

An experiment is a change to ``ranking.WEIGHTS`` for a share of viewers. It cannot
be declared without a safety metric and a rollback condition, and it falls back to
the normal weights by itself when the condition trips, when it can no longer be
measured, or when the monitor has stopped checking it.

``EXPERIMENTS`` is empty, so everyone gets ``ranking.WEIGHTS``.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from bot.models.social_metrics import SocialMetricState
from bot.services.social_feed.metric_events import key_period, metrics_ready, viewer_key
from bot.services.social_feed.ranking import WEIGHTS

CONTROL = "control"
MAX_DURATION = timedelta(days=28)
# The monitor checks every few minutes. Unchecked for this long means nobody is
# watching the rollback condition.
MAX_UNCHECKED = timedelta(minutes=20)

# What an experiment may try to improve. Trade count, volume, profit and time
# spent are absent on purpose: a feed tuned for any of them learns to push trades.
PRIMARY_METRICS = frozenset({"openRate", "quoteSuccessRate", "followRate", "d7Return"})
SAFETY_METRICS = frozenset({"interventionsPer1000"})

_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,29}")


@dataclass(frozen=True)
class Rollback:
    """Stop when a variant's safety metric passes both limits against control."""

    max_ratio: float  # times the control group's value
    floor: float  # and never below this, so tiny rates cannot trip it
    min_impressions: int = 500  # needed in each group before comparing

    def __post_init__(self) -> None:
        if not 1.0 < self.max_ratio <= 3.0:
            raise ValueError("max_ratio must be above 1 and at most 3")
        if not 0 < self.floor <= 50:
            raise ValueError("floor must be above 0 and at most 50 per 1,000")
        if not 100 <= self.min_impressions <= 10_000:
            raise ValueError("min_impressions must be between 100 and 10,000")


@dataclass(frozen=True)
class Variant:
    name: str
    percent: int
    weights: dict[str, float]

    def __post_init__(self) -> None:
        if not _NAME.fullmatch(self.name) or self.name == CONTROL:
            raise ValueError(f"bad variant name {self.name!r}")
        if set(self.weights) != set(WEIGHTS) or any(w < 0 for w in self.weights.values()):
            raise ValueError("a variant sets every ranking weight, none below zero")
        if abs(sum(self.weights.values()) - 1) > 1e-6:
            raise ValueError("ranking weights add up to 1")
        if self.weights["significance"] > WEIGHTS["significance"]:
            raise ValueError("trade size may not count for more than it does today")


@dataclass(frozen=True)
class Experiment:
    name: str
    start: datetime  # naive UTC
    end: datetime
    primary_metric: str
    safety_metric: str
    rollback: Rollback
    variants: tuple[Variant, ...]

    def __post_init__(self) -> None:
        if not _NAME.fullmatch(self.name):
            raise ValueError(f"bad experiment name {self.name!r}")
        if not timedelta(0) < self.end - self.start <= MAX_DURATION:
            raise ValueError("an experiment runs for at most 28 days")
        if self.primary_metric not in PRIMARY_METRICS:
            raise ValueError(f"{self.primary_metric!r} is not an allowed goal")
        if self.safety_metric not in SAFETY_METRICS:
            raise ValueError(f"{self.safety_metric!r} is not a safety metric")
        if not isinstance(self.rollback, Rollback):
            raise ValueError("an experiment needs a rollback condition")
        names = [variant.name for variant in self.variants]
        if not names or len(set(names)) != len(names):
            raise ValueError("variants need distinct names")
        shares = [variant.percent for variant in self.variants]
        if any(share < 1 for share in shares) or sum(shares) > 50:
            raise ValueError("at least half of viewers stay in control")

    @property
    def state_key(self) -> str:
        return f"experiment:{self.name}"

    def assign(self, user_id: int) -> str:
        """The same variant for the whole experiment, from the key at its start.

        The key in use today would not do: it changes every 30 days, which would
        move people between groups halfway.
        """
        key = viewer_key(user_id, key_period(self.start))
        slot = int(hashlib.sha256(f"{self.name}:{key}".encode()).hexdigest(), 16) % 100
        for variant in self.variants:
            if slot < variant.percent:
                return variant.name
            slot -= variant.percent
        return CONTROL


# Add an experiment here, with its reasoning in docs/architecture/SOCIAL_METRICS.md.
EXPERIMENTS: tuple[Experiment, ...] = ()


def scheduled(now: datetime) -> Optional[Experiment]:
    """The experiment whose dates include ``now``. The first one wins an overlap."""
    return next((e for e in EXPERIMENTS if e.start <= now < e.end), None)


def running(session: Session, now: datetime) -> Optional[Experiment]:
    """The scheduled experiment, unless anything about its safety is in doubt."""
    experiment = scheduled(now)
    if experiment is None or not metrics_ready():
        return None
    state = session.get(SocialMetricState, experiment.state_key)
    if state is None or state.active or state.checked_at is None:
        return None
    return experiment if now - state.checked_at <= MAX_UNCHECKED else None


def variant_label(session: Session, user_id: int, now: datetime) -> Optional[str]:
    experiment = running(session, now)
    return f"{experiment.name}:{experiment.assign(user_id)}" if experiment else None


def weights_for(session: Session, user_id: int, now: datetime) -> dict[str, float]:
    """Ranking weights for one viewer. ``ranking.WEIGHTS`` unless told otherwise."""
    experiment = running(session, now)
    if experiment is None:
        return WEIGHTS
    chosen = experiment.assign(user_id)
    return next((v.weights for v in experiment.variants if v.name == chosen), WEIGHTS)


def should_roll_back(
    rule: Rollback, control: tuple[int, int, int], variant: tuple[int, int, int]
) -> bool:
    """Compare (interventions, impressions, people) of a variant with control."""
    if min(control[1], variant[1]) < rule.min_impressions or min(control[2], variant[2]) < 5:
        return False
    limit = max(rule.floor, rule.max_ratio * 1000 * control[0] / control[1])
    return 1000 * variant[0] / variant[1] > limit
