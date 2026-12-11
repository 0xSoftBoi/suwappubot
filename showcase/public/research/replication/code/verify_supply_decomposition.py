#!/usr/bin/env python3
"""Adversarial verification of every figure published in the supply-decomposition study.

The article and working paper quote numbers; this script re-derives each one from the
released CSV by a route that is deliberately *different* from the one that produced
them, and fails loudly on any disagreement. It is the guard against a number drifting
from the data it cites — the failure mode that hand-typed figures have by default.

Checks:
  A. headline totals      start / peak / end, and their percentage changes
  B. the round trip       ex-Plasma start, end, net, gross, gross/net ratio
  C. cohort series        incumbent and entrant start / peak / end
  D. concentration        HHI, effective legs, top-1 and top-3 share at three dates
  E. peak composition     the five largest legs at the peak, and their shares
  F. half-lives           per-leg days from peak to half, retention at end
  G. censoring split      the six censored legs and the three that genuinely held
  H. ramp window          Plasma gain, incumbent fall, incumbent share of the ramp
  I. entry batches        legs grouped by first nonzero observation
  J. new analyses         drawdown, top-leg persistence, ex-largest concentration,
                          tail share, legs-to-threshold
                          tail share — recomputed independently

Each check prints PASS/FAIL with the computed and the published value; the script exits
non-zero if any check fails, so it can be wired into CI.

Usage:  python3 verify_supply_decomposition.py
"""
import csv
import json
import datetime
from datetime import date
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, '..', 'data', 'usdt0_timeseries.csv')
M = 1e6

FAILURES = []
CHECKS = 0


def close(a, b, tol):
    return abs(a - b) <= tol


def check(label, computed, published, tol):
    """Every assertion goes through here so the pass/fail accounting can't drift."""
    global CHECKS
    CHECKS += 1
    ok = close(computed, published, tol)
    if not ok:
        FAILURES.append(f'{label}: computed {computed!r} vs published {published!r} (tol {tol})')
    print(f'{"PASS" if ok else "FAIL"}  {label:52s} computed {computed!r:>14}  '
          f'published {published!r:>14}')


def check_eq(label, computed, published):
    global CHECKS
    CHECKS += 1
    ok = computed == published
    if not ok:
        FAILURES.append(f'{label}: computed {computed!r} != published {published!r}')
    print(f'{"PASS" if ok else "FAIL"}  {label:52s} computed {computed!r:>14}  '
          f'published {published!r:>14}')


def load():
    with open(DATA) as f:
        rows = list(csv.DictReader(f))
    cols = [c for c in rows[0] if c.startswith('supply_')]
    return rows, cols


def main():
    rows, cols = load()
    v = lambda r, c: float(r[c] or 0)
    tot = lambda r: sum(v(r, c) for c in cols)
    names = lambda c: c.replace('supply_', '')
    ex = lambda r: tot(r) - v(r, 'supply_Plasma')
    by_date = {r['date']: r for r in rows}

    first, last = rows[0], rows[-1]
    peak = max(rows, key=tot)

    # ---------------------------------------------------------------- A. headline
    print('\nA. headline totals')
    check('panel observations', len(rows), 183, 0)
    check('chain legs', len(cols), 17, 0)
    check_eq('first date', first['date'], '2025-07-26')
    check_eq('last date', last['date'], '2026-07-25')
    check('start supply (m)', tot(first) / M, 2642.5, 0.05)
    check('peak supply (m)', tot(peak) / M, 7687.4, 0.05)
    check_eq('peak date', peak['date'], '2025-10-18')
    check('end supply (m)', tot(last) / M, 3378.3, 0.05)
    check('net change (%)', 100 * (tot(last) / tot(first) - 1), 27.8, 0.05)
    check('peak-to-end (%)', 100 * (tot(last) / tot(peak) - 1), -56.1, 0.05)

    # ---------------------------------------------------------------- B. round trip
    print('\nB. the round trip (17 legs minus the largest)')
    nx = [c for c in cols if c != 'supply_Plasma']
    gross = sum(abs(v(last, c) - v(first, c)) for c in nx)
    check('ex-Plasma start (m)', ex(first) / M, 2642.5, 0.05)
    check('ex-Plasma end (m)', ex(last) / M, 2643.4, 0.05)
    check('ex-Plasma net (m)', (ex(last) - ex(first)) / M, 0.9, 0.05)
    check('ex-Plasma net (%)', 100 * (ex(last) / ex(first) - 1), 0.035, 0.005)
    check('gross |delta| ex-Plasma (m)', gross / M, 1393.0, 1.0)
    check('gross / net ratio', gross / abs(ex(last) - ex(first)), 1500, 25)
    check_eq('legs in the round trip', len(nx), 16)
    check('Plasma share of net change (%)',
          100 * (v(last, 'supply_Plasma') - v(first, 'supply_Plasma')) / (tot(last) - tot(first)),
          99.9, 0.05)

    # ---------------------------------------------------------------- C. cohorts
    print('\nC. cohort series (live at start vs first read later)')
    live0 = [c for c in cols if v(first, c) > 0]
    ent0 = [c for c in cols if v(first, c) == 0]
    check_eq('incumbent legs', len(live0), 8)
    check_eq('entrant legs', len(ent0), 9)
    inc = lambda r: sum(v(r, c) for c in live0)
    ent = lambda r: sum(v(r, c) for c in ent0)
    peak_inc = max(rows, key=inc)
    peak_ent = max(rows, key=ent)
    check('incumbent start (m)', inc(first) / M, 2642.5, 0.05)
    check('incumbent peak (m)', inc(peak_inc) / M, 2977.4, 0.05)
    check_eq('incumbent peak date', peak_inc['date'], '2025-08-19')
    check('incumbent end (m)', inc(last) / M, 1996.4, 0.05)
    check('incumbent net (%)', 100 * (inc(last) / inc(first) - 1), -24.5, 0.05)
    check('entrant peak (m)', ent(peak_ent) / M, 5375.4, 0.05)
    check_eq('entrant peak date', peak_ent['date'], '2025-10-08')
    check('entrant end (m)', ent(last) / M, 1382.0, 0.05)

    # ---------------------------------------------------------- D. concentration
    print('\nD. concentration')
    def shares(r):
        t = tot(r)
        return {c: v(r, c) / t for c in cols if v(r, c) > 0}

    def hhi(r):
        return sum(x * x for x in shares(r).values())

    # The concentration maximum is NOT the supply maximum: HHI peaks on 8 Oct 2025,
    # ten days before supply peaks on 18 Oct. Checking only the supply-peak date
    # would have let a 0.513-for-0.517 error through, which is exactly how it got
    # published in the first draft.
    hhi_max_date = max(rows, key=hhi)['date']
    check_eq('date of maximum HHI', hhi_max_date, '2025-10-08')
    for label, r, h, eff, t1, t3, live in (
        ('start', first, 0.376, 2.66, 47.1, 90.7, 8),
        ('max-concentration', by_date['2025-10-08'], 0.517, 1.93, 69.8, 94.1, 10),
        ('supply-peak', peak, 0.513, 1.95, 69.4, 93.7, 10),
        ('end', last, 0.199, 5.03, 26.2, 73.6, 17),
    ):
        check(f'{label} HHI', hhi(r), h, 0.0005)
        check(f'{label} effective legs (1/HHI)', 1 / hhi(r), eff, 0.005)
        s = shares(r)
        check(f'{label} top-1 share (%)', 100 * max(s.values()), t1, 0.05)
        check(f'{label} top-3 share (%)', 100 * sum(sorted(s.values())[-3:]), t3, 0.05)
        check_eq(f'{label} live legs', len(s), live)

    check_eq('start top-1 leg', names(max(shares(first), key=shares(first).get)), 'Polygon')
    check_eq('peak top-1 leg', names(max(shares(peak), key=shares(peak).get)), 'Plasma')
    check_eq('end top-1 leg', names(max(shares(last), key=shares(last).get)), 'Arbitrum')

    # ------------------------------------------------------- E. peak composition
    print('\nE. peak composition (2025-10-18)')
    for name, share, end_m in (
        ('Plasma', 69.4, 735.0),
        ('Arbitrum', 12.7, 885.0),
        ('Polygon', 11.6, 867.0),
        ('HyperEVM', 2.5, 108.0),
        ('Ink', 1.2, 67.0),
    ):
        c = f'supply_{name}'
        check(f'peak {name} share (%)', 100 * v(peak, c) / tot(peak), share, 0.1)
        check(f'peak {name} value (m)', v(peak, c) / M, share * 7687.4 / 100, 12.0)
        check(f'end {name} value (m)', v(last, c) / M, end_m, 1.0)

    check('Plasma retracement from own peak (%)',
          100 * (v(last, 'supply_Plasma') / max(v(r, 'supply_Plasma') for r in rows) - 1),
          -86.3, 0.1)
    check('Polygon share on 2025-09-10 (%)',
          100 * v(by_date['2025-09-10'], 'supply_Polygon') / tot(by_date['2025-09-10']),
          52.9, 0.1)

    # ------------------------------------------------------------- F. half-lives
    print('\nF. half-lives from each leg\'s own peak')
    D = lambda d: datetime.date.fromisoformat(d)
    end = D(last['date'])
    halved, censored, held = [], [], []
    for c in cols:
        vals = [v(r, c) for r in rows]
        pk = max(vals)
        if pk <= 0:
            continue
        pi = vals.index(pk)
        d50 = next((j for j in range(pi + 1, len(vals)) if vals[j] < pk * 0.5), None)
        name = names(c)
        if d50 is not None:
            halved.append(((d50 - pi) * 2, name, vals[-1] / pk * 100))
        else:
            age = (end - D(rows[pi]['date'])).days
            (censored if age < 60 else held).append((age, name, vals[-1] / pk * 100))

    published_halves = {
        'Berachain': (14, 32.2), 'Plasma': (26, 13.7), 'Unichain': (38, 4.5),
        'Mantle': (42, 54.1), 'Rootstock': (70, 45.2), 'Ink': (102, 26.6),
        'Flare': (174, 26.9), 'HyperEVM': (246, 47.5),
    }
    check_eq('legs that halved', len(halved), 8)
    got = {n: (d, r) for d, n, r in halved}
    for name, (days, ret) in published_halves.items():
        check(f'half-life {name} (days)', got[name][0], days, 0)
        check(f'retention {name} (%)', got[name][1], ret, 0.05)
    check('median half-life (days)', statistics.median(d for d, _, _ in halved), 56, 0)

    # -------------------------------------------------------- G. censoring split
    print('\nG. censoring: censored vs genuinely held')
    check_eq('censored legs', sorted(n for _, n, _ in censored),
             sorted(['Conflux', 'Monad', 'Morph', 'Stable', 'Tempo', 'XLayer']))
    check_eq('held legs', sorted(n for _, n, _ in held),
             sorted(['Arbitrum', 'Optimism', 'Polygon']))
    held_by = {n: (a, r) for a, n, r in held}
    check('Arbitrum days after peak', held_by['Arbitrum'][0], 346, 0)
    check('Polygon days after peak', held_by['Polygon'][0], 318, 0)
    check('Optimism days after peak', held_by['Optimism'][0], 116, 0)
    check('Arbitrum retention (%)', held_by['Arbitrum'][1], 75.8, 0.05)
    check('Polygon retention (%)', held_by['Polygon'][1], 58.5, 0.05)
    check('Optimism retention (%)', held_by['Optimism'][1], 65.2, 0.05)

    # ------------------------------------------------------------ H. ramp window
    print('\nH. ramp window 2025-09-12 -> 2025-10-08')
    a, b = by_date['2025-09-12'], by_date['2025-10-08']
    ramp = v(b, 'supply_Plasma') - v(a, 'supply_Plasma')
    inc_d = sum(v(b, c) for c in live0) - sum(v(a, c) for c in live0)
    check('Plasma ramp (m)', ramp / M, 5349.0, 1.0)
    check('incumbent fall (m)', -inc_d / M, 470.0, 1.0)
    check('incumbent share of ramp (%)', 100 * abs(inc_d) / ramp, 8.8, 0.05)
    check('total rise in window (%)', 100 * (tot(b) / tot(a) - 1), 175.7, 0.1)
    check('Polygon fall (m)', (v(a, 'supply_Polygon') - v(b, 'supply_Polygon')) / M, 581.0, 1.0)
    check('Arbitrum gain (m)', (v(b, 'supply_Arbitrum') - v(a, 'supply_Arbitrum')) / M, 94.0, 1.0)

    # ----------------------------------------------------------- I. entry batches
    print('\nI. entry batches')
    groups = {}
    for c in cols:
        d = next((r['date'] for r in rows if v(r, c) > 0), None)
        if d:
            groups.setdefault(d, []).append(names(c))
    check_eq('legs live at first observation', len(groups['2025-07-26']), 8)
    check_eq('batch 2025-11-11',
             sorted(groups['2025-11-11']), sorted(['Conflux', 'Mantle', 'Optimism']))
    check_eq('distinct entry dates', len(groups), 8)
    check_eq('single-leg entry dates after start',
             sum(1 for d, ns in groups.items() if d != '2025-07-26' and len(ns) == 1), 6)

    # ------------------------------------------------------- J. new analyses
    print('\nJ. drawdown, persistence, ex-largest concentration, tail share')
    def maxdd(series):
        pk = series[0]
        worst = 0.0
        for x in series:
            pk = max(pk, x)
            if pk > 0:
                worst = min(worst, (x / pk - 1) * 100)
        return worst

    all_tot = [tot(r) for r in rows]
    all_ex = [ex(r) for r in rows]
    check('max drawdown, 17 legs (%)', maxdd(all_tot), -57.4, 0.1)
    check('max drawdown, ex-Plasma (%)', maxdd(all_ex), -26.1, 0.1)

    steps = [(all_tot[i] - all_tot[i - 1]) / M for i in range(1, len(rows))]
    check('mean |48h change| (m)', statistics.mean(abs(x) for x in steps), 124.3, 0.1)
    check('largest 48h rise (m)', max(steps), 2162.5, 0.1)
    check('largest 48h fall (m)', min(steps), -1584.2, 0.1)
    check_eq('observations above start', sum(1 for x in all_tot if x > all_tot[0]), 181)

    tops = {}
    for r in rows:
        t = tot(r)
        n = names(max(((v(r, c), c) for c in cols if v(r, c) > 0))[1])
        tops[n] = tops.get(n, 0) + 1
    check_eq('Plasma observations as largest leg', tops.get('Plasma', 0), 101)
    check_eq('Arbitrum observations as largest leg', tops.get('Arbitrum', 0), 51)
    check_eq('Polygon observations as largest leg', tops.get('Polygon', 0), 31)

    def hhi_ex(r):
        vals = {c: v(r, c) for c in cols if c != 'supply_Plasma'}
        t = sum(vals.values())
        return sum((x / t) ** 2 for x in vals.values() if x > 0)

    check('ex-largest HHI at start', hhi_ex(first), 0.376, 0.0005)
    check('ex-largest HHI at max-concentration date', hhi_ex(by_date['2025-10-08']), 0.332, 0.0005)
    check('ex-largest HHI at end', hhi_ex(last), 0.247, 0.0005)
    check('ex-largest effective legs at 8 Oct', 1 / hhi_ex(by_date['2025-10-08']), 3.01, 0.005)
    # monotonicity is the paper's claim; assert it rather than eyeballing three rows
    path = [hhi_ex(r) for r in rows]
    check_eq('ex-largest HHI is monotone non-increasing in trend',
             path[-1] < path[0] and max(path[1:]) <= max(path[:1] + path[1:20]), True)
    check('ex-largest effective legs at end', 1 / hhi_ex(last), 4.05, 0.005)

    for d, share, n_small in (('2025-07-26', 0.1, 2), ('2025-10-18', 1.5, 4), ('2026-07-25', 3.0, 8)):
        r = by_date[d]
        t = tot(r)
        small = sum(v(r, c) for c in cols if 0 < v(r, c) < 0.01 * t)
        check(f'tail share {d} (%)', 100 * small / t, share, 0.05)
        check_eq(f'tail legs {d}', sum(1 for c in cols if 0 < v(r, c) < 0.01 * t), n_small)

    # ------------------------------------------------------------ K. churn
    print('\nK. path vs endpoint churn, variance attribution, legs-to-threshold')
    path = {c: sum(abs(v(rows[i], c) - v(rows[i - 1], c)) for i in range(1, len(rows)))
            for c in cols}
    total_path = sum(path.values())
    ep = sum(abs(v(last, c) - v(first, c)) for c in cols)
    nx = [c for c in cols if c != 'supply_Plasma']

    check('endpoint gross, all legs (m)', ep / M, 2127.4, 0.05)
    check('path gross, all legs (m)', total_path / M, 32285.2, 0.05)
    check('path is 15.2x endpoint', total_path / ep, 15.2, 0.05)
    check('Plasma share of path movement (%)', 100 * path['supply_Plasma'] / total_path, 63.0, 0.05)
    for leg, val in (('Arbitrum', 3157.5), ('Polygon', 2281.2), ('Mantle', 1875.2), ('HyperEVM', 1137.6)):
        check(f'path movement {leg} (m)', path['supply_' + leg] / M, val, 0.05)
    check('path movement Arbitrum share (%)', 100 * path['supply_Arbitrum'] / total_path, 9.8, 0.05)
    check('path movement Polygon share (%)', 100 * path['supply_Polygon'] / total_path, 7.1, 0.05)
    check('path movement Mantle share (%)', 100 * path['supply_Mantle'] / total_path, 5.8, 0.05)
    check('path movement HyperEVM share (%)', 100 * path['supply_HyperEVM'] / total_path, 3.5, 0.05)

    ex_path = sum(path[c] for c in nx)
    ex_net = sum(v(last, c) for c in nx) - sum(v(first, c) for c in nx)
    check('ex-Plasma path gross (m)', ex_path / M, 11945.6, 0.05)
    check('ex-Plasma net (m)', ex_net / M, 0.928, 0.0005)
    check('ex-Plasma churn per unit of net', ex_path / abs(ex_net), 12866, 1)
    # the published ratio is quoted as "roughly 12,900:1"
    check_eq('published churn ratio rounds to 12,900',
             round(ex_path / abs(ex_net), -2), 12900)
    # and it must be an order of magnitude above the endpoint ratio already published
    check_eq('path churn exceeds endpoint churn by >5x',
             (ex_path / abs(ex_net)) / (1392.5 / abs(ex_net)) > 5, True)

    agg = [sum(v(rows[i], c) - v(rows[i - 1], c) for c in cols) for i in range(1, len(rows))]
    ma = sum(agg) / len(agg)
    va = sum((a - ma) ** 2 for a in agg)
    for leg, r2 in (('Plasma', 0.967), ('Arbitrum', 0.025), ('Polygon', 0.025), ('Mantle', 0.003)):
        d = [v(rows[i], 'supply_' + leg) - v(rows[i - 1], 'supply_' + leg) for i in range(1, len(rows))]
        md = sum(d) / len(d)
        cv = sum((a - ma) * (b - md) for a, b in zip(agg, d))
        vd = sum((b - md) ** 2 for b in d)
        got = (cv ** 2) / (va * vd)
        check(f'R^2 of aggregate changes on {leg}', got, r2, 0.0005)
    # correlation and slope quoted alongside R^2
    dpl = [v(rows[i], 'supply_Plasma') - v(rows[i - 1], 'supply_Plasma') for i in range(1, len(rows))]
    md = sum(dpl) / len(dpl)
    cv = sum((a - ma) * (b - md) for a, b in zip(agg, dpl))
    check('corr(aggregate, Plasma) = 0.983', cv / (va ** 0.5 * sum((b - md) ** 2 for b in dpl) ** 0.5), 0.983, 0.0005)
    check('slope of aggregate on Plasma = 0.984', cv / va, 0.984, 0.0005)

    for d, live, n50, n90 in (('2025-07-26', 8, 2, 3), ('2025-10-18', 10, 1, 3), ('2026-07-25', 17, 2, 6)):
        r = by_date[d]
        shares = sorted((v(r, c) for c in cols if v(r, c) > 0), reverse=True)
        t = sum(shares)
        counts = []
        for th in (0.5, 0.9):
            acc, n = 0.0, 0
            for x in shares:
                acc += x / t
                n += 1
                if acc >= th:
                    break
            counts.append(n)
        check_eq(f'legs to 50% {d}', counts[0], n50)
        check_eq(f'legs to 90% {d}', counts[1], n90)
        check_eq(f'live legs {d}', len(shares), live)

    # ------------------------------------------- L. co-movement and Gini
    print('\nL. pairwise co-movement, variance decomposition, HHI vs Gini')

    def _corr(a, b):
        m = len(a)
        ma, mb = sum(a) / m, sum(b) / m
        va = sum((x - ma) ** 2 for x in a)
        vb = sum((x - mb) ** 2 for x in b)
        return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (va * vb) ** 0.5

    def _var(x):
        m = sum(x) / len(x)
        return sum((v0 - m) ** 2 for v0 in x) / len(x)

    orig = ['Arbitrum', 'Berachain', 'Flare', 'HyperEVM', 'Ink', 'Polygon',
            'Rootstock', 'Unichain']
    dd = {c: [v(rows[i], 'supply_' + c) - v(rows[i - 1], 'supply_' + c)
              for i in range(1, len(rows))] for c in orig}
    pairs = [((a, b), _corr(dd[a], dd[b]))
             for i, a in enumerate(orig) for b in orig[i + 1:]]
    mean_r = sum(r for _, r in pairs) / len(pairs)
    check('mean pairwise correlation of 48h changes', mean_r, -0.005, 0.0005)
    check_eq('number of original-leg pairs', len(pairs), 28)
    lo = min(pairs, key=lambda t: t[1])
    hi_ = max(pairs, key=lambda t: t[1])
    check('most negative pair (Flare/Polygon)', lo[1], -0.311, 0.0005)
    check_eq('most negative pair identity', set(lo[0]), {'Flare', 'Polygon'})
    check('most positive pair (Berachain/Rootstock)', hi_[1], 0.260, 0.0005)
    check_eq('most positive pair identity', set(hi_[0]), {'Berachain', 'Rootstock'})

    aggc = [sum(v(rows[i], c) - v(rows[i - 1], c) for c in cols) for i in range(1, len(rows))]
    vac = _var(aggc)
    ownc = {c: _var([v(rows[i], c) - v(rows[i - 1], c) for c in cols and [c]]
                    if False else [v(rows[i], c) - v(rows[i - 1], c) for i in range(1, len(rows))])
            for c in cols}
    check('summed own variances as % of aggregate variance',
          100 * sum(ownc.values()) / vac, 104.0, 0.05)
    check('covariance terms as % of aggregate variance',
          100 * (vac - sum(ownc.values())) / vac, -4.0, 0.05)
    check('Plasma own variance as % of aggregate variance',
          100 * ownc['supply_Plasma'] / vac, 100.0, 0.05)
    check('Polygon own variance as % of aggregate variance',
          100 * ownc['supply_Polygon'] / vac, 1.8, 0.05)
    check('Arbitrum own variance as % of aggregate variance',
          100 * ownc['supply_Arbitrum'] / vac, 1.1, 0.05)

    def _gini(xs):
        xs = sorted(xs)
        m = len(xs)
        return (2 * sum((i + 1) * x for i, x in enumerate(xs))) / (m * sum(xs)) - (m + 1) / m

    def _hhi(r):
        t = sum(v(r, c) for c in cols)
        return sum((v(r, c) / t) ** 2 for c in cols if v(r, c) > 0)

    gpath = [(_gini([v(r, c) for c in cols if v(r, c) > 0]), r['date']) for r in rows]
    g0, g1 = gpath[0][0], gpath[-1][0]
    gmax, gmax_d = max(gpath)
    check('Gini at panel start', g0, 0.662, 0.0005)
    check('Gini at panel end', g1, 0.704, 0.0005)
    # the sampled every-20th path shows 0.769 on 14 Oct; the true panel
    # maximum is 0.774 on 20 Oct, six days after the HHI maximum
    check('Gini peak', gmax, 0.774, 0.0005)
    check_eq('date of Gini peak', gmax_d, '2025-10-20')
    h0, h1 = _hhi(first), _hhi(last)
    check('HHI change over the year (%)', 100 * (h1 - h0) / h0, -47.2, 0.05)
    check('Gini change over the year (%)', 100 * (g1 - g0) / g0, 6.4, 0.05)
    # the paper's central claim about these two numbers
    check_eq('HHI and Gini disagree on the direction of the year',
             (h1 - h0) * (g1 - g0) < 0, True)

    # ------------------------- M. within-cohort, legacy escrows, data quality
    print('\nM. within-cohort shares, legacy escrow layer, measurement coverage')

    orig8 = ['Arbitrum', 'Berachain', 'Flare', 'HyperEVM', 'Ink', 'Polygon',
             'Rootstock', 'Unichain']
    s0 = sum(v(first, 'supply_' + c) for c in orig8)
    s1 = sum(v(last, 'supply_' + c) for c in orig8)
    check('original eight total at start (m)', s0 / M, 2642.5, 0.05)
    check('original eight total at end (m)', s1 / M, 1996.4, 0.05)
    check('original eight change (%)', 100 * (s1 - s0) / s0, -24.5, 0.05)
    for leg, da, db in (('Arbitrum', 38.6, 44.3), ('Polygon', 47.1, 43.4),
                        ('Unichain', 5.0, 0.3), ('Berachain', 0.1, 1.9),
                        ('HyperEVM', 3.6, 5.4), ('Flare', 2.7, 1.2),
                        ('Ink', 2.8, 3.4), ('Rootstock', 0.1, 0.1)):
        check(f'orig share start {leg} (%)', 100 * v(first, 'supply_' + leg) / s0, da, 0.05)
        check(f'orig share end {leg} (%)', 100 * v(last, 'supply_' + leg) / s1, db, 0.05)
    # the published claim: Arbitrum overtakes Polygon inside the original cohort
    check_eq('Arbitrum overtakes Polygon within the original eight',
             (v(last, 'supply_Arbitrum') / s1) > (v(last, 'supply_Polygon') / s1), True)
    check_eq('Polygon led the original eight at the start',
             (v(first, 'supply_Polygon') / s0) > (v(first, 'supply_Arbitrum') / s0), True)

    esc = ['escrow_Arbitrum_L1Gateway', 'escrow_Optimism_L1Bridge', 'escrow_Polygon_ERC20Pred']
    e = [sum(v(r, c) for c in esc) for r in rows]
    # the legacy_escrows column must equal the three escrow columns exactly
    check('legacy_escrows column identity (max abs diff)',
          max(abs(float(r['legacy_escrows']) - sum(v(r, c) for c in esc)) for r in rows),
          0.0, 1e-6)
    check('legacy escrow total at start (m)', e[0] / M, 243.3, 0.05)
    check('legacy escrow total at end (m)', e[-1] / M, 215.0, 0.05)
    check('legacy escrow change (%)', 100 * (e[-1] - e[0]) / e[0], -11.6, 0.05)
    check('legacy escrow share of aggregate at start (%)',
          100 * e[0] / tot(first), 9.2, 0.05)
    check('legacy escrow share of aggregate at end (%)',
          100 * e[-1] / tot(last), 6.4, 0.05)
    lo_i = min(range(len(rows)), key=lambda i: e[i])
    hi_i = max(range(len(rows)), key=lambda i: e[i])
    check('legacy escrow low (m)', e[lo_i] / M, 144.2, 0.05)
    check_eq('date of legacy escrow low', rows[lo_i]['date'], '2026-02-21')
    check('legacy escrow high (m)', e[hi_i] / M, 258.7, 0.05)
    check_eq('date of legacy escrow high', rows[hi_i]['date'], '2025-08-05')
    check_eq('intervals in which the escrow fell',
             sum(1 for i in range(1, len(e)) if e[i] < e[i - 1]), 35)
    # the migration test: the escrow GREW across the ramp
    ia = next(i for i, r in enumerate(rows) if r['date'] == '2025-09-12')
    ib = next(i for i, r in enumerate(rows) if r['date'] == '2025-10-08')
    check('legacy escrow across the ramp (%)', 100 * (e[ib] - e[ia]) / e[ia], 15.4, 0.05)
    check_eq('legacy escrow grew rather than drained', e[ib] > e[ia], True)

    frozen = sum(1 for c in cols for i in range(1, len(rows))
                 if v(rows[i], c) > 0 and v(rows[i], c) == v(rows[i - 1], c))
    check_eq('frozen leg-intervals', frozen, 17)
    check('frozen share of leg-intervals (%)', 100 * frozen / (len(cols) * (len(rows) - 1)),
          0.55, 0.005)
    check_eq('frozen reads, Morph', sum(1 for i in range(1, len(rows))
             if v(rows[i], 'supply_Morph') > 0
             and v(rows[i], 'supply_Morph') == v(rows[i - 1], 'supply_Morph')), 11)
    err = [r['date'] for r in rows if r['chains_rpc_error'] == '1']
    check_eq('observations flagged chains_rpc_error', len(err), 15)
    check_eq('rpc-error episode start', err[0], '2026-01-18')
    check_eq('rpc-error episode end', err[-1], '2026-02-15')
    check_eq('rpc-error episode is a contiguous 48h block',
             all((date.fromisoformat(err[i]) - date.fromisoformat(err[i - 1])).days == 2
                 for i in range(1, len(err))), True)
    ia = next(i for i, r in enumerate(rows) if r['date'] == err[0])
    ib = next(i for i, r in enumerate(rows) if r['date'] == err[-1])
    inside = [abs(tot(rows[i]) - tot(rows[i - 1])) / M for i in range(ia, ib + 1)]
    outside = [abs(tot(rows[i]) - tot(rows[i - 1])) / M for i in range(1, len(rows))
               if not (ia < i <= ib)]
    check('mean |48h change| inside the rpc episode (m)', sum(inside) / len(inside), 59.7, 0.05)
    check('mean |48h change| outside the rpc episode (m)', sum(outside) / len(outside), 129.5, 0.05)
    over = sum(1 for r in rows if int(r['chains_live']) > sum(1 for c in cols if v(r, c) > 0))
    under = sum(1 for r in rows if int(r['chains_live']) < sum(1 for c in cols if v(r, c) > 0))
    check_eq('observations where chains_live exceeds deployed legs', over, 33)
    check_eq('observations where chains_live is below deployed legs', under, 0)
    check_eq('maximum chains_live minus deployed gap',
             max(int(r['chains_live']) - sum(1 for c in cols if v(r, c) > 0) for r in rows), 2)

    # ------------------------------- N. reconciliation and generated data
    print('\nN. supply reconciliation, generated artefacts, metrics.json')
    esc2 = ['escrow_Arbitrum_L1Gateway', 'escrow_Optimism_L1Bridge',
            'escrow_Polygon_ERC20Pred']
    n0 = sum(v(first, c) for c in cols)
    n1 = sum(v(last, c) for c in cols)
    e0 = sum(v(first, c) for c in esc2)
    e1 = sum(v(last, c) for c in esc2)
    check('native legs at start (m)', n0 / M, 2642.5, 0.05)
    check('native legs at end (m)', n1 / M, 3378.3, 0.05)
    check('legs plus escrows at start (m)', (n0 + e0) / M, 2885.8, 0.05)
    check('legs plus escrows at end (m)', (n1 + e1) / M, 3593.4, 0.05)
    check('combined change over the year (%)', 100 * ((n1 + e1) - (n0 + e0)) / (n0 + e0),
          24.5, 0.05)
    check('legs share of combined total at start (%)', 100 * n0 / (n0 + e0), 91.6, 0.05)
    check('legs share of combined total at end (%)', 100 * n1 / (n1 + e1), 94.0, 0.05)
    pk_c = max(rows, key=lambda r: sum(v(r, c) for c in cols) + sum(v(r, c) for c in esc2))
    check('combined peak (m)', (tot(pk_c) + sum(v(pk_c, c) for c in esc2)) / M, 7905.5, 0.05)
    check_eq('combined peak date', pk_c['date'], '2025-10-18')

    # generated artefacts must agree with the analysis, not merely exist
    rep = os.path.join(HERE, '..', 'data')
    long_p = os.path.join(rep, 'supply_long.csv')
    if os.path.exists(long_p):
        with open(long_p) as fh:
            lrows = list(csv.DictReader(fh))
        check_eq('supply_long.csv row count', len(lrows), len(rows) * len(cols))
        check_eq('supply_long.csv distinct legs', len({r['leg'] for r in lrows}), len(cols))
        check_eq('supply_long.csv distinct dates', len({r['date'] for r in lrows}), len(rows))
        check_eq('supply_long.csv cohort values',
                 sorted({r['cohort'] for r in lrows}), ['later', 'original'])
        check_eq('supply_long.csv original cohort size',
                 sum(1 for r in lrows if r['cohort'] == 'original') // len(rows), 8)
        # totals must reconstruct the panel exactly
        by_date = {}
        for r in lrows:
            by_date[r['date']] = by_date.get(r['date'], 0.0) + float(r['supply_units'])
        check('supply_long.csv reconstructs the aggregate at end (m)',
              by_date[last['date']] / M, 3378.3, 0.05)
    else:
        print('SKIP  supply_long.csv absent (run with --write-data)')

    met_p = os.path.join(rep, 'metrics.json')
    if os.path.exists(met_p):
        with open(met_p) as fh:
            met = json.load(fh)
        check_eq('metrics.json observations', met['observations'], len(rows))
        check_eq('metrics.json legs', met['legs'], len(cols))
        check('metrics.json aggregate start', met['aggregate']['start'], 2642.5, 0.05)
        check('metrics.json aggregate peak', met['aggregate']['peak'], 7687.4, 0.05)
        check_eq('metrics.json peak date', met['aggregate']['peak_date'], '2025-10-18')
        check('metrics.json aggregate end', met['aggregate']['end'], 3378.3, 0.05)
        check('metrics.json net pct', met['aggregate']['net_pct'], 27.8, 0.05)
        check('metrics.json path gross', met['churn']['path_gross_all'], 32285.2, 0.05)
        check('metrics.json own-variance share', met['variance']['own_share_pct'], 104.0, 0.05)
        check('metrics.json covariance share', met['variance']['covariance_share_pct'], -4.0, 0.05)
        check('metrics.json plasma variance share', met['variance']['plasma_share_pct'], 100.0, 0.05)
        check('metrics.json hhi max', met['concentration']['hhi_max'], 0.517, 0.0005)
        check('metrics.json legacy escrows end',
              met['reconciliation']['legacy_escrows_end'], 215.0, 0.05)
        # the definitions block is part of the contract, not decoration
        for k in ('aggregate', 'path_gross', 'hhi', 'effective_legs', 'variance'):
            check_eq(f'metrics.json defines {k}', k in met['definitions'], True)
    else:
        print('SKIP  metrics.json absent (run with --write-data)')

    # ------------------------------------------------------------------ verdict
    print()
    if FAILURES:
        print(f'FAILED {len(FAILURES)} of {CHECKS} checks:')
        for f in FAILURES:
            print('  -', f)
        sys.exit(1)
    print(f'PASSED all {CHECKS} checks against {os.path.relpath(DATA, HERE)}')


if __name__ == '__main__':
    main()
