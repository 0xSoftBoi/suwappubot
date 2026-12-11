# The Aggregate Is Not the Portfolio: Cohort Decomposition of a Multichain Stablecoin Supply Panel

*Working paper, 10 December 2026; revised 11 December 2026. Suwappu Research. Author: Tsolmondorj Natsagdorj (0xSoftBoi).*

*This paper measures token-unit supply composition across a released 17-leg panel. It is not a reserve attestation, an audit, a valuation, or investment advice, and it makes no statement about the issuer's reserve portfolio, liquidity, or legal claims.*

**Companion to** *Measuring Protocol Backing of an Omnichain Dollar* (Paper 1). That paper asks whether backing accounts cover direct supply. This paper asks a narrower and prior question: **what does the aggregate supply series actually describe?**

---

## Abstract

Over 183 observations at 48-hour intervals (25 July 2025 – 25 July 2026), measured USDT0 supply across 17 chain legs rose 27.8% net and fell 56.1% from its peak. Both statements describe the same series.

Decomposing the panel by cohort — eight legs live at the first observation, nine first measured later — separates two regimes the aggregate conceals, and removing the single largest leg changes the sign of the story entirely:

| Series | Start | Peak (date) | End | Net | Peak to end |
|---|---|---|---|---|---|
| All 17 legs | 2,642.5m | 7,687.4m (18 Oct 25) | 3,378.3m | +27.8% | −56.1% |
| Incumbents (8) | 2,642.5m | 2,977.4m (19 Aug 25) | 1,996.4m | −24.5% | −32.9% |
| Entrants (9) | 0.0m | 5,375.4m (8 Oct 25) | 1,382.0m | — | −74.3% |
| All legs except Plasma | 2,642.5m | 3,059.6m (9 Mar 26) | 2,643.4m | +0.035% | −13.6% |

Three further results follow from the same panel. (i) The gross movement across the sixteen non-Plasma legs is 1,393m against a net of +0.9m, a ratio near 1,500:1. (ii) During Plasma's 26-day ramp the eight incumbent legs fell 470m while total supply rose 4,884m, so migration accounts for 8.8% of the increase and new issuance for the rest; measured along the path rather than between endpoints, the sixteen non-Plasma legs churn 11,945.6m for a net of +0.928m. (iii) Concentration is non-monotone: HHI runs 0.376 → 0.517 → 0.199, and the maximum is interior. Plasma's first difference explains 96.7% of the variance of the aggregate's first difference and its own variance equals the aggregate's, so the index's dispersion is also a property of one deployment. The legs themselves are close to uncorrelated (mean pairwise 48-hour correlation −0.005) with covariance terms of −4.0% of aggregate variance, so the chains are independent pools while the index is not. Over the same window HHI falls 47.2% while Gini rises 6.4%. Leadership changes inside the flat incumbent cohort (Arbitrum 38.6% to 44.3% of it, overtaking Polygon), and a legacy bridge-escrow layer outside the seventeen legs — 215.0m units, 6.4% of the aggregate, up 15.4% across the ramp — provides a third independent series showing no migration.

Backing was not the binding constraint: at the peak the lockbox held 7,722m against 7,687m of measured supply (ratio 1.0045), and no post-migration observation is below par.

The finding is a measurement caution, not a market claim: for a multichain asset an aggregate series is a sum over entities whose lifetimes differ, so it will be dominated by whichever deployment is largest at the time it is read.

---

## 1. Data

Input: `data/usdt0_timeseries.csv`, the released 17-leg panel from Paper 1. Per observation: aligned Ethereum block, per-leg `totalSupply()` for each deployment, aggregate backing-account balance, and a derived ratio. Sampling is 48-hourly; the panel is unbalanced by construction, because legs become live during the window.

Cohort assignment is mechanical and date-based:

- **Incumbent** — leg nonzero at observation 1 (n = 8: Arbitrum, Berachain, Flare, HyperEVM, Ink, Polygon, Rootstock, Unichain).
- **Entrant** — leg zero at observation 1 and nonzero later (n = 9: XLayer, Plasma, Optimism, Conflux, Mantle, Morph, Tempo, Stable, Monad).

The assignment says nothing about chain quality or issuer intent.

**A note on the derived columns.** In the generated CSV, `collateral` and `ratio` are the pre-correction series for the pre-migration window; Paper 1 documents the corrected pre-break coverage. This paper therefore uses only the `supply_*` columns for its findings and quotes backing arithmetic only from the post-migration window, where the perimeter is stable.

## 2. Results

### 2.1 Four series, one year

The incumbent peak (19 August 2025) precedes the entrant peak (8 October 2025) by seven weeks, and the total peaks between and slightly after them (18 October 2025). The aggregate does not trace either cohort; it traces their sum.

### 2.2 Excluding the largest leg

With Plasma removed the panel begins at 2,642.5m and ends at 2,643.4m, a net of +0.035% over 365 days. The gross movement across the remaining sixteen legs is 1,393m, giving a gross-to-net ratio near 1,500:1. The aggregate's apparent 27.8% growth is therefore one deployment's ramp plus noise.

| Series | Start | Peak (date) | End | Net | Peak to end |
|---|---|---|---|---|---|
| All 17 legs | 2,642.5m | 7,687.4m (18 Oct 25) | 3,378.3m | +27.8% | −56.1% |
| 8 legs live at start | 2,642.5m | 2,977.4m (19 Aug 25) | 1,996.4m | −24.5% | −32.9% |
| 9 legs first read later | 0.0m | 5,375.4m (8 Oct 25) | 1,382.0m | — | −74.3% |
| All legs except Plasma | 2,642.5m | 3,059.6m (9 Mar 26) | 2,643.4m | +0.03% | −13.6% |

### 2.3 The peak was one deployment

| Chain | 18 Oct 2025 | Share of total | 25 Jul 2026 |
|---|---|---|---|
| Plasma | 5,337m | 69.4% | 735m |
| Arbitrum | 976m | 12.7% | 885m |
| Polygon | 890m | 11.6% | 867m |
| HyperEVM | 189m | 2.5% | 108m |
| Ink | 91m | 1.2% | 67m |

Plasma went from first nonzero supply on 12 September 2025 to 5,349m on 8 October, then to 735m by the end of the panel (−86.3% from its own peak). A monitor reading only the aggregate would record a 175.7% increase over 26 days and a 56% nine-month decline with no backing event in between, because none occurred.

### 2.4 Routing, not migration

The largest single incumbent movement in that window is Polygon at −581m; Arbitrum gains 94m over the same 26 days. The aggregate change is therefore not a transfer between a source and a destination leg. Whatever capital left Polygon did not arrive on the other sixteen legs within the panel.

### 2.5 Concentration is non-monotone

| Date | HHI | Top-1 | Top-3 | Live legs |
|---|---|---|---|---|
| 26 Jul 2025 | 0.376 | 47.1% (Polygon) | 90.7% | 8 |
| 8 Oct 2025 | **0.517** | 69.8% (Plasma) | 94.1% | 10 |
| 18 Oct 2025 | 0.513 | 69.4% (Plasma) | 93.7% | 10 |
| 25 Jul 2026 | 0.199 | 26.2% (Arbitrum) | 73.6% | 17 |

End-point reporting implies monotone diversification. The measured path rose first: the maximum (0.517, on 8 October 2025) is interior, and the end-point value is 2.6× smaller than it. The concentration maximum and the supply maximum are ten days apart — the system was most concentrated as the ramp completed, and had begun to unwind before supply peaked.

### 2.6 Deployments decay

For each leg we compute the time from its own maximum to half that maximum. Eight of the seventeen legs cross the threshold inside the panel; the rest do not, and the distinction matters for how the median is read.

| Leg | Half-life from peak | Retention at end |
|---|---|---|
| Berachain | 14 days | 32.2% |
| Plasma | 26 days | 13.7% |
| Unichain | 38 days | 4.5% |
| Mantle | 42 days | 54.1% |
| Rootstock | 70 days | 45.2% |
| Ink | 102 days | 26.6% |
| Flare | 174 days | 26.9% |
| HyperEVM | 246 days | 47.5% |
| Median, 8 of 17 legs | 56 days | — |

The nine legs that never halve are not one group. Six peak within the final month — four on the last observation — and are right-censored: their half-life is unobserved, not infinite. Three had ample time after their own peak and genuinely did not halve: Arbitrum (346 days after peak, 75.8% retained), Polygon (318 days, 58.5%), Optimism (116 days, 65.2%). These are slow-decaying deployments rather than censored observations, and collapsing them with the six would have hidden both facts. A median computed over all seventeen legs would be biased upward by the censored six, which is why it is reported on the eight that crossed the threshold.

### 2.7 Legs arrive in batches

First-nonzero readings cluster. Seven distinct dates produce the nine legs that arrive after the panel begins, and one date carries three of them.

| Date | Legs | Names |
|---|---|---|
| 6 Sep 2025 | 1 | XLayer |
| 12 Sep 2025 | 1 | Plasma |
| 11 Nov 2025 | 3 | Conflux, Mantle, Optimism |
| 7 Feb 2026 | 1 | Morph |
| 19 Mar 2026 | 1 | Tempo |
| 21 Jul 2026 | 1 | Monad |
| 25 Jul 2026 | 1 | Stable |

A shared date is a deployment batch, not three legs independently attracting demand inside the same 48 hours. Chain-level growth is therefore a weak demand signal at the point of arrival: the arrival is administrative, and only the ramp afterwards is a market observation.

### 2.8 The path, not the endpoint

Peak-to-end is a single pair of observations. Three path statistics characterise the year better.

| Statistic | All 17 legs | Ex-Plasma |
|---|---|---|
| Max drawdown from a running high | −57.4% | −26.1% |

Averaged over the 182 inter-observation intervals, the aggregate moved 124.3m units per 48 hours in absolute terms; the largest single rise was +2,162.5m and the largest fall −1,584.2m.

The largest leg changed hands three times: Plasma held the top position in 101 of 183 observations (55.2%), Arbitrum in 51 (27.9%), Polygon in 31 (16.9%). A series whose leading term is a different entity at different dates is not describing one system across time.

### 2.9 Concentration excluding the largest leg

HHI on the full panel is dominated by whichever deployment is largest. Removing Plasma asks whether the *rest* of the system is diversifying.

| Date | HHI, 17 legs | HHI, ex-Plasma | Effective legs, ex-Plasma |
|---|---|---|---|
| 26 Jul 2025 | 0.376 | 0.376 | 2.66 |
| 8 Oct 2025 | **0.517** | 0.332 | 3.01 |
| 25 Jul 2026 | 0.199 | **0.247** | 4.05 |

On the full panel the maximum is interior (0.517 on 8 October 2025). Excluding Plasma the interior maximum disappears: the remaining sixteen legs run 0.376 → 0.332 → 0.247, monotonically less concentrated. The October squeeze was therefore not the system concentrating; it was one deployment arriving on top of a system that was diversifying underneath it. Both statements describe the same panel, which is why a headline HHI on the aggregate cannot distinguish a system that concentrated from a system that gained a very large member.

### 2.10 The tail is a count, not a balance

| Date | Legs under 1% of aggregate | Their share of supply |
|---|---|---|
| 26 Jul 2025 | 2 | 0.1% |
| 18 Oct 2025 | 4 | 1.5% |
| 25 Jul 2026 | 8 | 3.0% |

Eight of seventeen legs sit below 1% of aggregate supply at the end of the panel and hold 3.0% between them. The live-deployment count rose from 8 to 17 across the year while the tail's economic weight stayed in low single digits. A claim resting on "chains supported" describes administrative reach, not the distribution of balances.

The same fact in integer counts, which need no interpretation:

| Date | Live legs | Legs carrying 50% | Legs carrying 90% |
|---|---|---|---|
| 26 Jul 2025 | 8 | 2 | 3 |
| 18 Oct 2025 | 10 | 1 | 3 |
| 25 Jul 2026 | 17 | 2 | 6 |

Live deployments more than doubled and the count needed to carry 90% of supply went from three to six. That increment is the whole of the measured diversification, and it is located in the tail rather than at the top.

### 2.11 Churn through the year, not between two dates

§2.2 reports 1,393m of gross movement across the sixteen non-Plasma legs. That statistic is endpoint gross — the sum of each leg's |end − start| — and it is a floor, not a measurement of activity. A leg that rises and falls back to its starting value contributes zero to it while possibly carrying billions through the year. Summing |Δ| at every 48-hour step measures the path.

| Measure | All 17 legs | Excluding Plasma |
|---|---|---|
| Endpoint gross, \|end − start\| | 2,127.4m | 1,393m |
| Path gross, Σ\|48h Δ\| | 32,285.2m | 11,945.6m |
| Net change over the window | +735.8m | +0.928m |
| Path gross per unit of net | 43.9:1 | 12,866:1 |

The path is 15.2× the endpoint figure for the full panel. Plasma accounts for 20,339.6m of it, 63.0%; the ranking of the next four legs is Arbitrum 3,157.5m (9.8%), Polygon 2,281.2m (7.1%), Mantle 1,875.2m (5.8%) and HyperEVM 1,137.6m (3.5%). Excluding Plasma, the remaining legs churn 11,945.6m to net +0.928m, a ratio of 12,866:1 — an order of magnitude above the 1,500:1 implied by the endpoint calculation in §2.2. The endpoint statistic is therefore correct but strongly conservative, and the direction of its error is the flattering one for a coverage claim.

A second route reaches the same conclusion about the aggregate's dynamics rather than its levels. Regressing the 48-hour change in total supply on each leg's 48-hour change:

| Leg | R² | Correlation | Slope |
|---|---|---|---|
| Plasma | 0.967 | 0.983 | 0.984 |
| Arbitrum | 0.025 | −0.158 | −0.017 |
| Polygon | 0.025 | 0.160 | 0.021 |
| Mantle | 0.003 | — | — |

One leg explains 96.7% of the variance of the aggregate's first difference; no other leg exceeds 2.5%. Bounded VIX-style or value-at-risk constructions fitted to total supply on this panel would in effect be estimating Plasma's variance and reporting it as a system property. That is a stronger statement than the net-change decomposition in §2.1, because it holds for the *dispersion* of the series and not only for its drift.

### 2.12 Seventeen pools, not one system

Sections 2.1–2.11 concern levels. The panel also constrains *coupling*, and on that question it points the opposite way to the level results.

Restricting to the eight legs present from the first observation removes both zero-fill and censoring, so pairwise correlation of their 48-hour changes is interpretable. Across all 28 pairs the mean is **−0.005**; the most negative pair is Flare/Polygon at −0.311 and the most positive is Berachain/Rootstock at +0.260. No pair co-moves strongly and the average is zero.

The variance decomposition says the same thing formally:

| Component | Value | Share of aggregate variance |
|---|---|---|
| Aggregate 48h variance | 9.967e16 | 100% |
| Sum of the 17 legs' own variances | 1.037e17 | 104.0% |
| All covariance terms | −4.035e15 | −4.0% |
| Plasma's own variance | 9.971e16 | 100.0% |
| Polygon's own variance | — | 1.8% |
| Arbitrum's own variance | — | 1.1% |

Positive common flow would make the covariance terms large and positive, so that the aggregate was more volatile than the sum of its parts. They are −4.0%, which is the signature of approximately independent processes. Meanwhile Plasma's own variance equals the aggregate's to the stated precision: the index's dispersion is one deployment's dispersion plus components that net out.

The joint reading is the paper's thesis in a second dimension. The chains are not coupled — there is no common funding flow visible at 48-hour resolution — but the reported index is coupled to whichever deployment is currently largest. Flow diversification and headline concentration are therefore not in tension; they are separate facts about the same panel, and a risk construction that assumes the aggregate is one object will misstate both.

### 2.13 HHI and Gini disagree about the direction of the year

§2.5 shows HHI is non-monotone. A second standard measure, Gini across live legs, is not merely differently shaped — it moves the opposite way over the full window.

| Measure | 26 Jul 2025 | Panel peak | 25 Jul 2026 | Change |
|---|---|---|---|---|
| HHI, 17 legs | 0.376 | 0.517 (8 Oct 2025) | 0.199 | −47.2% |
| Gini, live legs | 0.662 | 0.774 (20 Oct 2025) | 0.704 | +6.4% |

HHI is size-weighted and is dominated by the largest leg, which shrank; Gini is rank-weighted and rises when the tail splits into many small legs, which it did. Both describe the panel correctly. Two readers given one measure each would reach opposite conclusions about whether the system concentrated, and neither would have made a computational error.

The two maxima are eight days apart (8 and 20 October) and bracket the supply peak on 18 October, which is worth recording as a caution against dating "the concentration event" from a single index.

### 2.14 The leader changed inside the incumbents

The ex-Plasma result in §2.2 — sixteen legs, 1,393m endpoint gross, +0.9m net — is compatible with a static internal split. Shares inside the original eight moved enough to change the leader.

| Original leg | Start share | End share | Change |
|---|---|---|---|
| Arbitrum | 38.6% | 44.3% | +5.7pp |
| Polygon | 47.1% | 43.4% | −3.7pp |
| Unichain | 5.0% | 0.3% | −4.7pp |
| HyperEVM | 3.6% | 5.4% | +1.8pp |
| Berachain | 0.1% | 1.9% | +1.9pp |
| Flare | 2.7% | 1.2% | −1.6pp |
| Ink | 2.8% | 3.4% | +0.5pp |
| Rootstock | 0.1% | 0.1% | +0.0pp |

The cohort total falls 24.5% while Arbitrum overtakes Polygon inside it. This is the leadership change counted in §2.8's persistence statistic, and it occurs within the cohort whose aggregate nets to zero. A flat aggregate is therefore compatible with a change of leader, which is a further reason not to read an aggregate level as a statement about composition.

### 2.15 A legacy layer outside the panel, and the measurement bounds

Three bridge escrow balances are recorded alongside the supply legs and are not part of them. They total 243.3m units at the start and 215.0m at the end:

| Escrow | Start | End |
|---|---|---|
| Optimism L1Bridge | 243.196m | 214.897m |
| Arbitrum L1Gateway | 0.140m | 0.139m |
| Polygon ERC20Pred | 0.000m | 0.000m |
| Total | 243.3m | 215.0m (−11.6%) |

This is the third independent series bearing on the migration question of §2.4, and the third to show no drain. It falls 11.6% over the year while the aggregate rises 27.8%; across the Plasma ramp it **rises 15.4%** (198.0m to 228.5m); it falls in only 35 of 182 intervals; its low (144.2m) is on 21 February 2026 and its high (258.7m) on 5 August 2025, before the ramp. The layer is 9.2% of the aggregate at the start and 6.4% at the end, so any completeness claim about the seventeen-leg series should state the residual.

Three measurement bounds are checkable and are therefore checked. Across 3,094 leg-intervals (17 legs × 182 transitions) **17 readings (0.55%)** repeat a nonzero value from the prior observation, 11 of them on Morph (mean supply 2.5m). The `chains_rpc_error` flag is set on exactly **15 consecutive observations, 18 January to 15 February 2026**, a contiguous 28-day block; through it the count of legs with a nonzero balance is unchanged, no leg freezes or zeros, and the mean absolute 48-hour change is 59.7m against 129.5m outside — the episode coincided with a quiet stretch rather than a broken one. Finally the recorded `chains_live` count exceeds the number of legs with a nonzero balance on 33 of 183 observations, by at most two, and is never below it, so the metadata never asserts a deployment the balance column contradicts.

These bounds do not resolve the zero-fill caveat in §4, under which an archive-unreadable leg and an undeployed leg remain indistinguishable. They do bound the frozen-read and RPC channels at a level too small to move any figure in this paper.

### 2.16 Reconciliation: which boundary this figure draws

"Stablecoin supply" is not a single measurement, and the providers that publish it disagree in ways large enough to change a headline. Artemis subtracts bridged supply from chain totals. usdc.cool reports `TokenSupply − Treasury − Banned` as native supply and `Native + BridgedIn − BridgedOut` as net supply. Allium publishes total, circulating and adjusted-circulating supply with a per-deployment `is_native` flag. DefiLlama reports `Minted` and `Bridged In` as separate columns on the same row. None of these is wrong; each states a boundary, and a figure is comparable only once its boundary is known.

This panel is one issuer's omnichain representation. Its seventeen legs are native issuance for that instrument. Three legacy bridge escrows are captured alongside and are not part of the legs:

| Line | 26 Jul 2025 | 25 Jul 2026 |
|---|---|---|
| Sum of 17 native chain legs — the aggregate used throughout | 2,642.5m | 3,378.3m |
| Legacy bridge escrows — recorded, excluded | 243.3m | 215.0m |
| Sum of both | 2,885.8m | 3,593.4m |

The legs are 91.6% of the combined opening total and 94.0% of the closing one, and the combined series peaks at 7,905.5m on 18 October 2025. All shares in this paper use the seventeen-leg denominator. A reader who adds the legacy layer is comparing against a system 8.4 points larger at the start; the largest effect is on the entrant's share, and it does not change any conclusion.

The same information, in the form on-chain metric research generally expects:

| Field | This study |
|---|---|
| Metric | Supply by chain deployment and its aggregate, in token units |
| Unit | Token units, not USD. No price, peg or mark applied. |
| Address set | 17 chain deployments of one omnichain stablecoin; no wallet-level data |
| Entity model | None — no clustering, holder classes or labels |
| Time boundary | UTC timestamp, 48-hour cadence, 183 observations, 26 Jul 2025 – 25 Jul 2026 |
| Price source | None |
| Transformation | Cross-leg summation; shares, HHI, Gini, half-lives and gross movement from the leg series. No smoothing on any published figure. |
| Revision policy | Panel fixed; a changed figure is a defect in the replication code, not a data revision |

Two rows carry most of the weight. "No smoothing" is deliberate: the results are path properties — interior maxima, path-versus-endpoint churn, a variance decomposition — and each would be attenuated or destroyed by a moving average. "Token units, not USD" is the other: at a stable peg the two coincide, so applying a price would add a dependency and change nothing.

The generated artefacts in `data/` implement this record mechanically. `supply_long.csv` is the panel in tidy long form (3,111 rows: 183 observations × 17 legs) with cohort and age annotations; `metrics.json` carries the headline figures together with their definitions and the reconciliation above. Both are produced by `supply_decomposition.py --write-data`, so neither can drift from the analysis, and the verifier reconstructs the aggregate from `supply_long.csv` rather than trusting the file.

## 3. Interpretation

Five implications, stated narrowly.

1. **Aggregate supply is a lifetime-weighted sum.** Any coverage or size metric computed on it inherits the largest deployment's launch and unwind. Cohort splits are cheap to compute and change the interpretation materially.
2. **Gross and net are different questions, and endpoint gross is a floor.** A net change near zero is compatible with 1,393m units of endpoint reallocation and 11,945.6m along the path. Reporting the net alone hides the churn; reporting endpoint gross alone understates it by an order of magnitude; reporting gross without the net hides that nothing accumulated. All three belong in the same table.
3. **Composition belongs in the control set.** The backing ratio stayed above par across the whole episode, so a control limited to "is it backed" would not have registered the event the data record.
4. **Report paths, not endpoints, for concentration.** A one-year HHI delta of −0.177 is true and misleads; the maximum of the path (0.517) occurred mid-year.
5. **Coupling has to be measured separately from level.** The legs' 48-hour changes average a correlation of −0.005 and the covariance terms are −4.0% of aggregate variance, so the pools are independent; but Plasma's own variance is 100.0% of the aggregate's. Diversification of flow and concentration of the reported number coexist, and a variance model built on the index conflates them.
6. **No single concentration measure is adequate, and two can contradict.** HHI falls 47.2% while Gini rises 6.4% over the same year on the same legs. That is not a defect in either statistic but a statement about what each one weights, and it is the strongest available argument against headline concentration reporting.
7. **State the boundary before quoting a number.** The same stablecoin shows different totals across providers because they draw different boundaries around bridged supply and issuer treasuries. This paper's aggregate is 17 native legs; it excludes 215.0m units of legacy escrow, 6.4% of the closing combined total, and states so.
8. **A flat aggregate is not a static one, and the frame has edges.** The eight original legs net to −24.5% while Arbitrum overtakes Polygon inside them, so composition can change under a stable total. Separately, 215.0m units — 6.4% of the aggregate — sit in legacy bridge escrows outside the seventeen-leg series, so a completeness claim must state what it excludes.
9. **Concentration must be measured with and without the largest member.** The two readings disagree about direction, not just magnitude: on the full panel the path peaks mid-year, while excluding the largest deployment it is monotone. A single HHI cannot tell a system that concentrated from a system that gained a very large member, and reporting one without the other invites the wrong conclusion in either direction.

## 4. Limits

- **Zero-fill.** A zero leg may be undeployed or archive-unreadable; the two are indistinguishable in the raw collection (Paper 1, §4). Historical supply is biased down, which inflates the entrant contribution at the margin.
- **Supply ≠ usage.** No holders, transfer volume, or velocity is in this panel. Idle escrow and active circulation are identical in this series. Any inference from supply to users or to economic activity is unsupported by this data.
- **Descriptive only.** No causal claim is made about entrants and incumbents; both series are consistent with operator decisions and with market flows, and this design cannot separate them. The 8.8% routing figure bounds migration *within the panel window*; it does not prove that no migration occurred.
- **Cadence and coverage.** 48-hour sampling; two observations straddle the August 2025 perimeter migration; one asset; one year. The shared-entry-date result is a property of the sampling cadence as much as of the deployments: at 48-hour resolution, coins that went live the same afternoon cannot be separated.

## 5. Replication

`code/supply_decomposition.py` reads `data/usdt0_timeseries.csv` and prints every figure in this paper — the four-series decomposition, the round-trip gross-to-net ratio, per-leg half-lives with the censored legs separated from the slow-decaying ones, the ramp-window routing test, the entry batches, drawdown and step size, top-leg persistence, concentration excluding the largest leg, the tail share and legs-to-threshold counts, the path-versus-endpoint churn with its variance decomposition, the pairwise co-movement matrix, the HHI-against-Gini comparison, within-cohort share shifts, the legacy escrow layer, and the measurement-coverage bounds — with no network access. `--write-data` regenerates `data/supply_long.csv` and `data/metrics.json`. `--write-svg` regenerates all four exhibits: `social/supply-decomposition.svg`, `social/supply-concentration-path.svg`, `social/supply-decay.svg` and `social/supply-index-disagreement.svg`.

```
python3 code/supply_decomposition.py --write-svg
```

`code/verify_supply_decomposition.py` is the guard on the published numbers. It re-derives all 255 figures quoted in this paper and in the article by an independent route and exits non-zero on any disagreement, so a number cannot drift from the data it cites without failing. It is the reason four published figures were corrected on revision: a 27.9% net change that is 27.8%; a claim that all nine non-halving legs were right-censored when three had ample time and genuinely held; an HHI maximum of 0.513 placed on the supply-peak date when the true panel maximum is 0.517 eight days earlier; and a Gini peak read off a sampled path (0.769 on 14 October) when the panel maximum is 0.774 on 20 October.

```
python3 code/verify_supply_decomposition.py
```

## 6. Disclosures

Suwappu builds cross-chain execution infrastructure spanning several chains measured here and holds operational stablecoin balances, including USDT and USDT0, incidental to running that infrastructure, with no directional position informed by this analysis. No issuer or chain named reviewed this paper before publication. Nothing here is investment advice, a reserve attestation, an audit or legal opinion, or a recommendation concerning any asset.
