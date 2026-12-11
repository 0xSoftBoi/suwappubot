"""
Supply decomposition for a multichain stablecoin panel.

Question: does the aggregate supply series describe the system, or one deployment?

Reads data/usdt0_timeseries.csv (183 observations at 48-hour intervals, 2025-07-26 to
2026-07-25), splits the 17 chain legs into the eight that were live at the first
observation ("incumbents") and the nine that were not ("entrants"), and reports:

  * total, incumbent and entrant supply at start / peak / end
  * drawdown from each series' own peak
  * concentration (HHI, top-1 and top-3 share) at start and end
  * the composition of the peak observation

Also writes the figure used by the published article:
../../social/supply-decomposition.svg

Zero-filled cells. `usdt0_panel_v1_12chain.csv` labels a leg `not-deployed` when a read
returns nothing, and the parent paper states that archive-depth failure and genuine
non-deployment are indistinguishable there. This script therefore inherits one
assumption: a zero cell means "no measurable supply", not "definitely no supply".
Section "Limits" of the article says what that does to the entrant numbers.

Usage:  python3 supply_decomposition.py [--write-svg]
"""
import csv
import json
import datetime
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, '..', 'data', 'usdt0_timeseries.csv')
SVG = os.path.join(HERE, '..', '..', 'social', 'supply-decomposition.svg')
SVG_CONC = os.path.join(HERE, '..', '..', 'social', 'supply-concentration-path.svg')
SVG_DECAY = os.path.join(HERE, '..', '..', 'social', 'supply-decay.svg')
SVG_GINI = os.path.join(HERE, '..', '..', 'social', 'supply-index-disagreement.svg')
LONG = os.path.join(HERE, '..', 'data', 'supply_long.csv')
METRICS = os.path.join(HERE, '..', 'data', 'metrics.json')

M = 1e6


def load():
    with open(DATA) as f:
        rows = list(csv.DictReader(f))
    cols = [c for c in rows[0] if c.startswith('supply_')]
    return rows, cols


def at(rows, cols, r):
    return sum(float(r[c] or 0) for c in cols)


def main():
    rows, cols = load()
    v = lambda r, c: float(r[c] or 0)

    live0 = [c for c in cols if v(rows[0], c) > 0]
    ent0 = [c for c in cols if v(rows[0], c) == 0]
    inc = lambda r: sum(v(r, c) for c in live0)
    ent = lambda r: sum(v(r, c) for c in ent0)
    tot = lambda r: inc(r) + ent(r)

    first, last = rows[0], rows[-1]
    peak = max(rows, key=tot)
    peak_inc = max(rows, key=inc)
    peak_ent = max(rows, key=ent)

    print(f'observations {len(rows)}  {first["date"]} .. {last["date"]}')
    print(f'legs {len(cols)}  live at start {len(live0)}  live at end '
          f'{sum(1 for c in cols if v(last, c) > 0)}')
    print()
    print(f'total      {at(rows, cols, first)/M:9,.0f}m -> {at(rows, cols, peak)/M:9,.0f}m '
          f'({peak["date"]}) -> {at(rows, cols, last)/M:9,.0f}m')
    print(f'  net start->end  {(tot(last)-tot(first))/M:+,.0f}m  ({100*(tot(last)/tot(first)-1):+.2f}%)')
    print(f'  peak->end       {(tot(last)-tot(peak))/M:+,.0f}m  ({100*(tot(last)/tot(peak)-1):+.2f}%)')
    print(f'incumbents {inc(first)/M:9,.0f}m -> {inc(peak_inc)/M:9,.0f}m '
          f'({peak_inc["date"]}) -> {inc(last)/M:9,.0f}m  ({100*(inc(last)/inc(first)-1):+.2f}% vs start)')
    print(f'entrants   {ent(first)/M:9,.0f}m -> {ent(peak_ent)/M:9,.0f}m '
          f'({peak_ent["date"]}) -> {ent(last)/M:9,.0f}m')
    print()

    # concentration
    def shares(r):
        vals = {c: v(r, c) for c in cols}
        t = sum(vals.values())
        return {c: x / t for c, x in vals.items() if x > 0}

    for label, r in (('start', first), ('peak', peak), ('end', last)):
        s = shares(r)
        hhi = sum(x * x for x in s.values())
        top1 = max(s, key=s.get)
        print(f'{label:6s} {r["date"]}  HHI {hhi:.3f}  top1 {100*max(s.values()):.1f}% '
              f'({top1.replace("supply_","")})  top3 {100*sum(sorted(s.values())[-3:]):.1f}%  '
              f'live {len(s)}')
    print()

    # what the peak was made of
    print(f'peak composition ({peak["date"]}):')
    for c in sorted(cols, key=lambda c: -v(peak, c))[:5]:
        print(f'  {c.replace("supply_",""):10s} {v(peak,c)/M:9,.0f}m  '
              f'{100*v(peak,c)/tot(peak):5.1f}% of total   end {v(last,c)/M:8,.0f}m')
    print(f'  backing   {float(peak["collateral"])/M:9,.0f}m locked vs '
          f'{float(peak["liabilities"])/M:9,.0f}m supply  (ratio {float(peak["ratio"]):.4f})')

    print()
    roundtrip(rows, cols, v)
    print()
    half_lives(rows, cols, v)
    print()
    migration_test(rows, cols, v, live0)
    print()
    entry_waves(rows, cols, v)
    print()
    drawdown(rows, cols, v)
    print()
    persistence(rows, cols, v)
    print()
    concentration_ex_largest(rows, cols, v)
    print()
    tail_share(rows, cols, v)
    print()
    legs_to_share(rows, cols, v)
    print()
    churn(rows, cols, v)
    print()
    co_movement(rows, cols, v)
    print()
    gini_path(rows, cols, v)
    print()
    within_cohort(rows, cols, v)
    print()
    legacy_layer(rows, cols, v)
    print()
    reconciliation(rows, cols, v)
    print()
    data_quality(rows, cols, v)

    if '--write-svg' in sys.argv:
        write_svg(rows, cols, v)
        write_concentration_svg(rows, cols, v)
        write_decay_svg(rows, cols, v)
        write_gini_svg(rows, cols, v)
        print(f'\nwrote {SVG}\n      {SVG_CONC}\n      {SVG_DECAY}\n      {SVG_GINI}')
    if '--write-data' in sys.argv:
        write_data(rows, cols, v)


def roundtrip(rows, cols, v):
    """The cycle the net change hides.

    Every leg's start and end value is observed, so gross movement is not an
    estimate. Comparing gross to net is the point: a system can move a billion
    units and report approximately zero.
    """
    first, last = rows[0], rows[-1]
    tot = lambda r: sum(v(r, c) for c in cols)
    nx = [c for c in cols if c != 'supply_Plasma']
    ex = lambda r: tot(r) - v(r, 'supply_Plasma')
    gross_ex = sum(abs(v(last, c) - v(first, c)) for c in nx)
    net_ex = ex(last) - ex(first)
    net_all = tot(last) - tot(first)

    print(f'ex-Plasma: start {ex(first)/M:9,.1f}m -> end {ex(last)/M:9,.1f}m  '
          f'({100*(ex(last)/ex(first)-1):+.3f}% over the panel)')
    print(f'  gross |delta| across its {len(nx)} legs  {gross_ex/M:9,.0f}m')
    print(f'  net change                              {net_ex/M:+9,.1f}m')
    print(f'  gross / net                             {gross_ex/abs(net_ex):9,.0f}x')
    print(f'Plasma contributes {100*(v(last,"supply_Plasma")-v(first,"supply_Plasma"))/net_all:.1f}% '
          f'of the {net_all/M:+,.0f}m net change')


# A leg whose own peak sits less than this many days before the end of the panel
# has not been observed long enough to halve. Beyond it, "never halved" is a
# finding about the deployment, not a gap in the record.
CENSOR_HORIZON_DAYS = 60


def half_lives(rows, cols, v):
    """Days from each leg's own peak to half that peak.

    Legs that never halved are split into two groups, because they are not the
    same thing and merging them misstates the evidence:

      censored   peak too close to the end of the panel to observe a half-life;
                 the half-life is unobserved, not infinite. Excluded from the
                 median, since including them would bias it upward.
      held       observed for CENSOR_HORIZON_DAYS or more after their peak and
                 still above half; a genuinely slow-decaying deployment.
    """
    D = lambda d: datetime.date.fromisoformat(d)
    end = D(rows[-1]['date'])
    halved, censored, held = [], [], []
    for c in cols:
        nz = [r for r in rows if v(r, c) > 0]
        if not nz:
            continue
        pk = max(nz, key=lambda r: v(r, c))
        pv = v(pk, c)
        d50 = next((r['date'] for r in rows
                    if r['date'] > pk['date'] and v(r, c) < pv * 0.5), None)
        name = c.replace('supply_', '')
        if d50:
            halved.append(((D(d50) - D(pk['date'])).days, name))
            continue
        age = (end - D(pk['date'])).days
        retained = (v(rows[-1], c) / pv) * 100 if pv else 0.0
        if age < CENSOR_HORIZON_DAYS:
            censored.append((age, name, retained))
        else:
            held.append((age, name, retained))
    halved.sort()
    print(f'legs that halved from their own peak: {len(halved)} of {len(cols)}')
    for d, n in halved:
        print(f'  {n:10s} {d:4d} days')
    print(f'  median {statistics.median([d for d, _ in halved]):.0f} days')
    print(f'  right-censored (<{CENSOR_HORIZON_DAYS}d after peak, half-life unobserved): '
          f'{", ".join(sorted(n for _, n, _ in censored)) or "none"}')
    print(f'  held above half with time to decay (slow, not censored):')
    for age, n, retained in sorted(held, key=lambda t: -t[0]):
        print(f'    {n:10s} {age:4d}d after peak, {retained:5.1f}% retained')


def entry_waves(rows, cols, v):
    """Legs arrive in batches, not one at a time.

    A shared first-nonzero date is evidence of issuer-side batching rather than
    independent chain-level demand, so it belongs in the record.
    """
    groups = {}
    for c in cols:
        d = next((r['date'] for r in rows if v(r, c) > 0), None)
        if d:
            groups.setdefault(d, []).append(c.replace('supply_', ''))
    print('first nonzero reading, by date:')
    for d in sorted(groups):
        print(f'  {d}  n={len(groups[d])}  {sorted(groups[d])}')


def migration_test(rows, cols, v, live0):
    """Did the new supply come from the old chains, or from outside?

    Window is Plasma's ramp, from its first material observation to its peak.
    If entrants were funded by rotation out of incumbents, incumbent supply
    would fall by roughly the entrant's gain inside this window.
    """
    a = next(r for r in rows if r['date'] == '2025-09-12')
    b = next(r for r in rows if r['date'] == '2025-10-08')
    ramp = v(b, 'supply_Plasma') - v(a, 'supply_Plasma')
    inc_d = sum(v(b, c) for c in live0) - sum(v(a, c) for c in live0)
    tot_d = sum(v(b, c) for c in cols) - sum(v(a, c) for c in cols)
    print(f'Plasma ramp {a["date"]} -> {b["date"]}: {ramp/M:,.0f}m')
    print(f'  incumbents  {inc_d/M:+9,.0f}m  ({100*abs(inc_d)/ramp:.1f}% of the ramp)')
    print(f'  total       {tot_d/M:+9,.0f}m  ({100*tot_d/ramp:.1f}% of the ramp)')
    print(f'  largest incumbent move in window:')
    for c in sorted(cols, key=lambda c: -(v(b, c) - v(a, c))):
        d = v(b, c) - v(a, c)
        if abs(d) > 20 * M:
            print(f'    {c.replace("supply_",""):10s} {d/M:+9,.0f}m')


def _max_drawdown(series):
    """Deepest fall from a running peak, as a negative percentage."""
    peak = series[0]
    worst = 0.0
    for x in series:
        peak = max(peak, x)
        if peak > 0:
            worst = min(worst, (x / peak - 1.0) * 100)
    return worst


def drawdown(rows, cols, v):
    """How far the system fell from its own high, on both series.

    Peak-to-end is a single pair of observations. Max drawdown is a property of
    the whole path, and the two series answer different questions: the aggregate
    fell twice as far because it carried a launch that unwound.
    """
    tot = lambda r: sum(v(r, c) for c in cols)
    ex = lambda r: tot(r) - v(r, 'supply_Plasma')
    all_tot = [tot(r) for r in rows]
    all_ex = [ex(r) for r in rows]

    # 48h cadence, so consecutive observations are two days apart
    steps = [(all_tot[i] - all_tot[i - 1]) / M for i in range(1, len(rows))]
    print('drawdown and step size:')
    print(f'  max drawdown, 17 legs   {_max_drawdown(all_tot):7.1f}%')
    print(f'  max drawdown, ex-Plasma {_max_drawdown(all_ex):7.1f}%')
    print(f'  per-48h change  mean|.| {statistics.mean(abs(x) for x in steps):7.1f}m  '
          f'largest +{max(steps):,.1f}m  largest {min(steps):,.1f}m')

    above = sum(1 for x in all_tot if x > all_tot[0])
    print(f'  observations above start {above} of {len(rows)} '
          f'({100*above/len(rows):.1f}%)')


def persistence(rows, cols, v):
    """Which leg was largest, and for how long.

    If the aggregate's top slot changes hands, the aggregate is describing a
    different system at each date. Persistence is the share of observations a
    single deployment held the top position.
    """
    tot = lambda r: sum(v(r, c) for c in cols)
    tops = []
    for r in rows:
        t = tot(r)
        tops.append(max(((v(r, c), c.replace('supply_', '')) for c in cols if v(r, c) > 0))[1])
    counts = {}
    for n in tops:
        counts[n] = counts.get(n, 0) + 1
    print('largest leg by observation:')
    for n, k in sorted(counts.items(), key=lambda kv: -kv[1]):
        print(f'  {n:10s} {k:4d} of {len(rows)} observations  ({100*k/len(rows):5.1f}%)')


def concentration_ex_largest(rows, cols, v):
    """Concentration with the largest deployment removed entirely.

    The aggregate HHI is dominated by whichever deployment is largest. Excluding
    that leg asks a different question: is the *rest* of the system diversifying,
    or was the apparent diversification only the big leg's arrival and unwinding?
    """
    def hhi_ex(r):
        vals = {c: v(r, c) for c in cols if c != 'supply_Plasma'}
        t = sum(vals.values())
        return sum((x / t) ** 2 for x in vals.values() if x > 0)

    print('concentration excluding the largest leg:')
    for label, r in (('start', rows[0]),
                     ('peak', max(rows, key=lambda r: sum(v(r, c) for c in cols))),
                     ('end', rows[-1])):
        h = hhi_ex(r)
        print(f'  {label:6s} {r["date"]}  HHI {h:.3f}  effective legs {1/h:.2f}')


def tail_share(rows, cols, v):
    """Share of supply held by legs below 1% of the aggregate.

    A diversification claim should show up here. If it does not, the "many
    chains" story is a count of deployments rather than a description of where
    the balance actually sits.
    """
    print('supply held by legs under 1% of the aggregate:')
    for d in (rows[0]['date'],
              max(rows, key=lambda r: sum(v(r, c) for c in cols))['date'],
              rows[-1]['date']):
        r = next(x for x in rows if x['date'] == d)
        t = sum(v(r, c) for c in cols)
        small = sum(v(r, c) for c in cols if 0 < v(r, c) < 0.01 * t)
        n_small = sum(1 for c in cols if 0 < v(r, c) < 0.01 * t)
        print(f'  {d}  {n_small:2d} legs  {100*small/t:.1f}% of supply')


def churn(rows, cols, v):
    """Movement through the year, not between two dates.

    The endpoint gross figure (|end - start| summed over legs) is a floor on how
    much actually moved: a leg that rises and falls back to its starting value
    contributes zero to it. Summing |48h delta| instead measures the path. The
    ratio between the two is how much of the year a start/end table cannot see.
    """
    M = 1e6
    path = {c: sum(abs(v(rows[i], c) - v(rows[i - 1], c)) for i in range(1, len(rows)))
            for c in cols}
    total_path = sum(path.values())
    endpoint = sum(abs(v(rows[-1], c) - v(rows[0], c)) for c in cols)
    print(f'endpoint gross |end-start|, all legs   {endpoint/M:12,.1f}m')
    print(f'path gross     sum|48h delta|, all legs {total_path/M:11,.1f}m'
          f'   ({total_path/endpoint:.1f}x the endpoint figure)')

    print('  share of total path movement:')
    for c in sorted(cols, key=lambda c: -path[c])[:5]:
        print(f'    {c.replace("supply_", ""):<12}{path[c]/M:12,.1f}m  {100*path[c]/total_path:5.1f}%')

    nx = [c for c in cols if c != 'supply_Plasma']
    ex_path = sum(path[c] for c in nx)
    ex_net = sum(v(rows[-1], c) for c in nx) - sum(v(rows[0], c) for c in nx)
    print(f'  ex-Plasma path gross {ex_path/M:,.1f}m against {ex_net/M:+,.3f}m net'
          f'  = {ex_path/abs(ex_net):,.0f}:1 churned per unit of net')

    # How much of the aggregate's 48h variance is one leg's variance?
    agg = [sum(v(rows[i], c) - v(rows[i - 1], c) for c in cols)
           for i in range(1, len(rows))]
    ma = sum(agg) / len(agg)
    va = sum((a - ma) ** 2 for a in agg)
    print('  share of the variance of aggregate 48h changes explained (R^2):')
    for c in sorted(cols, key=lambda c: -path[c])[:4]:
        d = [v(rows[i], c) - v(rows[i - 1], c) for i in range(1, len(rows))]
        md = sum(d) / len(d)
        cv = sum((a - ma) * (b - md) for a, b in zip(agg, d))
        vd = sum((b - md) ** 2 for b in d)
        r2 = (cv ** 2) / (va * vd) if va and vd else 0.0
        print(f'    {c.replace("supply_", ""):<12}{r2:6.3f}')


def legs_to_share(rows, cols, v):
    """How many legs it takes to reach 50% and 90% of aggregate supply.

    HHI summarises the same information but cannot be read off the panel
    directly; this is the count a reader can check by eye.
    """
    print('legs needed to reach a share of aggregate supply:')
    for d in (rows[0]['date'],
              max(rows, key=lambda r: sum(v(r, c) for c in cols))['date'],
              rows[-1]['date']):
        r = next(x for x in rows if x['date'] == d)
        shares = sorted((v(r, c) for c in cols if v(r, c) > 0), reverse=True)
        tot = sum(shares)
        out = []
        for th in (0.5, 0.9):
            acc, n = 0.0, 0
            for x in shares:
                acc += x / tot
                n += 1
                if acc >= th:
                    break
            out.append(f'{int(th*100)}%={n}')
        print(f'  {d}  {len(shares):2d} live legs   ' + '   '.join(out))


def _corr(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((x - mb) ** 2 for x in b)
    if va <= 0 or vb <= 0:
        return None
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (va * vb) ** 0.5


def _var(x):
    m = sum(x) / len(x)
    return sum((v - m) ** 2 for v in x) / len(x)


def co_movement(rows, cols, v):
    """Do the legs move together, or are they separate pools?

    A common-flow story predicts positive pairwise correlation between the legs'
    48-hour changes. If the correlations are centred on zero, the aggregate is a
    sum of independent processes and its variance is the sum of theirs - which
    makes the concentration story about levels only, not about coupling.
    """
    orig = ['Arbitrum', 'Berachain', 'Flare', 'HyperEVM', 'Ink', 'Polygon',
            'Rootstock', 'Unichain']
    d = {c: [v(rows[i], 'supply_' + c) - v(rows[i - 1], 'supply_' + c)
             for i in range(1, len(rows))] for c in orig}
    rs = []
    for i, a in enumerate(orig):
        for b in orig[i + 1:]:
            r = _corr(d[a], d[b])
            if r is not None:
                rs.append((a, b, r))
    vals = [r for _, _, r in rs]
    print(f'pairwise correlation of 48h changes, {len(orig)} original legs '
          f'({len(vals)} pairs):')
    print(f'  mean {sum(vals)/len(vals):+.3f}   range {min(vals):+.2f} to {max(vals):+.2f}')
    a, b, r = min(rs, key=lambda t: t[2])
    print(f'  most negative {a}/{b} {r:+.3f}')
    a, b, r = max(rs, key=lambda t: t[2])
    print(f'  most positive {a}/{b} {r:+.3f}')

    agg = [sum(v(rows[i], c) - v(rows[i - 1], c) for c in cols)
           for i in range(1, len(rows))]
    va = _var(agg)
    own = {c: _var([v(rows[i], c) - v(rows[i - 1], c) for i in range(1, len(rows))])
           for c in cols}
    print(f'variance of the aggregate 48h change      {va:.6g}')
    print(f'  sum of the legs\' own variances        {sum(own.values()):.6g}'
          f'  ({100*sum(own.values())/va:5.1f}% of the aggregate)')
    print(f'  all covariance terms                  {va-sum(own.values()):.6g}'
          f'  ({100*(va-sum(own.values()))/va:5.1f}%)')
    print('  own-variance share of the aggregate variance:')
    for c in sorted(cols, key=lambda c: -own[c])[:4]:
        print(f'    {c.replace("supply_", ""):<12}{100*own[c]/va:6.1f}%')


def _gini(xs):
    xs = sorted(xs)
    n = len(xs)
    if n == 0 or sum(xs) == 0:
        return 0.0
    return (2 * sum((i + 1) * x for i, x in enumerate(xs))) / (n * sum(xs)) - (n + 1) / n


def gini_path(rows, cols, v):
    """Gini across live legs, beside HHI on the same dates.

    HHI weights by size and is driven by the largest leg; Gini weights by rank
    and rises as the tail splits into many small legs. Over a year in which the
    top leg shrinks and the leg count doubles, they can point opposite ways.
    """
    def hhi(r):
        t = sum(v(r, c) for c in cols)
        return sum((v(r, c) / t) ** 2 for c in cols if v(r, c) > 0)

    print('concentration by two measures on the same panel:')
    for r in rows[::20] + [rows[-1]]:
        s = [v(r, c) for c in cols if v(r, c) > 0]
        print(f'  {r["date"]}  legs {len(s):2d}   HHI {hhi(r):.3f}   Gini {_gini(s):.3f}')

    g0 = _gini([v(rows[0], c) for c in cols if v(rows[0], c) > 0])
    g1 = _gini([v(rows[-1], c) for c in cols if v(rows[-1], c) > 0])
    h0, h1 = hhi(rows[0]), hhi(rows[-1])
    print(f'  HHI  {h0:.3f} -> {h1:.3f}  ({100*(h1-h0)/h0:+.1f}%)')
    print(f'  Gini {g0:.3f} -> {g1:.3f}  ({100*(g1-g0)/g0:+.1f}%)')
    print(f'  the two measures disagree on the direction of the year: '
          f'{"yes" if (h1-h0)*(g1-g0) < 0 else "no"}')


def data_quality(rows, cols, v):
    """How much of the panel is unobserved, stale, or failing.

    The limits section claims the zero-fill and rpc-error channels are small. That
    is checkable, so it should be checked rather than asserted: count frozen reads,
    find the rpc-error episode, and compare the recorded live-chain count against
    the number of legs that actually print a balance.
    """
    print('measurement coverage:')
    frozen = {}
    for c in cols:
        n = sum(1 for i in range(1, len(rows))
                if v(rows[i], c) > 0 and v(rows[i], c) == v(rows[i - 1], c))
        if n:
            frozen[c.replace('supply_', '')] = n
    total_frozen = sum(frozen.values())
    print(f'  frozen reads (identical nonzero on consecutive obs): {total_frozen}'
          f' of {len(cols)*(len(rows)-1)} leg-intervals'
          f'  ({100*total_frozen/(len(cols)*(len(rows)-1)):.2f}%)')
    for k, n in sorted(frozen.items(), key=lambda t: -t[1]):
        print(f'    {k:<12}{n:>3}')

    err = [r['date'] for r in rows if r['chains_rpc_error'] == '1']
    if err:
        print(f'  chains_rpc_error=1 on {len(err)} observations: {err[0]} .. {err[-1]}')
        contiguous = all(
            (datetime.date.fromisoformat(err[i]) - datetime.date.fromisoformat(err[i-1])).days == 2
            for i in range(1, len(err)))
        print(f'    contiguous 48h block: {contiguous}'
              f'  span {(datetime.date.fromisoformat(err[-1])-datetime.date.fromisoformat(err[0])).days} days')
        # did the series move normally through it? compare mean |delta| inside vs outside
        idx = {r['date']: i for i, r in enumerate(rows)}
        a, b = idx[err[0]], idx[err[-1]]
        inside = [abs(sum(v(rows[i], c) for c in cols) - sum(v(rows[i-1], c) for c in cols)) / M
                  for i in range(a, b + 1)]
        outside = [abs(sum(v(rows[i], c) for c in cols) - sum(v(rows[i-1], c) for c in cols)) / M
                   for i in range(1, len(rows)) if not (a < i <= b)]
        print(f'    mean |48h change| inside {sum(inside)/len(inside):,.1f}m'
              f' vs outside {sum(outside)/len(outside):,.1f}m')

    over = [(r['date'], int(r['chains_live']),
             sum(1 for c in cols if v(r, c) > 0)) for r in rows]
    n_over = sum(1 for _, lv, nz in over if lv > nz)
    n_under = sum(1 for _, lv, nz in over if lv < nz)
    gap = max(lv - nz for _, lv, nz in over)
    print(f'  chains_live exceeds nonzero-supply legs on {n_over}/{len(rows)} observations'
          f' (max gap {gap}); below on {n_under}.')


def legacy_layer(rows, cols, v):
    """The bridge escrows the seventeen-leg series does not include.

    Three legacy escrow balances are recorded alongside supply. They are a
    separate measurement layer: if the new omnichain representation were drawing
    balances out of the old bridges, these should drain. They do not.
    """
    esc = ['escrow_Arbitrum_L1Gateway', 'escrow_Optimism_L1Bridge',
           'escrow_Polygon_ERC20Pred']
    e = [sum(v(r, c) for c in esc) for r in rows]
    t = [sum(v(r, c) for c in cols) for r in rows]
    print('legacy bridge escrows (outside the 17-leg series):')
    for c in esc:
        print(f'  {c:<32}{v(rows[0], c)/M:>9,.3f}m -> {v(rows[-1], c)/M:>9,.3f}m')
    print(f'  total  {e[0]/M:,.1f}m -> {e[-1]/M:,.1f}m  ({100*(e[-1]-e[0])/e[0]:+.1f}%)')
    print(f'  as share of the 17-leg aggregate: start {100*e[0]/t[0]:.1f}%'
          f'  end {100*e[-1]/t[-1]:.1f}%')
    lo = min(range(len(rows)), key=lambda i: e[i])
    hi = max(range(len(rows)), key=lambda i: e[i])
    print(f'  low {e[lo]/M:,.1f}m on {rows[lo]["date"]}, high {e[hi]/M:,.1f}m on {rows[hi]["date"]}')
    print(f'  intervals in which it fell: '
          f'{sum(1 for i in range(1,len(e)) if e[i] < e[i-1])} of {len(e)-1}')

    idx = {r['date']: i for i, r in enumerate(rows)}
    a, b = idx['2025-09-12'], idx['2025-10-08']
    print(f'  across the Plasma ramp 2025-09-12 -> 2025-10-08:')
    print(f'    escrow {e[a]/M:,.1f}m -> {e[b]/M:,.1f}m  ({100*(e[b]-e[a])/e[a]:+.1f}%)'
          '  <- grew, did not drain')
    print(f'    Plasma {v(rows[a],"supply_Plasma")/M:,.1f}m -> {v(rows[b],"supply_Plasma")/M:,.1f}m')


def within_cohort(rows, cols, v):
    """Did the leader change inside the original eight?

    The ex-Plasma result says the sixteen other legs netted to zero. That is
    compatible with a static split; it is not what happened.
    """
    orig = ['Arbitrum', 'Berachain', 'Flare', 'HyperEVM', 'Ink', 'Polygon',
            'Rootstock', 'Unichain']
    f, l = rows[0], rows[-1]
    s0 = sum(v(f, 'supply_' + c) for c in orig)
    s1 = sum(v(l, 'supply_' + c) for c in orig)
    print(f'original eight: {s0/M:,.1f}m -> {s1/M:,.1f}m  ({100*(s1-s0)/s0:+.1f}%)')
    print(f'  {"leg":<12}{"start share":>12}{"end share":>11}{"delta pp":>10}')
    ds = []
    for c in orig:
        a, b = v(f, 'supply_' + c), v(l, 'supply_' + c)
        da, db = 100 * a / s0, 100 * b / s1
        ds.append((c, da, db))
        print(f'  {c:<12}{da:>11.1f}%{db:>10.1f}%{db-da:>+9.1f}')
    gain = max(ds, key=lambda t: t[2] - t[1])
    loss = min(ds, key=lambda t: t[2] - t[1])
    print(f'  largest share gain {gain[0]} {gain[2]-gain[1]:+.1f}pp;'
          f' largest loss {loss[0]} {loss[2]-loss[1]:+.1f}pp')


def reconciliation(rows, cols, v):
    """What the published number includes, in the terms other trackers use.

    Stablecoin supply is not one number: trackers differ on whether bridged
    representations and issuer treasuries are counted (Artemis subtracts bridged
    supply; usdc.cool reports TokenSupply minus treasury minus banned, then
    Native plus BridgedIn minus BridgedOut; Allium publishes total, circulating
    and adjusted circulating, with an is_native flag; DefiLlama shows Minted and
    Bridged In as separate columns). This panel is the issuer's omnichain
    representation, so the legs are native issuance. The three legacy bridge
    escrows recorded alongside are a different, older layer and are NOT in the
    legs. Stating both, and their sum, is the only way a reader can place the
    figure against another provider's number.
    """
    esc = ['escrow_Arbitrum_L1Gateway', 'escrow_Optimism_L1Bridge',
           'escrow_Polygon_ERC20Pred']
    f, l = rows[0], rows[-1]
    legs0 = sum(v(f, c) for c in cols)
    legs1 = sum(v(l, c) for c in cols)
    e0 = sum(v(f, c) for c in esc)
    e1 = sum(v(l, c) for c in esc)
    c0, c1 = legs0 + e0, legs1 + e1
    print('supply reconciliation (native legs vs native legs plus legacy escrows):')
    print(f'  {"line":<46}{"start":>12}{"end":>12}')
    print(f'  {"sum of 17 native chain legs (this paper)":<46}{legs0/M:>11,.1f}m{legs1/M:>11,.1f}m')
    print(f'  {"legacy bridge escrows (recorded, excluded)":<46}{e0/M:>11,.1f}m{e1/M:>11,.1f}m')
    print(f'  {"sum of both":<46}{c0/M:>11,.1f}m{c1/M:>11,.1f}m')
    print(f'  change over the year: legs {100*(legs1-legs0)/legs0:+.1f}%,'
          f' legs+escrows {100*(c1-c0)/c0:+.1f}%')
    print(f'  the 17 legs are {100*legs0/c0:.1f}% of the combined start total and'
          f' {100*legs1/c1:.1f}% of the end total')
    pk = max(rows, key=lambda r: sum(v(r, c) for c in cols) + sum(v(r, c) for c in esc))
    print(f'  combined peak {sum(v(pk,c) for c in cols)/M + sum(v(pk,c) for c in esc)/M:,.1f}m'
          f' on {pk["date"]}')


def write_data(rows, cols, v):
    """Emit the long-format panel and a machine-readable record of the metrics."""
    orig = {'Arbitrum', 'Berachain', 'Flare', 'HyperEVM', 'Ink', 'Polygon',
            'Rootstock', 'Unichain'}
    first = {}
    for c in cols:
        for r in rows:
            if v(r, c) >= 1e6:
                first[c] = r['date']
                break
    with open(LONG, 'w', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(['date', 'leg', 'supply_units', 'cohort', 'first_material_date', 'age_days'])
        for r in rows:
            for c in cols:
                name = c.replace('supply_', '')
                fm = first.get(c)
                age = ((datetime.date.fromisoformat(r['date'])
                        - datetime.date.fromisoformat(fm)).days if fm else '')
                w.writerow([r['date'], name, f'{v(r, c):.6f}',
                            'original' if name in orig else 'later',
                            fm or '', age])
    print(f'wrote {os.path.relpath(LONG, HERE)}'
          f'  ({len(rows)*len(cols)} rows, {len(cols)} legs, {len(rows)} observations)')

    tot = lambda r: sum(v(r, c) for c in cols)
    esc = ['escrow_Arbitrum_L1Gateway', 'escrow_Optimism_L1Bridge',
           'escrow_Polygon_ERC20Pred']
    agg = [tot(rows[i]) - tot(rows[i - 1]) for i in range(1, len(rows))]
    va = _var(agg)
    own = {c: _var([v(rows[i], c) - v(rows[i - 1], c) for i in range(1, len(rows))])
           for c in cols}
    path = {c: sum(abs(v(rows[i], c) - v(rows[i - 1], c)) for i in range(1, len(rows)))
            for c in cols}
    hhi = lambda r: sum((v(r, c) / tot(r)) ** 2 for c in cols if v(r, c) > 0)
    metrics = {
        'dataset': 'usdt0_timeseries.csv',
        'observations': len(rows),
        'cadence_hours': 48,
        'window': [rows[0]['date'], rows[-1]['date']],
        'legs': len(cols),
        'unit': 'token units (not USD)',
        'aggregate': {
            'start': round(tot(rows[0]) / M, 1),
            'peak': round(max(tot(r) for r in rows) / M, 1),
            'peak_date': max(rows, key=tot)['date'],
            'end': round(tot(rows[-1]) / M, 1),
            'net_pct': round(100 * (tot(rows[-1]) - tot(rows[0])) / tot(rows[0]), 1),
        },
        'ex_largest': {
            'start': round((tot(rows[0]) - v(rows[0], 'supply_Plasma')) / M, 1),
            'end': round((tot(rows[-1]) - v(rows[-1], 'supply_Plasma')) / M, 1),
            'endpoint_gross': round(sum(abs(v(rows[-1], c) - v(rows[0], c))
                                        for c in cols if c != 'supply_Plasma') / M, 1),
            'path_gross': round(sum(path[c] for c in cols if c != 'supply_Plasma') / M, 1),
        },
        'churn': {
            'path_gross_all': round(sum(path.values()) / M, 1),
            'endpoint_gross_all': round(sum(abs(v(rows[-1], c) - v(rows[0], c))
                                            for c in cols) / M, 1),
            'plasma_share_of_path_pct': round(
                100 * path['supply_Plasma'] / sum(path.values()), 1),
        },
        'concentration': {
            'hhi_start': round(hhi(rows[0]), 3),
            'hhi_end': round(hhi(rows[-1]), 3),
            'hhi_max': round(max(hhi(r) for r in rows), 3),
            'hhi_max_date': max(rows, key=hhi)['date'],
        },
        'variance': {
            'aggregate': va,
            'own_share_pct': round(100 * sum(own.values()) / va, 1),
            'covariance_share_pct': round(100 * (va - sum(own.values())) / va, 1),
            'plasma_share_pct': round(100 * own['supply_Plasma'] / va, 1),
        },
        'reconciliation': {
            'native_legs_start': round(tot(rows[0]) / M, 1),
            'native_legs_end': round(tot(rows[-1]) / M, 1),
            'legacy_escrows_start': round(sum(v(rows[0], c) for c in esc) / M, 1),
            'legacy_escrows_end': round(sum(v(rows[-1], c) for c in esc) / M, 1),
        },
        'definitions': {
            'aggregate': 'sum of the 17 native omnichain chain legs; excluded: three '
                         'legacy bridge escrows, recorded separately as legacy_escrows',
            'path_gross': 'sum over legs of sum over 48h intervals of |delta|; '
                          'endpoint_gross is sum of |end - start| per leg and is a floor',
            'hhi': 'sum of squared shares across legs with nonzero supply',
            'effective_legs': '1 / HHI',
            'variance': 'sample variance of the 48h change in the aggregate, split into '
                        'the legs own variances plus all covariance terms',
        },
    }
    with open(METRICS, 'w') as fh:
        json.dump(metrics, fh, indent=2, sort_keys=False)
        fh.write('\n')
    print(f'wrote {os.path.relpath(METRICS, HERE)}')


def write_svg(rows, cols, v):
    """Two series on one axis: everything, and everything except the largest leg.

    The point of the chart is the gap between them. The navy line is the number
    a monitor would read; the orange line is the same system with one deployment
    removed, and it returns to its starting value.
    """
    W, H = 960, 620
    left, right, top, bottom = 96, 872, 168, 470
    n = len(rows)
    step = (right - left) / (n - 1)
    tot = lambda r: sum(v(r, c) for c in cols)
    ex = lambda r: tot(r) - v(r, 'supply_Plasma')
    ymax = 8200.0 * M

    def y(x):
        return bottom - (x / ymax) * (bottom - top)

    def path(key):
        pts = [(left + i * step, y(key(r))) for i, r in enumerate(rows)]
        return ' '.join(f'{px:.1f},{py:.1f}' for px, py in pts)

    peak_i = max(range(n), key=lambda i: tot(rows[i]))
    pk = rows[peak_i]
    px = left + peak_i * step
    base = ex(rows[0])

    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" role="img" '
        f'aria-labelledby="t d">',
        '<title id="t">Aggregate supply with and without its largest chain deployment</title>',
        f'<desc id="d">Total measured supply rose from {tot(rows[0])/M:,.0f} million units to a peak of '
        f'{tot(pk)/M:,.0f} million on {pk["date"]} and ended at {tot(rows[-1])/M:,.0f} million. '
        f'With the largest deployment removed the series starts and ends at '
        f'{ex(rows[0])/M:,.0f} and {ex(rows[-1])/M:,.0f} million, a change of '
        f'{100*(ex(rows[-1])/ex(rows[0])-1):+.2f} percent, while moving '
        f'{sum(abs(v(rows[-1],c)-v(rows[0],c)) for c in cols if c!="supply_Plasma")/M:,.0f} million units gross.</desc>',
        f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>',
        '<text x="54" y="44" fill="#b75e12" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="12.5" font-weight="700" letter-spacing="1.2">SUPPLY DECOMPOSITION / 12 MONTHS</text>',
        '<text x="54" y="82" fill="#17324a" font-family="Georgia, \'Times New Roman\', serif" font-size="27">'
        'Twelve months, 3.4bn units, no net growth.</text>',
        '<text x="54" y="108" fill="#667b87" font-family="Arial, sans-serif" font-size="13">'
        'USDT0 direct supply, 17 chain legs, 183 observations at 48-hour intervals, 2025-07-26 to 2026-07-25'
        '</text>',
    ]

    # gridlines
    for frac in (0, 0.25, 0.5, 0.75, 1.0):
        val = ymax * frac
        svg.append(f'<line x1="{left}" x2="{right}" y1="{y(val):.1f}" y2="{y(val):.1f}" stroke="#e3e6e3"/>')
        svg.append(f'<text x="{left-10}" y="{y(val)+4:.1f}" text-anchor="end" fill="#667b87" '
                   f'font-family="Arial, sans-serif" font-size="11">{val/M/1000:,.0f}bn</text>')

    # start line, the level the ex-Plasma series returns to
    svg.append(f'<line x1="{left}" x2="{right}" y1="{y(base):.1f}" y2="{y(base):.1f}" '
               f'stroke="#8d9aa0" stroke-width="1" stroke-dasharray="4 4"/>')

    svg.append(f'<polyline points="{path(tot)}" fill="none" stroke="#17324a" stroke-width="2"/>')
    svg.append(f'<polyline points="{path(ex)}" fill="none" stroke="#b75e12" stroke-width="2.4"/>')

    # peak annotation
    svg.append(f'<line x1="{px:.1f}" x2="{px:.1f}" y1="{top-6}" y2="{bottom}" stroke="#17324a" '
               f'stroke-width="1" stroke-dasharray="3 3" opacity="0.5"/>')
    svg.append(f'<circle cx="{px:.1f}" cy="{y(tot(pk)):.1f}" r="4.5" fill="#17324a"/>')
    svg.append(f'<text x="{px:.1f}" y="{top-24}" text-anchor="middle" fill="#17324a" '
               f'font-family="Arial, sans-serif" font-size="12" font-weight="700">'
               f'peak {tot(pk)/M:,.0f}m</text>')
    svg.append(f'<text x="{px:.1f}" y="{top-8}" text-anchor="middle" fill="#667b87" '
               f'font-family="Arial, sans-serif" font-size="11">{pk["date"]} \u00b7 69% one chain</text>')

    # x ticks
    for i in range(0, n, 30):
        svg.append(f'<text x="{left + i*step:.1f}" y="{bottom+22}" text-anchor="middle" fill="#667b87" '
                   f'font-family="Arial, sans-serif" font-size="11">{rows[i]["date"][:7]}</text>')

    # right-hand labels, each on its own cream chip so the dark band doesn't eat them
    labels = [
        (f'all 17 legs: {tot(rows[-1])/M:,.0f}m', y(tot(rows[-1])) - 26, '#17324a'),
        (f'excl. largest: {ex(rows[-1])/M:,.0f}m ({100*(ex(rows[-1])/ex(rows[0])-1):+.1f}%)',
         y(ex(rows[-1])) + 30, '#8f4510'),
    ]
    for label, ylab, ink in labels:
        w = len(label) * 6.6 + 14
        svg.append(f'<rect x="{right-w:.1f}" y="{ylab-13:.1f}" width="{w:.1f}" height="19" rx="3" '
                   f'fill="#fbfaf5" opacity="0.94"/>')
        svg.append(f'<text x="{right-7:.1f}" y="{ylab:.1f}" text-anchor="end" fill="{ink}" '
                   f'font-family="Arial, sans-serif" font-size="12" font-weight="700">{label}</text>')

    # caption band
    gross = sum(abs(v(rows[-1], c) - v(rows[0], c)) for c in cols if c != 'supply_Plasma')
    svg.append('<rect x="54" y="512" width="852" height="80" rx="3" fill="#eef3f2" stroke="#d8dedc"/>')
    svg.append('<text x="76" y="537" fill="#b75e12" font-family="Arial, sans-serif" font-size="11" '
               'font-weight="700" letter-spacing=".8">THE HEADLINE NUMBER DESCRIBES ONE DEPLOYMENT</text>')
    svg.append(f'<text x="76" y="561" fill="#17324a" font-family="Arial, sans-serif" font-size="15" font-weight="700">'
               f'{gross/M:,.0f}m units of gross movement across the other 16 legs, {ex(rows[-1])/M - ex(rows[0])/M:+,.1f}m net.</text>')
    svg.append(f'<text x="76" y="580" fill="#5b6f7a" font-family="Arial, sans-serif" font-size="11.5">'
               f'Largest deployment alone: +{(v(rows[-1],"supply_Plasma"))/M:,.0f}m net, 99.9% of the change in the navy line.</text>')
    svg.append('<text x="906" y="611" text-anchor="end" fill="#7a8a91" font-family="Arial, sans-serif" font-size="10">'
               'Source: Suwappu Research \u00b7 generated by supply_decomposition.py</text>')
    svg.append('</svg>')

    os.makedirs(os.path.dirname(SVG), exist_ok=True)
    with open(SVG, 'w') as f:
        f.write('\n'.join(svg))


def write_concentration_svg(rows, cols, v):
    """Two concentration paths on one axis: all legs, and all legs except the largest.

    This is the study's central exhibit. On the full panel HHI spikes mid-year; with the
    largest deployment removed the path is monotone. Both describe the same data, so the
    October "squeeze" was one member arriving, not the system concentrating.
    """
    W, H = 960, 560
    left, right, top, bottom = 96, 872, 150, 420
    n = len(rows)
    step = (right - left) / (n - 1)

    def hhi(r, excl=None):
        vals = {c: v(r, c) for c in cols if c != excl}
        t = sum(vals.values())
        return sum((x / t) ** 2 for x in vals.values() if x > 0)

    ymax = 0.55
    def y(x):
        return bottom - (x / ymax) * (bottom - top)

    def path(excl):
        pts = [(left + i * step, y(hhi(r, excl))) for i, r in enumerate(rows)]
        return ' '.join(f'{px:.1f},{py:.1f}' for px, py in pts)

    peak_i = max(range(n), key=lambda i: hhi(rows[i]))
    pk = rows[peak_i]
    px = left + peak_i * step

    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" role="img" aria-labelledby="t d">',
        '<title id="t">Concentration with and without the largest deployment</title>',
        f'<desc id="d">HHI across 183 observations. With all 17 legs the index runs from '
        f'{hhi(rows[0]):.3f} to a mid-year maximum of {hhi(pk):.3f} on {pk["date"]} and ends at '
        f'{hhi(rows[-1]):.3f}. With the largest deployment removed the same series runs '
        f'{hhi(rows[0],"supply_Plasma"):.3f} to {hhi(rows[-1],"supply_Plasma"):.3f} monotonically; '
        f'the mid-year maximum does not occur.</desc>',
        f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>',
        '<text x="54" y="44" fill="#b75e12" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="12.5" font-weight="700" letter-spacing="1.2">CONCENTRATION / PATH, NOT DELTA</text>',
        '<text x="54" y="82" fill="#17324a" font-family="Georgia, \'Times New Roman\', serif" font-size="27">'
        'The squeeze disappears when one leg is removed.</text>',
        '<text x="54" y="108" fill="#667b87" font-family="Arial, sans-serif" font-size="13">'
        'Herfindahl-Hirschman index of USDT0 supply across chain legs, 183 observations at 48-hour intervals'
        '</text>',
    ]

    for frac in (0, 0.25, 0.5, 0.75, 1.0):
        val = ymax * frac
        svg.append(f'<line x1="{left}" x2="{right}" y1="{y(val):.1f}" y2="{y(val):.1f}" stroke="#e3e6e3"/>')
        svg.append(f'<text x="{left-10}" y="{y(val)+4:.1f}" text-anchor="end" fill="#667b87" '
                   f'font-family="Arial, sans-serif" font-size="11">{val:.2f}</text>')

    svg.append(f'<polyline points="{path(None)}" fill="none" stroke="#17324a" stroke-width="2.2"/>')
    svg.append(f'<polyline points="{path("supply_Plasma")}" fill="none" stroke="#b75e12" stroke-width="2.4"/>')

    # interior maximum, the thing an endpoint summary misses
    svg.append(f'<line x1="{px:.1f}" x2="{px:.1f}" y1="{top-6}" y2="{bottom}" stroke="#17324a" '
               f'stroke-width="1" stroke-dasharray="3 3" opacity="0.45"/>')
    svg.append(f'<circle cx="{px:.1f}" cy="{y(hhi(pk)):.1f}" r="4.5" fill="#17324a"/>')
    svg.append(f'<text x="{px:.1f}" y="{y(hhi(pk))-14:.1f}" text-anchor="middle" fill="#17324a" '
               f'font-family="Arial, sans-serif" font-size="12" font-weight="700">{hhi(pk):.3f}</text>')

    for i in range(0, n, 30):
        svg.append(f'<text x="{left + i*step:.1f}" y="{bottom+22}" text-anchor="middle" fill="#667b87" '
                   f'font-family="Arial, sans-serif" font-size="11">{rows[i]["date"][:7]}</text>')

    # The ex-largest series ends ABOVE the full-panel series (0.247 vs 0.199), so the
    # upper label goes above its line and the lower label below its own. Placing both
    # on the same side put the orange endpoint on top of the navy label.
    labels = [
        (f'excl. largest  {hhi(rows[-1],"supply_Plasma"):.3f}', y(hhi(rows[-1], "supply_Plasma")) - 16, '#8f4510'),
        (f'all 17 legs  {hhi(rows[-1]):.3f}', y(hhi(rows[-1])) + 26, '#17324a'),
    ]
    for label, ylab, ink in labels:
        w = len(label) * 6.4 + 14
        svg.append(f'<rect x="{right-w:.1f}" y="{ylab-13:.1f}" width="{w:.1f}" height="19" rx="3" '
                   f'fill="#fbfaf5" opacity="0.94"/>')
        svg.append(f'<text x="{right-7:.1f}" y="{ylab:.1f}" text-anchor="end" fill="{ink}" '
                   f'font-family="Arial, sans-serif" font-size="12" font-weight="700">{label}</text>')

    svg.append('<rect x="54" y="452" width="852" height="76" rx="3" fill="#eef3f2" stroke="#d8dedc"/>')
    svg.append('<text x="76" y="477" fill="#b75e12" font-family="Arial, sans-serif" font-size="11" '
               'font-weight="700" letter-spacing=".8">TWO TRUE STATEMENTS ABOUT THE SAME DATA</text>')
    svg.append(f'<text x="76" y="500" fill="#17324a" font-family="Arial, sans-serif" font-size="15" font-weight="700">'
               f'Full panel: {hhi(rows[-1]):.3f} vs peak {hhi(pk):.3f}. Excluding the largest leg: monotone '
               f'{hhi(rows[0],"supply_Plasma"):.3f} to {hhi(rows[-1],"supply_Plasma"):.3f}.</text>')
    svg.append('<text x="76" y="518" fill="#5b6f7a" font-family="Arial, sans-serif" font-size="11.5">'
               'A single HHI cannot tell a system that concentrated from one that gained a very large member.</text>')
    svg.append('<text x="906" y="551" text-anchor="end" fill="#7a8a91" font-family="Arial, sans-serif" font-size="10">'
               'Source: Suwappu Research \u00b7 generated by supply_decomposition.py</text>')
    svg.append('</svg>')

    os.makedirs(os.path.dirname(SVG_CONC), exist_ok=True)
    with open(SVG_CONC, 'w') as f:
        f.write('\n'.join(svg))


def write_decay_svg(rows, cols, v):
    """Half-life per leg as a horizontal bar, censored and held legs marked separately.

    A single median hides the structure: some deployments decayed in weeks, some held
    for a year, and six were never observed long enough to say.
    """
    W, H = 960, 600
    left, right, top = 190, 900, 150

    def half_life(c):
        vals = [v(r, c) for r in rows]
        pk = max(vals)
        if pk <= 0:
            return None
        pi = vals.index(pk)
        j = next((i for i in range(pi + 1, len(vals)) if vals[i] < pk * 0.5), None)
        return None if j is None else (j - pi) * 2

    entries = []
    D = lambda d: datetime.date.fromisoformat(d)
    end = D(rows[-1]['date'])
    for c in cols:
        hl = half_life(c)
        if hl is not None:
            entries.append((c.replace('supply_', ''), hl, 'halved'))
    entries.sort(key=lambda e: e[1])

    # Legs that never halved but were observed long enough to say so, plotted as a
    # second group. Leaving them out of the chart is what let the published prose
    # describe all nine as "right-censored" when three had simply held.
    held = []
    for c in cols:
        if half_life(c) is not None:
            continue
        vals = [v(r, c) for r in rows]
        pk = max(vals)
        if pk <= 0:
            continue
        pi = vals.index(pk)
        age = (end - D(rows[pi]['date'])).days
        if age >= 60:
            held.append((c.replace('supply_', ''), age, vals[-1] / pk * 100))
    held.sort(key=lambda e: -e[1])
    # One scale for both groups: held legs are plotted by days-observed (up to 346),
    # so scaling on the halved maximum alone pushed them off the frame.
    span = max([e[1] for e in entries] + [h[1] for h in held])
    bar = (right - left - 120) / span
    n = len(entries)
    row_h = min(26, (H - top - 120) / max(n, 1))

    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" role="img" aria-labelledby="t d">',
        '<title id="t">Days from each chain deployment\'s own peak to half of that peak</title>',
        f'<desc id="d">{n} of {len(cols)} legs halved inside the panel. Median '
        f'{statistics.median(e[1] for e in entries):.0f} days. Nine legs never halved: six peaked '
        f'within the final month and are right-censored, three had ample time and held.</desc>',
        f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>',
        '<text x="54" y="44" fill="#b75e12" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="12.5" font-weight="700" letter-spacing="1.2">DEPLOYMENT DECAY / HALF-LIVES</text>',
        '<text x="54" y="82" fill="#17324a" font-family="Georgia, \'Times New Roman\', serif" font-size="27">'
        'A peak is a moment, not a level.</text>',
        '<text x="54" y="108" fill="#667b87" font-family="Arial, sans-serif" font-size="13">'
        f'Days from each leg\'s own maximum to 50% of it — {n} of {len(cols)} legs crossed the threshold inside the panel'
        '</text>',
    ]

    n_total = n + len(held)
    med = statistics.median(e[1] for e in entries)
    svg.append(f'<line x1="{left+med*bar:.1f}" x2="{left+med*bar:.1f}" y1="{top-8}" y2="{top+n_total*row_h+6:.1f}" '
               f'stroke="#b75e12" stroke-width="1" stroke-dasharray="4 4" opacity="0.7"/>')
    svg.append(f'<text x="{left+med*bar+6:.1f}" y="{top-12}" fill="#8f4510" '
               f'font-family="Arial, sans-serif" font-size="11" font-weight="700">median {med:.0f}d</text>')

    for i, (name, hl, _) in enumerate(entries):
        yy = top + i * row_h
        svg.append(f'<text x="{left-12}" y="{yy+row_h*0.62:.1f}" text-anchor="end" fill="#17324a" '
                   f'font-family="Arial, sans-serif" font-size="11.5">{name}</text>')
        svg.append(f'<rect x="{left}" y="{yy+2:.1f}" width="{hl*bar:.1f}" height="{row_h-7:.1f}" rx="2" '
                   f'fill="#17324a" opacity="0.82"/>')
        svg.append(f'<text x="{left+hl*bar+7:.1f}" y="{yy+row_h*0.62:.1f}" fill="#667b87" '
                   f'font-family="Arial, sans-serif" font-size="11">{hl}d</text>')

    # held group: a lighter bar, labelled with days observed rather than a half-life
    for i, (name, age, retained) in enumerate(held):
        yy = top + (n + i) * row_h
        svg.append(f'<text x="{left-12}" y="{yy+row_h*0.62:.1f}" text-anchor="end" fill="#8f4510" '
                   f'font-family="Arial, sans-serif" font-size="11.5">{name}</text>')
        svg.append(f'<rect x="{left}" y="{yy+2:.1f}" width="{age*bar:.1f}" height="{row_h-7:.1f}" rx="2" '
                   f'fill="#b75e12" opacity="0.55"/>')
        svg.append(f'<text x="{left+age*bar+7:.1f}" y="{yy+row_h*0.62:.1f}" fill="#8f4510" '
                   f'font-family="Arial, sans-serif" font-size="11">held {retained:.0f}% after {age}d</text>')
    base_y = top + n_total * row_h + 34
    svg.append('<rect x="54" y="' + f'{base_y:.0f}' + '" width="852" height="86" rx="3" fill="#eef3f2" stroke="#d8dedc"/>')
    svg.append(f'<text x="76" y="{base_y+25:.0f}" fill="#b75e12" font-family="Arial, sans-serif" font-size="11" '
               'font-weight="700" letter-spacing=".8">NINE LEGS NEVER HALVED, AND THEY ARE NOT ONE GROUP</text>')
    svg.append(f'<text x="76" y="{base_y+48:.0f}" fill="#17324a" font-family="Arial, sans-serif" font-size="14" font-weight="700">'
               'Six peaked within the final month (right-censored). Three had time and held: Arbitrum 346d, Polygon 318d, Optimism 116d.</text>')
    svg.append(f'<text x="76" y="{base_y+66:.0f}" fill="#5b6f7a" font-family="Arial, sans-serif" font-size="11.5">'
               'A median over all seventeen legs would count non-events as slow decay; it is computed on the eight that crossed.</text>')
    svg.append('<text x="906" y="' + f'{H-14}' + '" text-anchor="end" fill="#7a8a91" font-family="Arial, sans-serif" font-size="10">'
               'Source: Suwappu Research \u00b7 generated by supply_decomposition.py</text>')
    svg.append('</svg>')

    os.makedirs(os.path.dirname(SVG_DECAY), exist_ok=True)
    with open(SVG_DECAY, 'w') as f:
        f.write('\n'.join(svg))


def write_gini_svg(rows, cols, v):
    """HHI and Gini, each indexed to 100 at the panel start.

    Two standard concentration measures on one panel, one axis, opposite
    directions. HHI is size-weighted and follows the largest leg down; Gini is
    rank-weighted and rises as the tail splits into many small legs.
    """
    W, H = 960, 620
    left, right, top, bottom = 96, 872, 168, 452
    n = len(rows)
    step = (right - left) / (n - 1)

    def hhi(r):
        t = sum(v(r, c) for c in cols)
        return sum((v(r, c) / t) ** 2 for c in cols if v(r, c) > 0)

    h = [hhi(r) for r in rows]
    g = [_gini([v(r, c) for c in cols if v(r, c) > 0]) for r in rows]
    h0, g0 = h[0], g[0]
    hi = [100 * x / h0 for x in h]
    gi = [100 * x / g0 for x in g]
    ymin, ymax = 45.0, 145.0

    def y(x):
        return bottom - (x - ymin) / (ymax - ymin) * (bottom - top)

    def poly(series):
        return ' '.join(f'{left + i*step:.1f},{y(x):.1f}' for i, x in enumerate(series))

    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" role="img" '
        f'aria-labelledby="t d">',
        '<title id="t">Two concentration measures, indexed, moving in opposite directions</title>',
        '<desc id="d">HHI across all seventeen legs loses 47% over the year and Gini across the '
        'same legs gains 6%. Both are computed on the same observations.</desc>',
        f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>',
    ]
    for val in (50, 75, 100, 125):
        yy = y(val)
        stroke = '#c9c3b4' if val == 100 else '#e6e2d6'
        dash = ' stroke-dasharray="4 3"' if val == 100 else ''
        svg.append(f'<line x1="{left}" x2="{right}" y1="{yy:.1f}" y2="{yy:.1f}" '
                   f'stroke="{stroke}" stroke-width="1"{dash}/>')
        svg.append(f'<text x="{left-10}" y="{yy+4:.1f}" text-anchor="end" fill="#8a8578" '
                   f'font-family="Arial, sans-serif" font-size="10.5">{val}</text>')

    svg += [
        f'<text x="{left}" y="52" fill="#b75e12" font-family="Arial, sans-serif" '
        f'font-size="11" letter-spacing="1.6" font-weight="700">TWO MEASURES / OPPOSITE DIRECTIONS</text>',
        f'<text x="{left}" y="92" fill="#17324a" font-family="Georgia, serif" font-size="25">'
        f'HHI says the year diversified. Gini says it did not.</text>',
        f'<text x="{left}" y="120" fill="#6b6a60" font-family="Arial, sans-serif" font-size="12.5">'
        f'Both computed on the same seventeen legs, both indexed to 100 on 26 July 2025.</text>',
    ]
    svg.append(f'<polyline points="{poly(hi)}" fill="none" stroke="#17324a" stroke-width="2.2"/>')
    svg.append(f'<polyline points="{poly(gi)}" fill="none" stroke="#b75e12" stroke-width="2.2"/>')

    # direct end labels
    # HHI ends near the floor and Gini near the ceiling, so the lower label goes
    # below its line and the upper one above it; both would otherwise sit on the
    # stroke of the other series.
    for series, col, name, dy in ((hi, '#17324a', 'HHI', 20), (gi, '#8f4510', 'Gini', -12)):
        yy = y(series[-1])
        svg.append(f'<circle cx="{right}" cy="{yy:.1f}" r="3.4" fill="{col}"/>')
        svg.append(f'<text x="{right-6}" y="{yy+dy:.1f}" text-anchor="end" fill="{col}" '
                   f'font-family="Arial, sans-serif" font-size="12" font-weight="700">'
                   f'{name} {series[-1]:.0f}</text>')

    svg.append(f'<line x1="{left}" x2="{right}" y1="{bottom}" y2="{bottom}" stroke="#c9c3b4"/>')
    for k in range(6):
        i = round(k * (n - 1) / 5)
        svg.append(f'<text x="{left+i*step:.1f}" y="{bottom+20}" text-anchor="middle" '
                   f'fill="#8a8578" font-family="Arial, sans-serif" font-size="10.5">'
                   f'{rows[i]["date"][:7]}</text>')

    svg += [
        f'<rect x="{left}" y="{bottom+48}" width="{right-left}" height="72" rx="6" fill="#f1eee2"/>',
        f'<text x="{left+18}" y="{bottom+72}" fill="#b75e12" font-family="Arial, sans-serif" '
        f'font-size="10.5" letter-spacing="1.4" font-weight="700">WHY THEY DIVERGE</text>',
        f'<text x="{left+18}" y="{bottom+95}" fill="#17324a" font-family="Arial, sans-serif" '
        f'font-size="12.5">HHI weights by size, so it follows the largest leg down 47%. '
        f'Gini weights by rank, so it rises 6% as the</text>',
        f'<text x="{left+18}" y="{bottom+112}" fill="#17324a" font-family="Arial, sans-serif" '
        f'font-size="12.5">tail splits into many small legs. Neither number is wrong; '
        f'neither is the whole year.</text>',
        f'<text x="{right}" y="{H-18}" text-anchor="end" fill="#8a8578" '
        f'font-family="Arial, sans-serif" font-size="10.5">'
        f'Source: Suwappu Research \u00b7 generated by supply_decomposition.py</text>',
        '</svg>',
    ]

    os.makedirs(os.path.dirname(SVG_GINI), exist_ok=True)
    with open(SVG_GINI, 'w') as f:
        f.write('\n'.join(svg))


if __name__ == '__main__':
    main()
