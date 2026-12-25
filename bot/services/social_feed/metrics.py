"""Quality, funnel and safety numbers for the social feed, and its alerts.

Everything is computed when asked for. Usage events supply what only the client
sees; follows, mutes, sharing and trades come from their own tables. The two meet
in memory by working out each user's key again, and the pairing is never stored
or returned.

No number here is a profit, a balance or a traded amount. Postgres only.
"""

from __future__ import annotations

import time
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.services.social_feed import experiments
from bot.services.social_feed import metric_sources as sources
from bot.services.social_feed.metric_events import (
    ACTION,
    IMPACT_BANDS,
    IMPRESSION,
    KEY_PERIOD_DAYS,
    OPEN,
    QUOTE_FAILED,
    QUOTE_OK,
    QUOTE_REQUESTED,
    key_period,
    keys_for_users,
    metrics_ready,
)
from bot.services.social_feed.metric_sources import Fact
from bot.services.social_feed.publisher import signed_before_consent, unpublished_trades
from bot.services.social_feed.serialize import iso
from bot.utils.redis_cache import redis_cache

# A group smaller than this is not reported, because it would describe people.
MIN_PEOPLE = 5

HEARTBEAT_KEY = "service:social_event_publisher:heartbeat"
# The publisher writes its heartbeat with this lifetime, so a longer limit would
# never be reached.
HEARTBEAT_STALE_SECONDS = 90
UNPUBLISHED_STALE_SECONDS = 300
MAX_UNPUBLISHED_ROWS = 1000

BASELINE = timedelta(days=7)
# The shortest window with enough data is used, so a busy feed is judged on the
# last hour or two and a quiet one still gets an answer.
ALERT_WINDOW_HOURS = (2, 6, 24)
CONVERSION_FLOOR = 0.5  # of the baseline
# Below this many expected conversions a halving can be chance.
MIN_EXPECTED = 20
SAFETY_FLOOR = 20.0  # interventions per 1,000 impressions
SAFETY_RATIO = 2.0  # times the baseline
MIN_INTERVENTIONS = 10

CONVERSIONS = {
    # alert detail -> (numerator, denominator)
    "impression_to_action": (ACTION, IMPRESSION),
    "action_to_quote": (QUOTE_OK, ACTION),
}


def _hour(at: datetime) -> datetime:
    return at.replace(minute=0, second=0, microsecond=0)


def _rate(numerator: Optional[int], denominator: int, people: int, per: int = 1) -> dict:
    """A share with what it was divided by. No value without enough people."""
    if numerator is None:
        return {"value": None, "of": denominator, "why": "not_measured"}
    if people < MIN_PEOPLE:
        return {"value": None, "of": None, "why": "too_few_people" if people else "no_data"}
    if not denominator:
        return {"value": None, "of": 0, "why": "no_data"}
    return {"value": round(per * numerator / denominator, 4), "of": denominator, "why": None}


# -- feed health -------------------------------------------------------------


async def publisher_age_seconds() -> Optional[float]:
    """Seconds since the publisher last reported, ``inf`` if never.

    None means it cannot be told: without Redis this process only sees its own
    memory, and the publisher may run in another one.
    """
    last = await redis_cache.get(HEARTBEAT_KEY)
    if last is None:
        return float("inf") if await redis_cache.ping() else None
    try:
        return max(0.0, time.time() - float(last))
    except (TypeError, ValueError):
        return float("inf")


def _unpublished(session: Session, now: datetime) -> dict:
    """Swaps that should be on the feed and are not, by the publisher's own rule."""
    rows = unpublished_trades(session, now).limit(MAX_UNPUBLISHED_ROWS).all()
    ages = [
        (now - (swap.completed_at or swap.updated_at or swap.created_at).replace(tzinfo=None))
        for swap, preference in rows
        if not signed_before_consent(swap, preference)
    ]
    return {
        "count": len(ages),
        "atLeast": len(rows) == MAX_UNPUBLISHED_ROWS,
        "oldestSeconds": round(max(ages).total_seconds()) if ages else 0,
    }


def _feed_health(session: Session, now: datetime, since: datetime, until: datetime) -> dict:
    window = {"since": since, "until": until}
    row = session.execute(
        text("""
            SELECT
              count(*) FILTER (WHERE event_type IN ('swap.completed', 'copy.completed')) trades,
              count(DISTINCT actor_user_id) FILTER (
                WHERE event_type IN ('swap.completed', 'copy.completed')) traders,
              count(*) FILTER (WHERE event_type = 'token.momentum') momentum,
              count(*) FILTER (WHERE event_type = 'swap.corrected') corrections,
              count(*) FILTER (WHERE event_type = 'swap.retracted') retractions,
              count(*) FILTER (WHERE event_type = 'actor.withdrawn') withdrawals,
              percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY
                CASE WHEN event_type IN ('swap.completed', 'copy.completed')
                THEN extract(epoch FROM published_at - occurred_at)::float8 END) latency
            FROM social_trade_events
            WHERE published_at >= :since AND published_at < :until
            """),
        window,
    ).one()
    duplicates = session.execute(
        text("""
            SELECT coalesce(sum(extra), 0) FROM (
              SELECT count(*) - 1 extra FROM social_trade_events
              WHERE published_at >= :since AND published_at < :until
                AND event_type IN ('swap.completed', 'copy.completed')
              GROUP BY source_swap_id HAVING count(*) > 1
            ) repeated
            """),
        window,
    ).scalar()
    sharing = session.execute(
        text("""
            SELECT count(*), count(*) FILTER (WHERE p.share_trades_since >= :since)
            FROM social_preferences p JOIN trader_profiles t ON t.user_id = p.user_id
            WHERE p.share_trades AND t.is_public
            """),
        window,
    ).one()
    days = max((until - since).total_seconds() / 86400, 1 / 24)

    def per_trade(count: int) -> dict:
        return {"value": round(count / row.trades, 4) if row.trades else None, "of": row.trades}

    p50, p95 = row.latency or (None, None)
    return {
        "unpublished": _unpublished(session, now),
        # From the swap settling to its card being in the stream.
        "publishDelaySeconds": {
            "p50": None if p50 is None else round(p50, 1),
            "p95": None if p95 is None else round(p95, 1),
            "of": row.trades,
        },
        "trades": row.trades,
        "tradesPerDay": round(row.trades / days, 2),
        "momentumCards": row.momentum,
        "duplicateRate": per_trade(int(duplicates)),
        "correctionRate": per_trade(row.corrections),
        "retractionRate": per_trade(row.retractions),
        "sharing": {
            "tradersSharing": sharing[0],
            "tradersPublished": row.traders,
            "switchedOn": sharing[1],
            "switchedOff": row.withdrawals,
        },
    }


# -- funnel ------------------------------------------------------------------


@dataclass
class Cell:
    """One group of viewers and what they did."""

    people: int = 0
    counts: dict[str, int] = field(default_factory=dict)
    people_by_name: dict[str, int] = field(default_factory=dict)
    facts: dict[str, int] = field(default_factory=lambda: defaultdict(int))


DIMENSIONS = {
    "feed": "byFeed",
    "chain": "byChain",
    "viewer_cohort": "byViewer",
    "copy_mode": "byCopyMode",
    "variant": "byVariant",
}
# A mute or a block names a trader or a token, not a card, so it cannot be tied to
# a feed or a chain. These groups count only what was done to a card.
CARD_DIMENSIONS = ("feed", "chain")

Cells = dict[tuple[str, Optional[str]], Cell]


def _cells(session: Session, since: datetime, until: datetime) -> Cells:
    """Event counts for everyone and for each value of each dimension."""
    # COLLATE "C" because sorting the keys by locale rules is several times slower.
    columns = ", ".join(DIMENSIONS)
    sets = ", ".join(f"({c}), ({c}, name)" for c in DIMENSIONS)
    rows = session.execute(
        text(f"""
            SELECT {columns}, name, GROUPING({columns}, name) mask,
                   sum(weight) total, count(DISTINCT viewer_key COLLATE "C") people
            FROM social_metric_events WHERE hour >= :since AND hour < :until
            GROUP BY GROUPING SETS ((), (name), {sets})
            """),
        {"since": since, "until": until},
    )
    cells: Cells = {("all", None): Cell()}
    names = list(DIMENSIONS)
    for row in rows:
        # A clear bit means the column is part of this group.
        present = [c for i, c in enumerate(names) if not row.mask >> (len(names) - i) & 1]
        value = getattr(row, present[0]) if present else None
        if present and value is None:
            continue
        cell = cells.setdefault((present[0] if present else "all", value), Cell())
        if row.mask & 1:
            cell.people = row.people
        else:
            cell.counts[row.name] = int(row.total)
            cell.people_by_name[row.name] = row.people
    return cells


def _add_facts(
    session: Session, cells: Cells, facts: Iterable[Fact], since: datetime, until: datetime
) -> None:
    """Credit each fact to the groups its viewer, and its card, belong to."""
    facts = list(facts)
    owners = keys_for_users((fact.user_id for fact in facts), since, until)
    if not owners:
        return
    params = {"since": since, "until": until, "keys": list(owners)}
    viewers = {
        owners[row.viewer_key]: row
        for row in session.execute(
            text("""
                SELECT viewer_key, min(viewer_cohort) viewer_cohort, max(copy_mode) copy_mode,
                       max(variant) variant
                FROM social_metric_events
                WHERE viewer_key = ANY(:keys) AND hour >= :since AND hour < :until
                GROUP BY viewer_key
                """),
            params,
        )
    }
    roots = list({fact.root_id for fact in facts if fact.root_id})
    shown = {}
    if roots:
        shown = {
            (owners[row.viewer_key], row.root_id): row
            for row in session.execute(
                text("""
                    SELECT DISTINCT ON (viewer_key, root_id)
                           viewer_key, root_id, feed, chain, weight
                    FROM social_metric_events
                    WHERE viewer_key = ANY(:keys) AND root_id = ANY(:roots)
                      AND name = 'impression' AND hour >= :since AND hour < :until
                    ORDER BY viewer_key, root_id, hour
                    """),
                {**params, "roots": roots},
            )
        }
    for fact in facts:
        cells[("all", None)].facts[fact.kind] += 1
        viewer = viewers.get(fact.user_id)
        for name in ("viewer_cohort", "copy_mode", "variant") if viewer else ():
            cell = cells.get((name, getattr(viewer, name)))
            if cell is not None:
                cell.facts[fact.kind] += 1
        card = shown.get((fact.user_id, fact.root_id))
        for name in CARD_DIMENSIONS if card else ():
            cell = cells.get((name, getattr(card, name)))
            if cell is not None:
                # The impression stands for ``weight`` like it, and so does this.
                cell.facts[fact.kind] += card.weight


SAFETY_KINDS = ("mute_trader", "mute_token", "not_interested", "report", "block")
CARD_SAFETY_KINDS = ("not_interested", "report")


def _funnel(cell: Cell, missing: set[str], safety_kinds: tuple[str, ...]) -> dict:
    """One group's numbers, or only the fact that it is too small to show."""
    if cell.people < MIN_PEOPLE:
        return {"suppressed": True}
    count, people = cell.counts.get, cell.people_by_name.get
    fact = lambda kind: None if kind in missing else cell.facts.get(kind, 0)  # noqa: E731
    ok, failed = count(QUOTE_OK, 0), count(QUOTE_FAILED, 0)
    paper, live = fact("paper"), fact("live")
    return {
        "suppressed": False,
        "viewers": cell.people,
        "counts": {
            "impressions": count(IMPRESSION, 0),
            "opens": count(OPEN, 0),
            "actions": count(ACTION, 0),
            "quotesRequested": count(QUOTE_REQUESTED, 0),
            "quotesShown": ok,
            "quotesFailed": failed,
            "paperTrades": paper,
            "liveTrades": live,
        },
        "openRate": _rate(count(OPEN, 0), count(IMPRESSION, 0), people(IMPRESSION, 0)),
        "actionRate": _rate(count(ACTION, 0), count(IMPRESSION, 0), people(IMPRESSION, 0)),
        "quoteSuccessRate": _rate(
            ok, ok + failed, max(people(QUOTE_OK, 0), people(QUOTE_FAILED, 0))
        ),
        "quoteToPaperRate": _rate(paper, ok, people(QUOTE_OK, 0)),
        "quoteToLiveRate": _rate(live, ok, people(QUOTE_OK, 0)),
        "safetyPer1000": _rate(
            sum(cell.facts.get(kind, 0) for kind in safety_kinds),
            count(IMPRESSION, 0),
            people(IMPRESSION, 0),
            per=1000,
        ),
    }


def _hide_small(groups: dict[str, Cell]) -> set[str]:
    """Which groups to hide. Never just one, or it could be found by subtraction."""
    hidden = {name for name, cell in groups.items() if cell.people < MIN_PEOPLE}
    if len(hidden) == 1 and len(groups) > 1:
        hidden.add(min(groups.keys() - hidden, key=lambda name: groups[name].people))
    return hidden


def _breakdown(cells: Cells, dimension: str, missing: set[str]) -> dict:
    groups = {value: cell for (name, value), cell in cells.items() if name == dimension}
    hidden = _hide_small(groups)
    kinds = CARD_SAFETY_KINDS if dimension in CARD_DIMENSIONS else SAFETY_KINDS
    return {
        value: {"suppressed": True} if value in hidden else _funnel(cell, missing, kinds)
        for value, cell in sorted(groups.items())
    }


def _choices(session: Session, column: str, name: str, since: datetime, until: datetime) -> dict:
    rows = session.execute(
        text(
            f"SELECT {column} choice, count(*), count(DISTINCT viewer_key) "
            "FROM social_metric_events WHERE name = :name AND hour >= :since AND hour < :until "
            f"GROUP BY {column}"
        ),
        {"name": name, "since": since, "until": until},
    )
    return {
        choice or "not_given": count if people >= MIN_PEOPLE else None
        for choice, count, people in rows
    }


# -- activation and return ---------------------------------------------------


def _activation(
    session: Session, since: datetime, until: datetime, swaps: list, paper: Optional[list[Fact]]
) -> dict:
    """Of people whose first day on the feed is in the window, how far they got."""
    window = {"since": since, "until": until}
    first_seen, acted = {}, 0
    for row in session.execute(
        text("""
            SELECT viewer_key, min(hour) FILTER (WHERE name = 'feed_view') first_view,
                   bool_or(name = 'action') acted
            FROM social_metric_events
            WHERE viewer_cohort = 'new' AND hour >= :since AND hour < :until
            GROUP BY viewer_key
            """),
        window,
    ):
        if row.first_view is not None:
            first_seen[row.viewer_key] = row.first_view
            acted += row.acted

    def reached(last_time_by_user: dict[int, datetime]) -> int:
        keys = keys_for_users(last_time_by_user, since, until)
        return sum(
            1
            for key, user_id in keys.items()
            if key in first_seen and last_time_by_user[user_id] >= first_seen[key]
        )

    follows = session.execute(
        text(
            "SELECT follower_id, max(created_at) FROM social_follows "
            "WHERE created_at >= :since AND created_at < :until GROUP BY follower_id"
        ),
        window,
    ).all()
    papered = None if paper is None else reached({fact.user_id: fact.at for fact in paper})
    viewers = len(first_seen)
    return {
        "firstTimeViewers": viewers if viewers >= MIN_PEOPLE else None,
        "followRate": _rate(
            reached({user: at.replace(tzinfo=None) for user, at in follows}), viewers, viewers
        ),
        "actionRate": _rate(acted, viewers, viewers),
        "paperRate": _rate(papered, viewers, viewers),
        # Any completed swap after the first look, from a card or not.
        "swappedAfterRate": _rate(
            reached({s.user_id: s.last_completed_at.replace(tzinfo=None) for s in swaps}),
            viewers,
            viewers,
        ),
    }


def _returned(session: Session, now: datetime, days: int) -> dict:
    """People back on the feed exactly ``days`` after their first day.

    Uses the last seven first days that are old enough. A first day whose return
    day falls under the next key is left out, because the two cannot be compared.
    """
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    candidates = [today - timedelta(days=days + offset) for offset in range(1, 8)]
    usable = [d for d in candidates if key_period(d) == key_period(d + timedelta(days=days))]
    cohort = back = 0
    if usable:
        cohort, back = session.execute(
            text("""
                WITH firsts AS (
                  SELECT DISTINCT viewer_key, date_trunc('day', hour) first_day
                  FROM social_metric_events
                  WHERE name = 'feed_view' AND viewer_cohort = 'new'
                    AND hour >= :oldest AND hour < :newest
                )
                SELECT count(*), count(*) FILTER (WHERE EXISTS (
                  SELECT 1 FROM social_metric_events later
                  WHERE later.viewer_key = firsts.viewer_key
                    AND later.hour >= first_day + make_interval(days => :days)
                    AND later.hour < first_day + make_interval(days => :days + 1)
                    AND later.name = 'feed_view'))
                FROM firsts WHERE first_day = ANY(:usable)
                """),
            {
                "oldest": min(usable),
                "newest": max(usable) + timedelta(days=1),
                "days": days,
                "usable": usable,
            },
        ).one()
    return {**_rate(back, cohort, cohort), "firstDaysLeftOut": len(candidates) - len(usable)}


# -- execution ---------------------------------------------------------------


def _execution(
    session: Session,
    since: datetime,
    until: datetime,
    swaps: list,
    linked: Optional[list],
    paper: Optional[list[Fact]],
) -> dict:
    """Swaps by people who used the feed: tied to a card, or marked direct."""
    keys = keys_for_users((row.user_id for row in swaps), since, until)
    seen = set()
    if keys:
        seen = {
            keys[row[0]]
            for row in session.execute(
                text(
                    "SELECT DISTINCT viewer_key FROM social_metric_events "
                    "WHERE viewer_key = ANY(:keys) AND hour >= :since AND hour < :until"
                ),
                {"keys": list(keys), "since": since, "until": until},
            )
        }
    mine = [row for row in swaps if row.user_id in seen]
    total = sum(row.completed for row in mine)
    known = all(row.from_card is not None for row in swaps) and linked is not None
    from_card = sum(row.from_card or 0 for row in mine)
    enough = len(mine) >= MIN_PEOPLE
    out = {
        "swappers": len(mine) if enough else None,
        "completedSwaps": total if enough else None,
        "attribution": None,
        # Not one or the other until there is an intents table to tell them apart.
        "directOrUnknown": total if enough and not known else None,
        "received": None,
        "failureRate": {"value": None, "of": None, "why": "not_measured"},
    }
    first_paper: dict[int, datetime] = {}
    for fact in paper or ():
        first_paper[fact.user_id] = min(fact.at, first_paper.get(fact.user_id, fact.at))
    went_live = sum(
        row.user_id in first_paper
        and row.last_completed_at.replace(tzinfo=None) >= first_paper[row.user_id]
        for row in swaps
    )
    # People, not trades: who made a real swap after a paper trade from a card.
    out["paperToLiveRate"] = _rate(
        None if paper is None else went_live, len(first_paper), len(first_paper)
    )
    if known:
        if enough:
            out["attribution"] = {"fromCard": from_card, "direct": total - from_card}
        ended = [swap for swap in linked if swap.status in ("completed", "failed", "cancelled")]
        out["failureRate"] = _rate(
            sum(swap.status != "completed" for swap in ended),
            len(ended),
            len({swap.user_id for swap in ended}),
        )
        shortfalls = sorted(
            (1 - swap.received_ratio) * 100 for swap in linked if swap.received_ratio is not None
        )
        measured = {swap.user_id for swap in linked if swap.received_ratio is not None}
        if len(measured) >= MIN_PEOPLE:
            out["received"] = {
                # Percent below the quote. Negative means better than quoted.
                "shortfallPercentP50": round(shortfalls[(len(shortfalls) - 1) // 2], 3),
                "shortfallPercentP95": round(shortfalls[int((len(shortfalls) - 1) * 0.95)], 3),
                "of": len(shortfalls),
            }
    return out


# -- alerts ------------------------------------------------------------------


def _alert(name: str, status: str, **details) -> dict:
    base = {"detail": None, "threshold": None, "observed": None, "baseline": None, "window": None}
    return {"name": name, "status": status, **base, **details}


def feed_alert(session: Session, now: datetime, publisher_age: Optional[float]) -> dict:
    """Has the feed stopped moving while there is something to publish?"""
    backlog = _unpublished(session, now)
    silent = publisher_age is not None and publisher_age > HEARTBEAT_STALE_SECONDS
    late = backlog["oldestSeconds"] > UNPUBLISHED_STALE_SECONDS
    status = "firing" if silent or late else "ok"
    if sources.publishing_paused(session):
        status = "paused"
    return _alert(
        "feed_stale",
        status,
        detail=("no_heartbeat" if silent else "unpublished_trades") if silent or late else None,
        threshold={
            "heartbeatSeconds": HEARTBEAT_STALE_SECONDS,
            "unpublishedSeconds": UNPUBLISHED_STALE_SECONDS,
        },
        observed={
            "heartbeatSeconds": (
                None if publisher_age in (None, float("inf")) else round(publisher_age)
            ),
            "heartbeatSeen": publisher_age != float("inf") if publisher_age is not None else None,
            "unpublished": backlog["count"],
            "oldestUnpublishedSeconds": backlog["oldestSeconds"],
        },
        window="now",
    )


def _totals(session: Session, since: datetime, until: datetime) -> dict[str, tuple[int, int]]:
    rows = session.execute(
        text(
            "SELECT name, sum(weight), count(DISTINCT viewer_key) FROM social_metric_events "
            "WHERE hour >= :since AND hour < :until AND name IN "
            "('impression', 'action', 'quote_ok') GROUP BY name"
        ),
        {"since": since, "until": until},
    )
    return {name: (int(total), people) for name, total, people in rows}


def _interventions(session: Session, since: datetime, until: datetime) -> list[Fact]:
    return (
        sources.signals(session, since, until)
        + (sources.reports(session, since, until) or [])
        + (sources.blocks(session, since, until) or [])
    )


def usage_alerts(session: Session, now: datetime) -> list[dict]:
    """Conversion and safety over the last hours, against the seven days before."""
    until = now
    none = (0, 0)
    recent, baselines = {}, {}

    def load(hours: int) -> tuple[dict, dict, datetime]:
        start = _hour(now) - timedelta(hours=hours)
        if hours not in recent:
            recent[hours] = _totals(session, start, until)
            baselines[hours] = _totals(session, start - BASELINE, start)
        return recent[hours], baselines[hours], start

    alerts = []
    for detail, (top, bottom) in CONVERSIONS.items():
        result = _alert("conversion_drop", "not_enough_data", detail=detail)
        for hours in ALERT_WINDOW_HOURS:
            current, before, _start = load(hours)
            if not before.get(bottom, none)[0]:
                continue
            baseline = before.get(top, none)[0] / before[bottom][0]
            size, people = current.get(bottom, none)
            if baseline * size < MIN_EXPECTED or people < MIN_PEOPLE:
                continue
            observed = current.get(top, none)[0] / size
            result = _alert(
                "conversion_drop",
                "firing" if observed < CONVERSION_FLOOR * baseline else "ok",
                detail=detail,
                threshold=round(CONVERSION_FLOOR * baseline, 4),
                observed=round(observed, 4),
                baseline=round(baseline, 4),
                window=f"{hours}h",
            )
            break
        alerts.append(result)

    result = _alert("safety_spike", "not_enough_data")
    for hours in ALERT_WINDOW_HOURS:
        current, before, start = load(hours)
        size, people = current.get(IMPRESSION, none)
        if size < 1000 * MIN_INTERVENTIONS / SAFETY_FLOOR or people < MIN_PEOPLE:
            continue
        facts = _interventions(session, start, until)
        observed = 1000 * len(facts) / size
        earlier = before.get(IMPRESSION, none)[0]
        baseline = None
        if earlier:
            baseline = 1000 * len(_interventions(session, start - BASELINE, start)) / earlier
        limit = max(SAFETY_FLOOR, SAFETY_RATIO * (baseline or 0))
        # Several people, so that one person clearing out their feed is not a spike.
        widespread = len({fact.user_id for fact in facts}) >= MIN_PEOPLE
        firing = observed > limit and len(facts) >= MIN_INTERVENTIONS and widespread
        result = _alert(
            "safety_spike",
            "firing" if firing else "ok",
            detail="interventions_per_1000_impressions",
            threshold=round(limit, 2),
            observed=round(observed, 2),
            baseline=None if baseline is None else round(baseline, 2),
            window=f"{hours}h",
        )
        break
    return [*alerts, result]


# -- experiments -------------------------------------------------------------


def experiment_result(session: Session, now: datetime) -> Optional[dict]:
    """The scheduled experiment's safety metric per group, and whether it trips."""
    experiment = experiments.scheduled(now)
    if experiment is None:
        return None
    names = [experiments.CONTROL, *(variant.name for variant in experiment.variants)]
    seen = {
        row.variant.partition(":")[2]: (int(row.total), row.people)
        for row in session.execute(
            text(
                "SELECT variant, sum(weight) total, count(DISTINCT viewer_key) people "
                "FROM social_metric_events WHERE name = 'impression' AND variant = ANY(:labels) "
                "AND hour >= :since AND hour < :until GROUP BY variant"
            ),
            {
                "labels": [f"{experiment.name}:{name}" for name in names],
                "since": _hour(experiment.start),
                "until": now,
            },
        )
    }
    actions: dict[str, int] = defaultdict(int)
    for fact in _interventions(session, experiment.start, now):
        actions[experiment.assign(fact.user_id)] += 1
    groups = {name: (actions[name], *seen.get(name, (0, 0))) for name in names}
    tripped = [
        name
        for name in names[1:]
        if experiments.should_roll_back(
            experiment.rollback, groups[experiments.CONTROL], groups[name]
        )
    ]
    return {
        "name": experiment.name,
        "stateKey": experiment.state_key,
        "primaryMetric": experiment.primary_metric,
        "safetyMetric": experiment.safety_metric,
        "rollback": {
            "maxRatio": experiment.rollback.max_ratio,
            "floorPer1000": experiment.rollback.floor,
            "minImpressions": experiment.rollback.min_impressions,
        },
        "running": experiments.running(session, now) is not None,
        "tripped": tripped,
        "groups": {
            name: _rate(count, impressions, people, per=1000)
            for name, (count, impressions, people) in groups.items()
        },
    }


# -- the report --------------------------------------------------------------


def report(
    session: Session, hours: int, publisher_age: Optional[float], now: Optional[datetime] = None
) -> dict:
    """Everything for one window. Usage rows are hourly, so it starts on the hour."""
    now = now or datetime.utcnow()
    since, until = _hour(now - timedelta(hours=hours)), now
    if session.get_bind().dialect.name == "postgresql":
        session.execute(text("SET LOCAL statement_timeout = '20s'"))

    reports = sources.reports(session, since, until)
    blocks = sources.blocks(session, since, until)
    paper = sources.paper_trades(session, since, until)
    linked = sources.linked_swaps(session, since, until)
    signals = sources.signals(session, since, until)
    swaps = sources.swaps_by_user(session, since, until)
    notifications = sources.notification_stats(session, since)
    optional = {"report": reports, "block": blocks, "paper": paper, "live": linked}
    missing = {kind for kind, found in optional.items() if found is None}

    live = [
        Fact("live", swap.user_id, swap.root_id)
        for swap in linked or ()
        if swap.status == "completed"
    ]
    cells = _cells(session, since, until)
    _add_facts(
        session,
        cells,
        [*signals, *(reports or ()), *(blocks or ()), *(paper or ()), *live],
        since,
        until,
    )
    recording = metrics_ready()
    done = cells[("all", None)].facts
    names = {
        "reports": reports,
        "blocks": blocks,
        "paperTrades": paper,
        "attribution": linked,
        "notifications": notifications,
    }
    return {
        "window": {
            "hours": hours,
            "since": iso(since),
            "until": iso(until),
            # People active on both sides of a key change count twice.
            "spansKeyChange": key_period(since) != key_period(until),
        },
        "recording": recording,
        "minimumPeople": MIN_PEOPLE,
        "notMeasured": sorted(
            [name for name, found in names.items() if found is None]
            + ([] if recording else ["usageEvents"])
        ),
        "feed": _feed_health(session, now, since, until),
        "activation": _activation(session, since, until, swaps, paper),
        "returnRate": {"d1": _returned(session, now, 1), "d7": _returned(session, now, 7)},
        "funnel": _funnel(cells[("all", None)], missing, SAFETY_KINDS),
        **{
            title: _breakdown(cells, column, missing)
            for column, title in DIMENSIONS.items()
            if column != "variant" or experiments.EXPERIMENTS
        },
        "quotes": {
            "failureReasons": _choices(session, "reason", QUOTE_FAILED, since, until),
            "impactPercent": {
                band: count
                for band, count in _choices(session, "impact", QUOTE_OK, since, until).items()
                if band in (*IMPACT_BANDS, "not_given")
            },
        },
        "execution": _execution(session, since, until, swaps, linked, paper),
        "safety": {
            "muteTrader": done["mute_trader"],
            "muteToken": done["mute_token"],
            "hiddenCards": done["not_interested"],
            "reports": None if reports is None else len(reports),
            "blocks": None if blocks is None else len(blocks),
        },
        "notifications": notifications,
        "experiment": experiment_result(session, now),
        "alerts": [feed_alert(session, now, publisher_age), *usage_alerts(session, now)],
        "impressionsSampledOneIn": settings.SOCIAL_METRICS_IMPRESSION_ONE_IN,
        "keyPeriodDays": KEY_PERIOD_DAYS,
    }
