// Research / writing feed. Published posts carry full markdown `body` (rendered
// with the same pipeline as the docs). "planned" posts show as upcoming on the
// index — credible roadmap, not fabricated content.

import stats from '@/data/stats.generated.json';

export type ResearchPost = {
  slug: string;
  title: string;
  date: string; // ISO; empty for planned
  updated?: string; // ISO revision date when materially revised after publication
  category:
    | 'Protocol'
    | 'Architecture'
    | 'Security'
    | 'Agents'
    | 'Benchmarks'
    | 'Reserve risk'
    | 'Mechanism design'
    | 'Empirical test'
    | 'Payments control'
    | 'Execution governance'
    | 'Model risk'
    | 'Model validation'
    | 'Tokenized assets';
  /**
   * 'research' = measurement/theory with released data and a stated method;
   * 'engineering' = how a shipped system works, verified against the code at
   * a stated date. The index renders them in separate sections.
   */
  kind: 'research' | 'engineering';
  excerpt: string;
  readMins?: number;
  status: 'published' | 'planned';
  /** Topic terms emitted into the post's ScholarlyArticle structured data. */
  keywords?: string[];
  /** Canonical long-form paper in the public replication bundle, when one exists. */
  paperPath?: string;
  /** Institutional report edition, when a study has been packaged as a PDF. */
  report?: {
    path: string;
    title: string;
    subtitle: string;
    date: string;
    pages: number;
    metrics: Array<{ value: string; label: string }>;
  };
  /** Editorial artwork: conceptual, never the quantitative evidence object. */
  heroArt?: {
    src: string;
    alt: string;
    caption: string;
  };
  /** Quantitative evidence visual; used on the index when no editorial art exists. */
  indexFigure?: {
    src: string;
    alt: string;
    caption: string;
  };
  /** Compact assurance label rendered above every published article. */
  evidence?: {
    status: string;
    asOf: string;
    basis: string;
    boundary: string;
  };
  body?: string;
};

const TEMPO_BODY = `# The fee payer as a treasury control surface: sponsored execution on Tempo

*Engineering control note. Revised and source-verified on 8 August 2026 against current main and Tempo's primary specifications. This is a capability review, not evidence that sponsorship is enabled in production.*

Viewed from a wallet, fee sponsorship looks like UX. Viewed from a bank, it is **delegated expense authority**: the account that authorizes movement of the asset can be different from the account that accepts the network-fee liability. That is the more interesting primitive.

The separation creates the possibility of a centrally governed network-fee account for customers, applications, or autonomous agents without giving that sponsor authority over the underlying payment instruction. It can turn a fragmented requirement to keep every transacting account funded for fees into a service-level treasury function. But it only becomes institutionally useful if the sponsor budget is reserved, reconciled to realized receipts, and governed as carefully as any other operating cash account.

"Gasless" is therefore the wrong frame. The fee still exists. Sponsorship changes **who is charged, who is authorized to incur the charge, and where the operating cost is controlled**.

## One primitive, five institutional readings

| Seat | Decision question | Current answer |
|---|---|---|
| Treasury | Can network fees be centralized instead of pre-positioned across every transacting account? | **Mechanically yes.** Tempo separates fee payer from sender; Suwappu configures a sponsor wallet. Realized-cost reconciliation is not implemented. |
| Payments operations | Does a sponsor outage necessarily stop the customer's payment? | **No by design.** The current engine falls back to a user-paid Tempo path, which preserves an execution route but changes who bears the fee. |
| Product / P&L | Can fee sponsorship become a priced or tiered service with per-client chargeback? | **The primitive permits the accounting separation; the current source does not implement or prove that commercial layer.** |
| Technology / operational risk | Are the stated limits hard budget controls? | **Not yet.** Check and record are non-atomic, actual fees are not settled to the ledger, and the configuration namespace is ambiguous. |
| Settlement / risk | Does fee sponsorship establish asset finality, liquidity, or issuer quality? | **No.** It changes fee liability and authorization; those are separate assurance questions. |

The central-bank lens is deliberately narrower still. [CPMI-IOSCO's guidance on applying the PFMI to systemically important stablecoin arrangements](https://www.bis.org/cpmi/publ/d206.htm) treats the transfer function within a broader governance, risk-management, and settlement-finality perimeter. This note does **not** classify Tempo or Suwappu as a systemically important stablecoin arrangement. The useful discipline is the separation of questions: a fee-payer signature can change who owes the network fee without answering when a payment is legally final, whether the settlement asset is liquid, or what credit claim sits underneath it.

## Executive control view

| Control question | Source-verified implementation | Assurance boundary |
|---|---|---|
| Who authorizes the swap? | Sender signs the Tempo transaction; a distinct sponsor counter-signs as fee payer | Two signatures reduce role ambiguity but do not establish production key-governance quality |
| What is sponsored? | Approval and swap calls are batched into one type-0x76 transaction | Atomic call construction is code-verified; runtime success is not measured here |
| What are the policy limits? | 3 sponsored transactions per user, lifetime; $100 estimated sponsor spend per UTC day globally | These are configured policy thresholds, not proven hard financial limits under concurrency |
| Does accounting survive restarts? | Per-user count and daily estimated spend are persisted in the database | Persistence is verified in source; database availability and reconciliation are outside this note |
| What happens if sponsorship fails? | The engine falls through to the normal user-paid Tempo path | Sponsorship failure does not intentionally fail the swap, but the user-paid transaction can still fail on its own terms |
| Which configuration controls the swap path? | Runtime sponsorship reads \`tempo_fee_sponsor_enabled\` and a named sponsor wallet record | A second, similarly named \`tempo_fee_sponsorship_enabled\` / \`tempo_sponsor_address\` configuration pair has no runtime consumer in this source snapshot; the namespace should be reconciled before operational use |
| Is the feature live? | The feature flag defaults to **off** and requires a funded sponsor wallet | **Production enablement is UNVERIFIED**; repository state is not runtime evidence |

![Control map showing sender authorization, a single type-0x76 approve-and-swap transaction, sponsor fee authorization, and the current policy-control boundary.](/research/tempo-fee-payer-control.svg "Implementation verified in source; production enablement remains unverified. Current limits are policy thresholds, while reservation and realized-fee settlement remain control gaps.")

That final distinction is the most important correction to the original version of this note. A built path, a passing test, and a production-enabled control are three different evidence states.

## The strategic value is cost-account separation, not a free transaction

For a treasury team, the operational problem is not the absolute size of a single network fee. It is the need to provision, authorize, monitor, and reconcile fee balances across every account that may need to move money. A fee-payer primitive changes the topology of that problem: asset authority stays with the sender while the network-cost account can be centralized.

That creates three possible institutional benefits **if** the control layer is completed: less fee-token inventory stranded across user accounts; one place to apply client or service-level sponsorship policy; and receipt-level unit economics that can support internal chargeback or product pricing. None of those benefits is measured in this note, and the current implementation does not yet produce the realized-fee ledger needed to prove them.

The distinction matters because a bank should not confuse a protocol primitive with an operating model. The primitive supplies separated signatures. The operating model still needs entitlement, budget reservation, key governance, reconciliation, exception handling, and evidence that the production configuration matches the approved policy.

## Protocol mechanism: two authorization domains, one transaction

[Tempo's transaction specification](https://docs.tempo.xyz/docs/protocol/transactions/spec-tempo-transaction) defines type **0x76** with native fee sponsorship: a third-party fee payer can pay fees for a sender. [Tempo's fee specification](https://docs.tempo.xyz/docs/protocol/fees/spec-fee) makes the fee token part of the fee-payer commitment. The protocol therefore separates payment authorization from fee authorization without requiring an ERC-4337 paymaster contract.

Suwappu constructs the transaction through the official \`pytempo\` SDK. The sender signs the sender hash; the sponsor signs the fee-payer hash after the fee token is set. The current path batches \`approve(DEX, amount)\` and \`swapExactAmountIn(...)\` as two calls in the same Tempo transaction before broadcast. For the sponsored path, there is no separate on-chain approval transaction to pre-fund.

This does **not** mean a sponsored swap is free. The user's network-fee debit is zero because the sponsor pays it; swap fees, spread, and slippage remain economic costs of the trade.

## The limits are persistent, but they are not a ledger-grade budget control yet

The implementation persists sponsorship state in \`tempo_sponsorships\`: one row per user carries the lifetime transaction count and the UTC-day spend accumulator. That fixes an earlier design in which process restarts could reset counters.

Two control limits remain important for a bank-grade reading:

- **Budget accounting uses a fixed estimate, not realized fee receipts.** After broadcast the engine records **$0.001** against the sponsorship budget. Tempo's protocol documentation says the base fee is calibrated so a TIP-20 transfer costs less than $0.001, but an approve-plus-swap transaction is not a TIP-20 transfer and the code does not reconcile the booked estimate to the actual fee paid. The current $100 figure is therefore an **estimated-spend policy limit**, not a realized-cost cap.
- **Check and record are separate operations.** Eligibility is read before the on-chain transaction and the counter is incremented after broadcast. Concurrent requests can observe the same remaining allowance before either records its spend. Without an atomic reservation, the three-transaction and daily-budget thresholds should not be described as mathematically hard under race conditions.

The scale check makes the first problem easier to see. At the code's fixed **$0.001 booking amount**, a $100 daily counter is arithmetically equivalent to **100,000 booked units** before the global counter reaches its threshold. That is not a throughput claim: the per-user limit, traffic, balances, chain capacity, failures, and actual fees all bind independently. It is simply why the word *budget* should not be read as a reconciled $100 cash ceiling. The counter is only as accurate as the estimate posted into it.

There is also a **configuration-governance issue** to remove before operational reliance. Current source declares both \`tempo_fee_sponsor_enabled\` and \`tempo_fee_sponsorship_enabled\`. The executable swap sponsorship service reads the former; a repository-wide runtime search finds the latter and \`tempo_sponsor_address\` only in settings, tests, and the capability manifest, not in the swap execution path. An operator can therefore set a plausible-looking sponsorship flag that does not activate this control. The appropriate remediation is one canonical enablement variable, one documented sponsor-key source, and a boot-time assertion that the configured control plane matches the executable one.

Those gaps do not invalidate sponsorship. They define the next control step: reserve budget atomically before signing, settle the reservation to the receipt's actual fee, and monitor reservation/settlement exceptions.

## Stablecoin fees reduce one treasury dependency; they do not remove treasury controls

[Tempo's current fee specification](https://docs.tempo.xyz/docs/protocol/fees/spec-fee) documents stablecoin-denominated network fees, avoiding the need for a separate volatile native gas asset. Its [performance documentation](https://tempo.xyz/developers/performance) scopes the sub-$0.001 statement to a standard TIP-20 transfer; that is why this note does not apply the figure to Suwappu's approve-plus-swap call bundle. Suwappu currently configures \`pathUSD\` as the sponsorship fee token. For an agent or treasury workflow, that removes one funding dependency but introduces another: the sponsor wallet must remain funded in an eligible fee token and its authorization must be governed separately from users' spending authority.

A useful operating model is therefore:

| Layer | Required control |
|---|---|
| Sender authority | User or scoped access key signs only the intended call set |
| Sponsor authority | Separate sponsor key signs only permitted fee-payer transactions |
| Budget | Atomic reservation, realized-fee settlement, daily exception reporting |
| Availability | Explicit behavior when sponsor key, balance, database, or Tempo RPC is unavailable; fail boot on ambiguous sponsorship configuration |
| Evidence | Receipt-level reconciliation linking user intent, sponsor authorization, fee token, actual fee, and final status |

## Evidence ledger

The protocol claims in this note come from Tempo's [type-0x76 transaction specification](https://docs.tempo.xyz/docs/protocol/transactions/spec-tempo-transaction), [fee specification](https://docs.tempo.xyz/docs/protocol/fees/spec-fee), and current [performance documentation](https://tempo.xyz/developers/performance). The institutional control framing uses [CPMI-IOSCO's stablecoin PFMI guidance](https://www.bis.org/cpmi/publ/d206.htm) only as a risk-separation lens; it is not a classification of Tempo or Suwappu.

The implementation claims are source observations from current Suwappu main: the sponsorship policy service, Tempo swap construction, keychain, settings, persistence model, and their call sites. Repository state can establish what software is written to do. It cannot establish a production feature flag, sponsor balance, key-control procedure, receipt population, realized fee, uptime, or legal settlement status. Those remain outside this note until runtime evidence is collected.

## Deployment conclusion

The code supports the mechanism and the protocol supports the primitive. The source snapshot does **not** prove that the feature is enabled for users today: \`tempo_fee_sponsor_enabled\` defaults to false, and this review inspected no production flag, sponsor balance, or receipt sample. For that reason the correct status is **implementation verified; production enablement unverified**.

That is also the reason we no longer use "gasless" as the headline claim. For an institutional audience, the economically relevant statement is narrower and more useful: **Tempo can separate transaction authority from network-fee liability; Suwappu has implemented that path with persisted policy limits, but the current spend control still needs atomic reservation and actual-fee reconciliation before it should be treated as a hard treasury budget.**
`;

const ROUTING_BODY = `# A router is an execution policy: price, evidence quality, and the TCA gap

*Engineering control note. Revised and verified against current main on 8 August 2026. This describes Suwappu's decision function; it does not claim regulatory "best execution" or prove superior realized execution.*

An aggregator is a list of connectivity. A router is a **policy for making a financial decision under time pressure and imperfect evidence**. That distinction is the institutional story.

The important questions are not how many logos appear on a page. They are: **what population is eligible for this order, what objective chooses the winner, which inputs are trusted enough to enter that objective, which risks are constraints rather than prices, and what evidence exists after execution?** Current source gives a materially different answer from the previous version of this note.

## "Best" changes with the seat making the decision

| Seat | What good execution means | What current source proves |
|---|---|---|
| Execution desk | Maximize economic output from the eligible comparison set | Gross output is always usable; trusted gas can be netted; provider time can break a close cross-chain race |
| Treasury | Avoid tying up value for longer than the price improvement justifies | Time enters only through a fixed 10bp / greater-than-2x speed rule; no explicit liquidity-at-risk value is calibrated |
| Market / venue risk | Do not accept an economically attractive route whose bridge, venue, or finality risk breaches appetite | Those risks are **not** terms in the current ranking objective and need separate eligibility controls |
| Operations | Prefer routes that actually complete, not merely quote well | Realized failure, revert, and finality outcomes are not yet joined into published selection analytics |
| Model governance | Know which data, fallback branch, and policy version produced the decision | The engine has explicit trust gates and route-comparison telemetry; full outcome validation remains the gap |

The wholesale-FX analogy is useful as governance vocabulary, not as regulatory mapping. The [FX Global Code](https://www.globalfxc.org/fx-global-code/) describes global good-practice processes for a robust, transparent wholesale market supported by resilient infrastructure and explicitly says it does not itself impose legal or regulatory obligations. The transferable idea is that competitive price is one part of execution quality; policy, disclosure, resilience, and post-trade evidence sit around it. This article does not claim the Code applies to these routes.

## Executive finding

Suwappu's generated roster contains **${stats.routerCount} integrations**: ${stats.routers.join(', ')}. No order races all ${stats.routerCount}. Eligibility is chain-, asset-, credential-, fee-, and route-specific.

Once valid quotes return, the Python execution engine uses a **hierarchical decision rule**:

1. Exclude Wormhole's placeholder 1:1 quote from competition unless it is the only quote.
2. If every candidate has trusted gas, at least two usable output-USD observations support a median output price, and the price/gas sanity checks pass, rank on **quoted output less gas converted into output-token units**.
3. If any required trust condition fails, fall back to **gross quoted output** rather than pretend an unreliable gas estimate is precise.
4. For cross-chain routes only, a faster route may replace the value winner if both time estimates are provider-reported, its score is within **10bp**, and its estimated time is **less than half** the winner's.

Ten basis points is **0.10%**. As a scale reference—not a claim about any observed Suwappu order—that is $100 on $100,000 of route value, $1,000 on $1 million, and $10,000 on $10 million. A fixed 10bp speed concession therefore becomes economically material as notional rises; without a calibrated value-of-time function, the present tiebreak is a policy heuristic rather than an estimated optimum.

![Decision waterfall showing the returned quote set, evidence-quality gate, net-of-gas ranking or gross-output fallback, trusted-time cross-chain tiebreaker, and the remaining ex-post transaction-cost-analysis gap.](/research/routing-decision-waterfall.svg "Selection objective depends on evidence quality: trusted inputs permit net-of-gas ranking; otherwise the engine falls back to gross quoted output. Realized execution still requires ex-post measurement.")

That is materially different from both previous versions of this article. Gas is now conditionally netted, and time can now affect the cross-chain winner. The control is deliberately conservative about when those inputs are trusted.

## The router count is a capability perimeter, not competition depth

The generated roster is useful for inventory control, not for measuring competition on an individual order. Same-chain EVM, cross-chain stablecoin, Solana, Tron, Starknet, Tempo, GOAT, and Citrea paths enter different branches. Credentials and feature flags remove additional providers; CoW and Socket are excluded from fee-charging races because their current adapters cannot carry Suwappu's platform-fee parameter.

The relevant statistic for execution quality is therefore **eligible quotes returned per order**, not the number ${stats.routerCount}. The engine uses a 3-second fast window, extends to 8 seconds when no valid quote arrives, and grants up to 0.75 seconds of grace when exactly one quote has arrived. Once at least two valid quotes are in hand, remaining tasks are cancelled. That latency policy is part of the routing outcome even though it is not expressed as a price term: a slower venue can be absent from the comparison set.

For a bank, that also turns provider inventory into a third-party criticality question rather than a marketing count. The [US banking agencies' interagency guidance on third-party relationships](https://www.occ.treas.gov/news-issuances/bulletins/2023/bulletin-2023-17.html) is lifecycle- and risk-based: relationships should be managed in proportion to their risk and criticality. This note does not assert that guidance applies to Suwappu. It is the useful diligence lens: a provider that can determine whether or how funds move should be governed by its order-level role, substitutability, failure mode, and monitoring evidence—not by whether its logo is present in the integration roster.

## Ranking hierarchy and fallback conditions

| Decision input | Used in selection? | Control treatment |
|---|---|---|
| Quoted destination amount | **Yes** | Gross-output fallback and basis for net score |
| Provider / pool fees embedded in output | **Indirectly** | Reflected to the extent the adapter's quoted output is fee-inclusive |
| Gas cost | **Conditionally** | Netted only when every raced quote's gas is marked trusted and price sanity gates pass |
| Output-token USD price | **Conditionally** | Requires at least two provider observations; outliers beyond 0.5x–2x the raw median are discarded |
| Independent input price | **Control input** | Provider-vs-oracle disagreement above 25% forces gross-output fallback |
| Cross-chain duration | **Tiebreak only** | Both estimates must be provider-reported; candidate must be within 10bp and <50% of winner time |
| Realized fill / slippage | **No, not knowable at quote time** | Must be measured ex post |
| Failure rate / finality / bridge risk | **Not in objective** | Requires separate execution-quality and risk controls |

The fallback is a feature and a limitation. It prevents a heuristic gas number from steering funds as if it were audited cost data. It also means two economically identical races can use different objectives depending on data quality. Institutional monitoring should therefore record **which ranking branch fired**, not just which provider won.

## The next institutional step is risk-adjusted routing, not a larger router count

A bank-grade execution objective would normally distinguish **economic score** from **risk eligibility**. One useful design target is to think about a route's decision value as quoted economics less network cost, expected failure cost, the opportunity cost of value in flight, and any explicit risk charge. Some risks may belong outside the score entirely as hard eligibility constraints.

That is a design frame, **not the algorithm Suwappu runs today**. Current code conditionally prices trusted gas and uses a narrow time tiebreak; it does not estimate expected loss from route failure, attach a shadow price to settlement time, or risk-weight bridges and venues. Pretending those terms were quantified would create more false precision, not better execution.

The practical roadmap is therefore measurable: version the approved venue/bridge set; join quote decisions to realized receipts; estimate failure and time distributions by path; decide which risks are hard exclusions versus priced trade-offs; then validate the policy out of sample. Only after that can a routing benchmark say something about realized execution quality rather than quote-stage selection.

## MEV protection is an eligibility property, not a universal routing claim

[CoW Protocol documents](https://docs.cow.fi/cow-protocol/concepts/benefits/mev-protection) its intent/batch-auction design and solver competition as MEV protection. Suwappu can race CoW on eligible same-chain EVM swaps, but the current adapter cannot carry Suwappu's platform fee. When a platform fee is charged, CoW is removed from the selectable set and fetched only as a comparison-only counterfactual when it returns in time. A fee-charged order should therefore **not** inherit a blanket "MEV-protected by CoW" description.

The same discipline applies to every venue-specific protection: capability is not coverage. The order-level record needs to identify which route actually won and which protections were actually present.

## Quote competition is not the same as best execution

The engine emits structured \`route_comparison\` telemetry for multi-quote Python races, including winner, quoted output, gas, fees, estimated time, basis-point delta, and any speed tiebreak. The TypeScript agent/web path separately samples and persists LI.FI route candidates; on same-chain EVM it also fetches KyberSwap for comparison, while execution remains LI.FI. Solana uses Jupiter. That means the agent surface does **not** inherit the Python engine's multi-provider winner selection.

These datasets are useful for transaction-cost analysis, but they do not yet justify a "best execution" claim. Quote-stage counterfactuals answer **selection** questions. [The BIS Markets Committee's study of FX execution algorithms](https://www.bis.org/publ/mktc13.pdf) is useful implementation guidance here: its TCA discussion emphasizes accurate timestamps through the trade lifecycle, a relevant benchmark, price slippage and market impact, rejected trades, and measurements before, during, and after execution. We borrow that measurement discipline, not the FX regulatory perimeter.

A defensible cross-chain TCA record would preserve four layers rather than collapse them into one "best route" field:

| Layer | Minimum record | What it can answer |
|---|---|---|
| Decision snapshot | Request time, eligible providers, every returned quote, objective branch, gas/price trust flags, policy version | What information and rule selected the route? |
| Submission | Signed/submitted time, route and bridge, quoted min-out, expected gas, expected duration | What did the user actually authorize? |
| Outcome | Final status, realized destination amount, realized gas, finality time, retries/re-quotes, exceptions | What did execution actually cost and deliver? |
| Benchmark | Timestamped reference price and a declared comparison rule | How far did realized economics deviate from a reproducible benchmark? |

The benchmark has to be declared before looking at results. The best returned quote is a valid **ex-ante selection benchmark** but not an observed counterfactual fill: the routes that lost were never executed, so their realized price, gas, failure state, and finality are unknowable. That distinction prevents a common TCA error—calling quoted alternatives realized savings.

With those records, the first publishable study should report the distribution, not a single average: eligible-quote depth; chosen-versus-best-quoted basis points; realized-versus-authorized output; realized gas; failure/retry rate; and time to finality by route class. Outliers and fallback-branch frequency belong beside the headline median because the current engine deliberately changes objective when evidence quality changes.

The [December 2024 FX Global Code](https://www.globalfxc.org/fx-global-code/) and the BIS study both make the same higher-level point: execution quality lives inside disclosure, controls, monitoring, and post-trade evidence. This article applies that operating principle without asserting that wholesale-FX rules govern crypto routing.

## Evidence ledger

The external sources are primary or standards-body materials: the current FX Global Code; the BIS Markets Committee execution-algorithm study; the US banking agencies' [third-party risk guidance](https://www.occ.treas.gov/news-issuances/bulletins/2023/bulletin-2023-17.html); and venue documentation where a venue-specific protection is described. The executable findings come from current Suwappu main, including the quote race, evidence gates, comparison-only routes, timeout/grace policy, cross-chain speed tiebreak, and route-comparison telemetry.

The boundary is equally important: this review did not replay production orders, observe a counterfactual fill, establish a consolidated reference price, or measure realized failure/finality distributions. Until those records are joined, the strongest supported claim is **source-verified selection policy**—not realized best execution.

## Control conclusion

The current ranking logic is stronger than the version this article previously described: it conditionally internalizes trusted gas and can trade up to 10bp of value for a greater-than-2x improvement in trusted cross-chain time. Its principal limitation is no longer "gas is ignored." It is **evidence heterogeneity** — the decision falls back when cost or price inputs cannot be trusted, and the system has not yet published a realized-execution benchmark proving the economic effect of those choices.

For a banking audience, that is the appropriate claim boundary: **source-verified execution policy, not certified best execution; evidence-conditioned decision logic, not a universal objective; quote-level counterfactuals, not yet realized TCA; venue-specific protections, not universal coverage.**
`;

const LATENCY_BODY = `# What is a minute of cross-chain execution worth? Pricing latency without confusing ETA for finality

*Quantitative policy-calibration paper. Dated 8 August 2026. The repository routing rule is source-verified at a pinned commit, the financing scenario is reproducible and independently checked with Wolfram, and production runtime behavior plus the realized value of speed remain unmeasured.*

At the repository snapshot used for this paper, Suwappu's cross-chain router implementation can spend **up to 10 basis points of winner score** to take a sufficiently faster route. That is an intelligible control: the value winner can lose only when both timing inputs carry the implementation's trusted-time flag, the alternative's ETA is less than half the winner's, and the score concession remains inside a hard ceiling. Source state establishes the decision rule; it does not establish how often that branch fires in production.

But what is 10bp actually paying for?

One tempting answer is the time value of money. The arithmetic rejects that explanation at minute horizons. Using the latest SOFR observation available when this paper was written — **3.65% for 6 August 2026** — and the New York Fed's ACT/360 money-market convention, **10bp equals 9.863 days of simple financing carry**.

Five minutes of that carry is only **0.003520bp**. The pinned 10bp ceiling is **2,840.55×** larger.

That is not evidence that speed is worthless. It is evidence that, if an execution policy pays basis points for minutes, **cash carry is not the economic story doing the work**. Market exposure, failure and retry cost, liquidity exceptions, operational deadlines, or explicit service-level preference must supply the rest — and they should be measured rather than hidden inside a universal constant.

## The result in one table

| Minutes saved | 3.65% simple carry | 10bp / carry | Annual simple rate implied by full 10bp | Carry on $1m score value |
|---:|---:|---:|---:|---:|
| 1 | 0.000704bp | 14,202.74× | 51,840% | $0.07 |
| 5 | 0.003520bp | 2,840.55× | 10,368% | $0.35 |
| 10 | 0.007041bp | 1,420.27× | 5,184% | $0.70 |
| 30 | 0.021123bp | 473.42× | 1,728% | $2.11 |
| 60 | 0.042245bp | 236.71× | 864% | $4.22 |

![Log-scale calibration chart showing that the 10bp policy ceiling is 14,203 times one minute of simple SOFR carry, 2,841 times five minutes, 1,420 times ten minutes, 473 times thirty minutes, and 237 times sixty minutes.](/research/latency-carry.svg "At 3.65% SOFR on ACT/360, 10bp equals 9.86 days of simple carry. The chart is generated from the released CSV by the released Python script.")

At a hypothetical **$1m USD-equivalent winner-score value**, five minutes of simple SOFR carry is about **$0.35**; the full 10bp concession is **$1,000**. The conclusion is not that a five-minute improvement can never be worth $1,000. It is that roughly $999.65 of that willingness to pay would need an explanation other than the modeled financing carry.

The result is not sensitive to fine precision in today's rate. Even at a 10% annual simple funding rate, accumulating 10bp takes 3.6 days. At an extreme 100% annual rate, it still takes 8.64 hours. Minute-scale carry simply lives at a different order of magnitude.

## What the router actually does

The implementation claim is narrower than "Suwappu pays 10bp for speed." In the immutable repository snapshot, the [tiebreak helper](https://github.com/0xSoftBoi/suwappubot/blob/52d901923a725e7440693ba050733def13d71895/bot/services/swap_engine.py#L492-L589) defines the gate and the [active quote path invokes it after value ranking](https://github.com/0xSoftBoi/suwappubot/blob/52d901923a725e7440693ba050733def13d71895/bot/services/swap_engine.py#L1658-L1666). Those links prove repository behavior at that commit, not production-runtime activation or frequency.

For winner score **S_w**, faster-candidate score **S_f**, and their trusted provider ETAs **T_w** and **T_f**, the economic part of the gate is:

**T_f < T_w / 2** and **0 <= (S_w - S_f) / S_w <= 0.001**.

Three boundaries matter.

**10bp is relative to winner score, not automatically input notional.** The underlying score can be net of trusted gas when the pricing evidence supports that conversion, or gross output when it does not. Dollar examples in this paper therefore introduce **V**: the USD-equivalent economic value of the winner score under a credible contemporaneous mark. A $1m input is not asserted to create a $1,000 speed budget.

**"Trusted time" describes provenance, not forecast accuracy.** The pinned source classifies several provider-supplied timing fields as trusted for the tiebreak and excludes several hard-coded adapter durations. That is a useful implementation boundary; it is not an empirical test that those ETAs predict the defined completion endpoint.

**The threshold is a heuristic, not a fitted optimum.** Exactly half the winner ETA does not qualify; just under half can. 10.01bp does not qualify; 10bp can. Deterministic cutoffs are easy to audit, but their existence is not evidence of optimality.

## The minimal financing model

Let **V** be the USD-equivalent winner-score value, **Δt** the minutes saved, **r** the annual simple funding rate and **b = 0.001** the policy ceiling. With 360 days, or 518,400 minutes, in the money-market year:

- policy concession = **b × V**;
- financing carry = **V × r × Δt / 518,400**; and
- cap / carry = **b × 518,400 / (r × Δt)**.

The value **V** cancels from the ratio. At **r = 0.0365**, the time needed for financing carry alone to reach 10bp is **0.001 × 360 / 0.0365 = 9.8630137 days**.

The [New York Fed](https://www.newyorkfed.org/markets/reference-rates/sofr) defines SOFR as a broad measure of overnight Treasury-secured cash-borrowing cost and publishes it each business day. Its [reference-rate methodology](https://www.newyorkfed.org/markets/reference-rates/additional-information-about-reference-rates) applies actual calendar days over a 360-day year to SOFR averages and the index, which use daily compounding. The 3.65% 6 August observation is available in [FRED](https://fred.stlouisfed.org/series/SOFR), whose series source is the Federal Reserve Bank of New York.

**The minute interpolation is this study's modeling convention.** We linearly prorate one annualized SOFR observation to minutes on a simple ACT/360 basis. That is not the New York Fed's published SOFR Index or an official minute-accrual methodology.

SOFR is used here as a reproducible benchmark. It is **not** Suwappu's disclosed funding cost, a user's opportunity cost, a bridge risk premium, or a universal institutional hurdle rate.

## Speed is not finality

An ETA field should not quietly become a settlement-risk field.

The [CPMI glossary](https://www.bis.org/cpmi/glossary.pdf) defines final settlement around irrevocable and unconditional transfer or discharge at a legally defined moment. [PFMI Principle 8](https://www.bis.org/pfmi/help/principleid.htm) separately emphasizes clear and certain final settlement, with intraday or real-time settlement where needed or preferable. A bridge provider's expected duration can be operationally useful without proving either concept.

The distinction also matters in conventional markets. The BIS's June 2026 analysis of the 2025 Triennial Survey reports that **90% of average daily FX settlement used methods that eliminate or mitigate settlement risk while 10%, about $1.4tn, remained exposed through gross bilateral settlement**. It also distinguishes principal settlement risk from replacement-cost and liquidity risk even under payment-versus-payment ([BIS Quarterly Review](https://www.bis.org/publ/qtrpdf/r_qt2606c.htm)). That is wholesale-FX evidence, not a claim that its rules apply to crypto bridges. The transferable lesson is that **settlement method and elapsed time are separate risk dimensions**.

The [FSB's G20 cross-border-payment targets](https://www.fsb.org/work-of-the-fsb/financial-innovation-and-structural-change/cross-border-payments/g20-targets-for-enhancing-cross-border-payments-2/) make the endpoint explicit in another way: wholesale speed is measured to crediting, with reconciliation tracked separately. Again, this is measurement discipline, not a regulatory mapping to Suwappu.

For this reason the field examined here should be called what the source proves: **provider-reported route-duration evidence**. Legal or policy finality needs its own definition.

## What can justify paying more than carry?

A complete speed value can contain several terms:

| Component | What must be measured |
|---|---|
| Cash carry | Funding benchmark × economic value × time saved |
| Market exposure | Difference in conditional implementation shortfall between route choices |
| Failure / retry | Failure probability, retry time, realized repair and re-quote cost |
| Liquidity / operations | Deadline misses, stuck-balance duration, exception workload, liquidity reuse |
| Service-level value | Explicit user or treasury willingness to pay for a documented deadline |

Only the first term is estimated here. The others can be larger; the paper has no production outcome sample with which to say how large.

That is why the right implementation is not "replace 10bp with SOFR carry." It is to turn the heuristic into a **versioned willingness-to-pay curve** whose non-carry terms have evidence behind them.

## A bank-grade calibration path

**1. Keep route risk as an eligibility control.** Supported asset and chain, approved bridge/provider class, transaction limits, security requirements, compliance policy and the acceptable completion/finality definition should decide whether a route may compete. A fast ETA should not buy through a hard risk limit.

**2. Preserve the exact economic decision.** Give every quote race a durable decision ID and policy version. Store every returned quote, raw and net score, gas/price trust flags, timing provenance, the initial winner and the candidate's score concession. Convert that concession to USD only when the output price is credible.

**3. Join the outcome without collapsing finality layers.** Persist decision, submission and usable-funds timestamps; separately defined technical-finality telemetry with its rule/version; realized output and fees; failure/retry state; and a predeclared market benchmark. If a legal-finality conclusion is required, store its governed basis and policy version separately — a network timestamp alone cannot establish it. The [BIS Markets Committee's execution-algorithm study](https://www.bis.org/publ/mktc13.pdf) is useful methodology by analogy: its TCA discussion centers accurate lifecycle timestamps and outcome measures such as slippage, market impact and rejected trades.

**4. Validate the ETA itself.** Report median and tail ETA error, percentile coverage, failure and retry distributions, and time-to-usable-funds by route class and relevant size band. "Provider-reported" should be the beginning of the trust test, not the end.

**5. Shadow first; identify counterfactuals before steering.** A candidate calibrated policy can run on the same quote races without changing winners, which tests decision disagreement, data coverage and implementation. But only the executed route has a realized outcome; shadow choices cannot reveal how a losing route would have filled. Any causal "loss avoided" premium that can change a winner therefore needs bounded controlled exploration among already-eligible routes where policy and risk permit, or a predeclared causal/off-policy estimator with adequate overlap/support diagnostics and sensitivity analysis. If support is inadequate, leave that premium unestimated. Steering requires both operational evidence and identification evidence.

A conservative control template is:

**allowed speed premium = min(10bp, carry + measured approved risk premium + explicit SLA value)**.

That is a governance equation, not an estimated result from this paper. An unmeasured risk term should not be filled with a guessed number merely to defend the pinned ceiling.

## What would change the conclusion

The financing result can be rerun by changing one pinned rate input. The more important conclusion is designed to be challenged by production evidence.

If a predeclared identification design — controlled exploration where appropriate, or a defensible causal/off-policy estimator with adequate support — shows that faster trusted-time routes consistently avoid market, failure, liquidity or operational losses worth close to the paid score concession, then the 10bp ceiling has an empirical defense. Joined chosen-route telemetry alone is insufficient. If identified avoided cost is materially lower, the threshold should fall; if support is inadequate, the premium remains unestimated. If provider ETAs do not predict the defined usability endpoint with acceptable error, timing should lose steering authority regardless of provenance.

The question becomes reviewable: **what identified cost or explicit preference pays for each basis point of speed premium?**

## Reproducibility and evidence boundary

The [working paper](/research/replication/papers/settlement-latency-value.md), [standard-library calculation](/research/replication/code/settlement_latency_value.py) and [scenario CSV](/research/replication/data/settlement_latency_value.csv) are public. The script regenerates both the CSV and the figure shown above without credentials or network access. The historical SOFR input is pinned so a future run cannot silently rewrite the result.

The key arithmetic was independently evaluated in Wolfram Language: 10bp / 3.65% × 360 = **9.8630137 days**; the cap-to-carry multiples for 1, 5, 10, 30 and 60 minutes are **14,202.74×, 2,840.55×, 1,420.27×, 473.42× and 236.71×**.

The boundary is equally explicit. This paper uses **no production replay**. It does not measure how often the tiebreak fires, the values of affected orders, actual ETA error, realized savings, route failure, or legal finality. The scenario minutes are a calibration grid, not an empirical latency distribution.

---

*Disclosures: Suwappu builds the cross-chain execution infrastructure whose routing policy this paper critiques. That commercial and authorship interest is why the adverse calibration result, code snapshot, formulas, data and limitations are published rather than reduced to a performance claim. No named route provider reviewed the paper before publication. Wolfram was used as an independent arithmetic check, not as peer review or production evidence. This is research, not investment advice, a legal-finality opinion, a regulatory best-execution determination, or a claim that conventional FX rules apply to crypto routing.*
`;


const USDT0_BODY = `# USDT0 backing reconciliation: separating protocol coverage from issuer risk

*Institutional research note. This study tests token-unit backing inside USDT0's cross-chain accounting perimeter. It does not test Tether's reserve portfolio, USDT redemption capacity, or the legal status of the backing asset. The [working paper](/research/replication/papers/usdt0-collateral-reconciliation.md) is canonical; a [nine-page report edition](/research/reports/accounting-for-an-omnichain-dollar.pdf) is available for circulation.*

## Executive conclusion

- **Measured result.** At 01:53 UTC on 1 August 2026, the verified Ethereum lockbox held **3,453,608,822.61 USDT** against **3,452,579,539.64 USDT0** across the complete documented direct-supply perimeter: **1.000298x** token-unit coverage and an arithmetic difference of **1,029,282.97 units, about three basis points**.
- **Interpretation.** The documented protocol perimeter reconciles to par within measurement tolerance. Three basis points is not treated as an economic reserve cushion.
- **Assurance boundary.** The study tests **USDT0 → USDT** backing. It does not test Tether's underlying reserve assets, a holder's legal claim, USDT redemption capacity, stressed convertibility, market liquidity, or prudential treatment.
- **Bank-control conclusion.** Public state is useful as a repeatable first-line reconciliation. It is not sufficient evidence, on its own, for a treasury, credit, liquidity, settlement-finality, or counterparty-risk decision.

| Head snapshot — 1 Aug 2026, 01:53 UTC | Observed public state |
|---|---:|
| USDT in verified Ethereum backing account | **3,453.609m USDT** |
| Documented direct USDT0 supply | **3,452.580m USDT0** |
| Observed token-unit coverage | **1.000298x** |
| Arithmetic difference | **1.029m units / ~3bp** |
| Direct supply legs measured | **20** |

HyperCore is not an additional row: its 12.27m Core-side float was verified as contained within HyperEVM \`totalSupply()\`, so adding it would double-count. MegaETH is included in the head snapshot. Tron and TON sit in the separate Legacy Mesh perimeter and are addressed below.

## First define the instrument and the accounting identity

There are two backing relationships in this structure, and they should not be collapsed into one. [USDT0 describes USDT0 as backed 1:1 by USDT on Ethereum](https://usdt0.to/). Separately, [Tether's terms](https://tether.to/en/legal/?tab=risk-disclosure-statement) describe USDT as backed by Tether's reserves and place issuance and redemption with Tether. Our measurement addresses the first relationship only.

The protocol-level ratio in this study is:

**Observed coverage = USDT token units in canonical backing account(s) / documented direct USDT0 token supply.**

This is a **token-unit** identity, not a mark-to-market collateral test. One USDT unit is compared with one USDT0 unit because that is the protocol's backing convention. We do not mark USDT to dollars, apply a liquidity haircut, value Tether's reserve assets, or estimate a recovery rate. A bank applying credit or liquidity policy to USDT would need to do those things separately.

Two terms also need discipline. In this note, **“backing”** means USDT held in the protocol account that supports USDT0 supply; it does not mean Tether's underlying reserve assets. **“Liability”**, where used in the working paper, means token supply that the protocol accounting identity requires to be backed; it is not a legal opinion on balance-sheet recognition or creditor status.

Before the 27 August 2025 Polygon migration, the measured backing perimeter included the Ethereum lockbox plus the canonical Polygon PoS predicate. After the migration, Polygon moved into the direct USDT0 perimeter and the measured backing sits in the Ethereum lockbox. That change in perimeter is economically important: a ratio is only as reliable as the account map underneath it.

## Four assurance questions, only one of which this study answers directly

For bank diligence, the structure is best read as an assurance stack rather than a single “reserve” claim.

| Layer | Bank question | Evidence in this study | Current reading |
|---|---|---|---|
| **USDT issuer / reserve layer** | What assets back USDT, what legal claim exists, and on what terms can USDT be redeemed? | No independent measurement of Tether's assets or liabilities | **Out of scope.** Use Tether reserve reporting, legal terms, counterparty review, liquidity analysis, and independent assurance |
| **USDT0 protocol backing layer** | Does observed USDT in canonical backing accounts cover documented direct USDT0 supply? | Direct balance and \`totalSupply()\` reads | **Measured. 1.000298x at head; classified as par within tolerance** |
| **Cross-chain operational layer** | Are messages, permissions, contracts, and settlement states behaving as intended? | Point-in-time stocks plus migration and flow cross-checks | **Partially observed.** A stock reconciliation cannot prove message finality, security configuration, or absence of in-flight instructions |
| **Reference-data layer** | Is the deployment universe complete and correctly classified? | Versioned issuer documentation plus independent account verification | **Controlled input, not a theorem.** Two prior errors show why it requires formal governance |

This distinction changes how the result should be used. A perfect 1.0000x USDT0-to-USDT reconciliation would still inherit the economic, legal, liquidity, and issuer risk of USDT. Conversely, weakness in USDT0's token-unit reconciliation would be a separate protocol-level problem even if USDT's own reserve position were strong.

### Supervisory lens: reconciliation is not prudential assurance

The boundary is consistent with the questions supervisors ask, but this paper is **not** a supervisory assessment. [CPMI-IOSCO's guidance on applying the PFMI to stablecoin arrangements](https://www.bis.org/cpmi/publ/d198.pdf) treats settlement finality, legal claims, convertibility at par in normal and stressed conditions, and the credit and liquidity risk of the settlement asset as distinct questions. A token-balance ratio does not answer them. In particular, technical settlement on a ledger is not the same thing as legal finality.

The control also should not be called a regulatory “model” by reflex. The Federal Reserve, OCC and FDIC's [2026 revised model-risk guidance, SR 26-2](https://www.federalreserve.gov/supervisionreg/srletters/SR2602.pdf), expressly excludes simple arithmetic and deterministic rule-based processes from its model definition. The ratio here is deterministic arithmetic. Its main governance risks are **reference-data quality, population completeness, change control and use of the output**. A bank may bring statistical overlays, valuation haircuts, forecasts or other models around that control; those should be classified under the bank's own model-risk framework.

We also make no determination under the Basel Committee's [SCO60 cryptoasset framework](https://www.bis.org/basel_framework/chapter/SCO/60.htm?inforce=20260101&published=20240717). Prudential classification, the redemption-risk test and capital treatment are separate from this measurement.

## The ratio is straightforward; the perimeter is the risk

We have published this measurement three times. The first two versions were materially wrong in opposite directions. Neither failure was an RPC failure or a difficult statistical problem. Both came from getting the accounting perimeter wrong.

| Version | Apparent result | Perimeter error | What a bank should take from it |
|---|---|---|---|
| V1 | 1.042x endpoint; apparent surplus | 134.8m USDT0 of supply omitted; completing the universe removed 96% of the reported difference | Prove population completeness before interpreting the ratio |
| V2 | 0.513–0.588x across 16 pre-migration observations; apparent shortfall | Wrong Polygon backing address | Govern account-to-leg mappings as reference data |
| Current | 1.000298x at complete head; ~3bp difference | Complete documented head perimeter with canonical Polygon mapping | Report token-unit reconciliation separately from issuer-level assurance |

The symmetry matters. V1 understated supply and manufactured apparent surplus. V2 omitted the effective backing account and manufactured apparent shortfall. The contracts answered exactly what they were asked. The control was configured against the wrong population.

For a bank, the address map therefore belongs in controlled reference data. Every row needs an owner, source, effective date, contract identity, backing relationship, containment rule, and change history. The ratio should be downstream of that control, not a substitute for it.

## Polygon shows what a reference-data break looks like

Version 2 reported 16 pre-migration observations at 0.513–0.588x because the address recorded as Polygon's ERC20 predicate held 0.02 USDT. The balance read was correct; the mapping was not. Polygon's canonical PoS predicate is \`0x40ec5B33f54e0E8A33A975908C5BA1c14e5BbbDf\`. Archive reads at the same aligned blocks show **1.22–1.39bn USDT** in that account, covering the Polygon supply leg at 1.006–1.015 in all 16 observations.

![Two series: version 2's published token-unit backing ratio, dashed, falling to 0.51-0.59 before late August 2025, and the corrected measured series including the canonical Polygon predicate, solid, holding above par across the panel.](/research/usdt0-corrected-series.svg "The V2 shortfall was an address-map artifact. Including the canonical Polygon predicate restores the measured pre-migration backing account; the historical panel remains subject to its stated deployment-coverage limits.")

With the canonical account restored, corrected observed pre-migration coverage is **1.017–1.028x, median 1.021x**. Flow analysis independently points to the same attribution: lockbox changes versus non-Polygon supply and predicate changes versus Polygon supply each correlate at 0.99; the correctly specified aggregate flow regression has β = 1.002 (SE 0.015). Full regression output is in the working paper.

The 27 August 2025 migration supplies a cleaner event-level cross-check. Across a six-hour bracket:

- the canonical Polygon predicate fell **1,358.8m USDT**;
- Polygon supply at bracket open was **1,358.759m units**, within about **82k / 0.006%** of the predicate outflow;
- the Ethereum lockbox rose **1,258.6m USDT**;
- Arbitrum supply fell **98.1m units**; and
- approximately **2.1m units** remained as residual two-sided flow.

[USDT0's migration notice](https://blog.usdt0.to/polygon-usdt-now-upgraded-to-usdt0-1-3b-in-usdt-liquidity-available-natively-omnichain) says the Polygon backing supply moved to the Ethereum USDT0 lockbox and that Polygon's existing token became a direct USDT0 deployment. Documentary evidence and chain state therefore identify the same accounting-boundary event. That is the standard a production control should require for a perimeter change.

## The historical difference was large; it was not structural

Post-migration, the nominal token-unit difference between observed backing and measured supply ranged from **5.1m to 760.3m units**, or roughly **15bp to 18.7% of measured supply**. Eleven 48-hour moves exceeded 100m units and did not correspond one-for-one with supply changes. The series does not support treating the historical excess as a stable economic buffer.

![Two panels: the measured backing-minus-supply difference on a nominal 1:1 token-unit basis, peaking near 760m units in December 2025 and declining through 2026, and the difference as a share of measured supply.](/research/usdt0-buffer.svg "Historical measured excess coverage varied materially and compressed toward par by the end of the panel. The chart uses the protocol's nominal 1:1 token-unit convention; it is not a mark-to-market valuation of USDT.")

The final eight days are more decision-relevant than the peak. From 17 to 25 July, USDT backing fell **192.9m units** while measured USDT0 supply fell **75.7m units** — about **117m more units of backing left than supply declined**. The measured difference compressed to 5.1m units.

That terminal panel point needs one more qualification. The final historical row carried 17 supply legs; three additional documented legs held a combined 4.9m units at the complete head read six days later. If their 25 July balances were similar, the complete-universe difference would have been on the order of 0.2m units, with sign indeterminable. That is an inference, not a measured historical point. At this margin, population completeness matters more than another decimal place of RPC precision.

None of the 183 corrected historical observations is measured below par. Within the 165 post-migration observations, serial persistence reduces the effective sample to roughly 39 independent looks, and the historical panel is unbalanced as deployments were added. The complete head snapshot is a separate result. At ~3bp, the appropriate classification is **par within measurement tolerance**, not “overcollateralized.”

## What a bank should monitor

The useful output is not a dashboard tile showing “100.03%.” It is a control stack that prevents a protocol accounting signal from being mistaken for a credit conclusion.

| Control | Minimum evidence | Decision it supports |
|---|---|---|---|
| **Protocol backing reconciliation** | Canonical USDT backing balance + complete direct USDT0 supply, time-aligned where possible | Detect observable divergence from the 1:1 token-unit identity |
| **Perimeter governance** | Versioned deployment registry, source, effective date, containment rule, migrations, contract identity and decimals | Prevent V1/V2-style population and mapping failures |
| **Cross-chain operations** | Message state, pending mint/burn or lock/unlock instructions, contract and security configuration, exception queues | Distinguish a timing item from a genuine stock mismatch |
| **Issuer / asset-risk overlay** | Tether reserve and assurance reporting, legal terms, redemption eligibility, normal/stressed liquidity and concentration analysis, internal haircuts | Convert protocol backing into a bank credit/liquidity view |

The [USDT0 developer guide](https://docs.usdt0.to/technical-documentation/developer/) describes the core mechanism as USDT locked/unlocked on Ethereum and USDT0 minted/burned on remote chains through LayerZero messaging. [LayerZero's OFT documentation](https://docs.layerzero.network/v2/concepts/applications/oft-standard) describes the same debit/credit conservation model. That architecture explains why a balance/supply reconciliation is useful — and why it is incomplete while messages may be between debit and credit states.

A production monitor should retain the prior perimeter so any registry change can be replayed, and it should align observation times across chains as tightly as the infrastructure permits. The current head reads span roughly 60 seconds. Historical read-skew tests were usually 16k–165k units and remained below 1m even in a deliberately stressed interval, but that does not eliminate in-flight message risk.

At the current ~3bp difference, any unseen net item above approximately 1.03m token units can change the sign of the arithmetic result. That is the right scale for exception policy. The 760m historical maximum is not.

## What would change the current assessment

Two different assessments can change, for different reasons.

**The protocol-backing assessment would change** with a documented supply-leg omission, backing-account reclassification, net messages in flight large enough to explain the difference, a transfer-fee setting that changes the conservation identity, or new authoritative deployment data. Given two prior corrections, any such event should trigger remeasurement from the raw state.

**The bank-risk assessment could change even if the 1.000298x ratio did not.** A change in Tether reserve quality, USDT market liquidity or redemption terms, legal availability of the locked USDT, sanctions/freeze exposure, smart-contract authority, cross-chain messaging security, or the relationship between technical settlement and legal finality would affect the economic risk without necessarily moving either side of this ratio.

Tron and TON are intentionally outside this direct-supply reconciliation. [USDT0 documents them within the Legacy Mesh](https://docs.usdt0.to/overview/the-legacy-mesh), which connects native USDT deployments through liquidity pools and a hub rather than treating their full native supply as direct USDT0 supply against this lockbox. That system creates a different liquidity and counterparty perimeter; this article does not measure it.

## Method and reproducibility

The historical panel contains **183 block-height-aligned observations at 48-hour intervals from 26 July 2025 through 25 July 2026**, plus a six-hour migration rescan, a 16-observation archive backfill of the canonical Polygon predicate, and the complete documented-universe head snapshot at 01:53 UTC on 1 August 2026.

All collection uses public chain state. No explorer API, indexer, or credential is required. The ratio is computed in native token units and assumes the protocol's 1:1 USDT/USDT0 accounting convention; it is not USD mark-to-market. Superseded inputs are retained: the original 12-chain panel, wrong-address Polygon control, corrected predicate backfill, buffer analysis, and complete head snapshot can all be inspected alongside the scripts that generated them.

**[Open the working paper, code, data, and correction history](/research/replication)**. The [working paper](/research/replication/papers/usdt0-collateral-reconciliation.md) governs where this abridged article and the paper differ.

Primary architecture sources used to define the perimeter are USDT0's [developer guide](https://docs.usdt0.to/technical-documentation/developer/), [deployment registry](https://docs.usdt0.to/technical-documentation/deployments), and [Polygon migration notice](https://blog.usdt0.to/polygon-usdt-now-upgraded-to-usdt0-1-3b-in-usdt-liquidity-available-natively-omnichain); LayerZero's [OFT standard](https://docs.layerzero.network/v2/concepts/applications/oft-standard); and Tether's [legal terms](https://tether.to/en/legal/?tab=risk-disclosure-statement) and [reserve transparency page](https://tether.to/transparency/). The bank-risk framing also references [CPMI-IOSCO's PFMI stablecoin guidance](https://www.bis.org/cpmi/publ/d198.pdf), the US banking agencies' [SR 26-2 revised model-risk guidance](https://www.federalreserve.gov/supervisionreg/srletters/SR2602.pdf), and the Basel Committee's [SCO60 cryptoasset framework](https://www.bis.org/basel_framework/chapter/SCO/60.htm?inforce=20260101&published=20240717). Party-authored sources define claims made by the relevant parties; citing them is not independent assurance of those claims.

---

*Disclosures: this is research, not a reserve attestation, audit opinion, legal opinion, credit rating, regulatory classification, prudential-capital opinion, or investment recommendation. Suwappu builds cross-chain execution infrastructure spanning several of the chains measured and holds operational stablecoin balances, including USDT and USDT0, incidental to running it; no directional position informed this analysis. Tether, Everdawn Labs, and other named parties did not review the work before publication. The first correction originated in an external adversarial review we commissioned; the second in our own registry re-verification. The current working-paper revision was also adversarially refereed and incorporates the surviving corrections from that pass. All measurement inputs are public chain state or cited public documents.*`;

const POINTS_BODY = `# Incentive budgets as market design: what survives after the model fails

*Institutional research note. Revised 8 August 2026. The companion empirical study rejects this model's active-set prediction at wallet level. This revision separates the failed descriptive claim from the conditional mechanism results that remain valid inside the stated model.*

The bank-relevant way to read a points program is not as token marketing. It is a **budget-allocation mechanism**: a sponsor defines a reward pool, a rule turns customer or participant behavior into claims on that pool, and the rule determines who receives the subsidy, what behavior is encouraged, and how much of the economic cost returns to the sponsor versus leaves the system.

The first version of this paper made a strong descriptive claim: model a pro-rata points pool as a linear-cost Tullock contest and cost dispersion will leave roughly five to eighteen active operators out of 5,000. We subsequently tested that prediction against the HYPE genesis recipient vector and the both-phase EIGEN Season 1 claim-recipient vector. Against the matched-program model envelope's roughly 14.3% lower edge, the predicted top share is **19.6× the HYPE observation and 6.0× the EIGEN observation**; participation misses by far more.

That failure changes the paper's decision use. The model remains useful as a **conditional benchmark**; it is not an empirical forecast of program-wide wallet allocation.

## Four ways a financial institution would read the same reward rule

| Seat | Decision question | What this research can actually say |
|---|---|---|
| Product / growth | Does the reward rule buy the behavior and retention we want? | **Not answered here.** The model has effort and prize shares, not attributable retention, balances, payments, or lifetime value. |
| Finance / treasury | How much incentive cost comes back as sponsor revenue versus leaves as external friction? | The fee-denomination result gives a **conditional cost-allocation identity**, not realized program ROI or revenue. |
| Fraud / identity | Does the rule reward economic activity or the creation of more identities? | Strict fee proportionality is wallet-count invariant only in a fixed-budget benchmark; per-wallet bonuses mechanically reopen a splitting incentive. |
| Model risk | Is the model fit for forecasting allocation concentration? | **No on current evidence.** The active-set forecast failed outcome analysis; the model is retained only for bounded comparative statics and mechanism diagnostics. |

This distinction is close to the US banking agencies' [revised 2026 model-risk guidance](https://www.federalreserve.gov/frrs/guidance/supervisory-guidance-on-model-risk-management.htm), which separates model development and use from validation and monitoring, including outcomes analysis, and from governance and controls. We use that framework as an institutional analogy, not as a claim that this research model is itself subject to the guidance. A solver can be correct and a use case can still be wrong.

| Finding | Current evidence status | Appropriate use |
|---|---|---|
| 5–18 active operators / top-1 share 17–41% under sampled heterogeneous costs | **Rejected as a wallet-level description** by the companion HYPE/EIGEN test | Model diagnostic only; do not use as an underwriting forecast |
| Symmetric dissipation \`D(n) = (n-1)/n\` is invariant to a scalar common unit cost | **Valid inside the unconstrained symmetric model** | Comparative statics for the stated game, not a claim about hard quantity caps |
| Moving modeled marginal cost from external friction to protocol fees changes who receives modeled spend | **Model identity** | Mechanism-design direction; not a realized revenue forecast |
| Strictly proportional fee points are invariant to splitting a fixed budget across wallets | **Algebraic under fixed budget and no per-wallet nonlinearities** | Diagnose wallet-splitting incentives in the pro-rata core; not proof of person-level sybil resistance |

The mathematics is standard contest theory. Existence and uniqueness for the asymmetric case are Szidarovszky and Okuguchi (1997); the active-set rule is related to Stein (2002); Cornes and Hartley (2005), Franke et al. (2013), Konrad (2009), and Tullock (1980) provide the theoretical lineage. Our contribution is the application, simulation, and—importantly now—the public record of where the application failed its first field test.

## The setup

Let a fixed prize be split in proportion to points earned, and let points cost something real to acquire — gas, capital lockup, slippage, or protocol fees. Then each participant faces the payoff of a lottery contest: their share of the prize is their share of total effort, minus what that effort cost them.

The symmetric benchmark has one clean comparative-static result. With identical linear costs and no quantity constraint, the dissipated fraction is exactly (*n*−1)/*n*. Holding *n* = 100 and scaling the common unit cost from $0.10 to $100 leaves modeled dissipation at 0.990: points minted fall from 9.9 million to 9,900 while modeled dollar spend remains $990k.

The original article incorrectly promoted that result into a claim about **hard caps**. A scalar increase in marginal unit cost and a binding per-user quantity ceiling are not the same mechanism. A hard cap is a corner constraint on effort; the current heterogeneous-cost model does not solve that constrained game. We therefore retract the sentence "caps change points minted but not dissipation" as a general design claim.

The second benchmark is the active-set result under heterogeneous linear costs. It is mathematically correct for the game we solve. The companion empirical paper shows that it is not a good description of the observed wallet-level allocation process in the programs we tested.

## What happens under sampled cost differences

Solving the equilibrium exactly, for 5,000 potential entrants with no fixed cost of entry and lognormally distributed costs, gives the following. These are medians of 500 independent draws, with the 5th-to-95th percentile band, rather than single runs. σ is the log-standard-deviation of cost per point across participants:

| Cost dispersion | Active operators | Pool as modeled participant surplus | Largest operator's share |
|---|---|---|---|
| σ = 0.2 (mild) | 18 of 5,000 | 9.5% | 17.1% |
| σ = 0.4 (moderate) | 10 of 5,000 | 15.8% | 25.9% |
| σ = 1.0 (wide) | 5 of 5,000 | 29.8% | 40.8% |

Note that these are *lower* dissipation figures than the symmetric 99% above — 70% to 90%. Inside the model, greater cost heterogeneity shifts part of the prize from modeled contest spend to participant surplus. The two scenarios are therefore not comparable line by line.

Within this model, two readings matter. The number of participants who are *active at equilibrium* is single-digit to low-double-digit across the sampled cases, and the share of the pool that is not competed away is modeled as participant surplus. Neither statement is now presented as an empirical description of a named program.

![Two model-output bar charts with error bars: median active operators out of 5,000 falls from 18 to 5 across the sampled cost-dispersion scenarios, while modeled participant surplus rises from about 10 percent to 30 percent of the pool.](/research/points-participation.svg "Model output only, not an empirical forecast. Bars are medians of 500 draws under the stated Tullock specification; whiskers span the 5th to 95th percentile.")

For diligence, Table 1 should now be read as **model output, not a counterparty forecast**. The empirical test found tens to hundreds of thousands of positive-allocation wallets where the model predicted a small active set. Beneficial-owner concentration may be higher than wallet concentration, but that is an entity-resolution question the model does not answer.

## Fee denomination: a conditional revenue-capture result

Within the symmetric linear benchmark, denomination changes where modeled spend lands. That is narrower than saying denomination is the only lever available to a real program.

Split the cost of acquiring a point into the part paid to the protocol as a fee, and the part that leaves the system as gas, bridge cost, or slippage paid to third parties. In this benchmark, total modeled spend is held constant while its destination changes.

![Stacked model-scenario chart comparing four assumed cost decompositions, with modeled protocol revenue rising as the protocol share of marginal cost increases while total modeled dissipation is held fixed.](/research/points-denomination.svg "Conditional model arithmetic: the scenario holds total dissipation fixed and changes its assumed destination. These are not measured or forecast revenues.")

Take the symmetric *n* = 100 example on a million-dollar pool: all four simulated designs hold modeled spend at $990k while changing the assumed share of marginal cost captured by the protocol from 5% to 97%. The resulting protocol-revenue arithmetic runs from $49.5k to $960.3k. Those are scenario outputs driven by the assumed cost split—not measurements of a live program or forecasts of realized fee revenue.

A limit worth stating: as the protocol's share of marginal cost approaches 1, modeled revenue approaches the dissipated amount, not the whole pool. A live program still faces external execution costs and endogenous participation, so the identity does not establish full economic cost recovery.

Stated honestly, the result is a conditional allocation identity: for a fixed modeled amount of contest spend, a larger protocol share of marginal cost routes more of that spend to the protocol. The empirical study invalidates the jump from that identity to a claim that a fee-denominated program must concentrate on the model's active-set terms.

## Wallet splitting: what the algebra does and does not establish

If points are strictly proportional to fees paid, a participant splitting a **fixed aggregate budget** across many wallets earns the same total points in the model. The pro-rata core is invariant to wallet count under that narrow condition. This is not a general claim of sybil resistance: identity-level eligibility, fixed costs, referral graphs, per-wallet limits, bonuses, detection rules, and behavior outside the fixed-budget comparison can all change the incentive.

Now add a per-wallet nonlinearity: a 25% bonus on the first 5,000 points of *each wallet*. That single addition makes splitting profitable in the fixed-budget comparison because a participant can re-trigger the capped bonus once per wallet. A $100k budget split across 1,000 wallets puts $100 in each — well under the threshold — so every wallet earns the full bonus, where a single wallet earns it only on the first 5,000 of 100,000 points.

How much that pays depends on the competing effort the participant faces, so it is a range rather than a single point estimate:

| Competing effort (points) | Gain from 1,000 wallets vs 1 | Under strict fee-proportionality |
|---|---|---|
| 100,000 | 1.104× | 0.0 |
| 1,000,000 | 1.209× | 0.0 |
| 20,000,000 | 1.233× | 0.0 |

The gain rises as the participant's own share of the pool falls, approaching the bonus rate itself. It is a best response against fixed competing effort, not an equilibrium quantity. The supported conclusion is therefore specific: **this per-wallet bonus creates a wallet-splitting incentive that the strictly proportional core does not have in the fixed-budget comparison.** It does not establish the net amount of identity splitting in a live program.

## Empirical status: the sharp prediction failed

This post originally said the model's falsification test—recipient-level concentration at completed programs—had not been run. It now has. The primary HYPE and EIGEN vectors contain 329,947 positive-allocation wallets in aggregate; measured top-1 shares are 0.73% and 2.40% against a program-matched model envelope whose lower edge is about 14.3%. Across the grid test, no sampled parameter value reconciles both observed participation and top-share concentration. [The companion paper reports the collection, correction history, and simulation test.](/research/airdrop-concentration)

What fails is the **descriptive active-set channel at wallet level**. What survives are conditional identities that do not depend on that descriptive fit: the symmetric cost-scaling result, the modeled revenue-capture identity, and the fixed-budget wallet-splitting arithmetic. Even those results inherit their stated assumptions and should not be promoted into claims about hard caps, realized revenue, or beneficial owners.

## Model-risk boundary

The solver has been verified against first-order conditions, inactive-player entry conditions, a brute-force deviation grid, and an independently coded damped best-response process. That establishes that the code solves the stated game. It does not establish external validity; the companion study supplies direct evidence that the active-set description fails for the observed programs.

The main omitted mechanisms are now more than a limitations list; they are candidate explanations for the rejection:

- **Budget constraints and nonlinear costs.** The model gives participants unbounded effort at constant marginal cost. Real users have finite capital and operational limits.
- **Incomplete information and dynamic participation.** Users need not solve a one-shot complete-information Nash game to receive points for activity they would have undertaken anyway.
- **Risk and uncertain prize value.** The token value is unknown while points are earned; the model treats the dollar prize as fixed.
- **Identity resolution.** Wallets are not beneficial owners. Entity clustering can raise economic concentration even when wallet concentration is measured correctly.
- **Hard quantity caps.** A binding cap is a constrained game not solved by Proposition 2's scalar-cost invariance.

The empirical rejection also gives the model a clean governance status: **challenged for descriptive use, retained for conditional mechanism analysis**. Any future claim that the active-set result predicts a live program should require new evidence rather than cite Table 1 by itself.

## Applied design: Suwappu's own incentives

The current source configuration denominates the pro-rata core in fees and also contains per-user engagement and referral caps. Those are two different mechanisms. The fixed-budget wallet-splitting corollary applies to the strictly fee-proportional core; it does **not** certify the nonlinear grants or the entire program as sybil-neutral.

We also do not use repository code as evidence of a realized distribution outcome. No completed Suwappu token allocation is measured in this study. Until outcome data exists, concentration for our own program is **unverified**.

For a program designer or diligence team, the defensible takeaways are correspondingly bounded: make the economic denominator explicit; test per-wallet nonlinearities for splitting incentives; model hard caps as constraints rather than cost scalars; and treat recipient concentration as an empirical variable to be measured, not inferred from this contest benchmark.

For a product or finance owner, there is one additional implication the contest model cannot answer: **reward efficiency has to be measured downstream of the reward.** A program can generate enormous measured activity and still destroy value if the subsidized behavior disappears when the subsidy stops. The relevant operating dataset therefore joins incentive cost to the business outcome the program was supposed to create—retained balance, payment activity, execution, revenue, or another explicitly chosen objective. This paper supplies no such causal ROI estimate, so it should not be used as one.

## Data and code

**[The full working paper, the exact equilibrium solver, the Monte Carlo and the verification suite are published here](/research/replication)**, seeded with a fixed RNG so every number above is reproducible bit-for-bit. No network access is required to re-run any of it.

This post is an abridgement. [The paper](/research/replication/papers/points-tullock-contests.md) carries the propositions and their proofs, the full robustness section and the references — and where the two disagree, the paper governs.

As a reproducibility cross-check, the symmetric benchmark reconciles directly: *D* = 99/100 = 0.99, so a $1m prize implies $990k of modeled spend; at unit costs of $0.10 and $100 that corresponds to 9.9m and 9,900 points, and 5% and 97% capture imply $49.5k and $960.3k. This checks the article's arithmetic; it is **not** model validation or evidence of realized program economics.

---

*Disclosures: this is research, not investment, legal, accounting, or prudential advice. Suwappu has a direct commercial interest in fee-denominated incentive design. No completed Suwappu token distribution is used as evidence here. The active-set prediction in the first version of this article failed its first published wallet-level empirical test; that correction is part of the research record, not a footnote.*`;

const AIRDROP_BODY = `# When a mathematically correct model is wrong: an allocation-model validation case study

*Institutional empirical note. Revised 8 August 2026. This study measures wallet-level allocation concentration; it does not identify beneficial owners, prove a causal mechanism, or make a legal or prudential classification.*

The most useful result in this paper is not an airdrop statistic. It is a model-governance failure caught in public: **the solver passed its internal checks, the theory generated a sharp prediction, and the prediction failed when it met outcome data.** The implementation was right; the descriptive use was wrong.

That distinction is familiar to bank model-risk teams. The US banking agencies' [revised 2026 model-risk guidance](https://www.federalreserve.gov/frrs/guidance/supervisory-guidance-on-model-risk-management.htm) separates development and use from validation and monitoring, including outcomes analysis, and from governance and controls; it also notes that a fundamentally sound model can still create high model risk when misapplied or misused. We use that structure as a reading frame rather than asserting regulatory applicability to this paper.

The prior theory paper predicted that a heterogeneous linear-cost Tullock contest would produce a very small active set and a top recipient holding 17.1–40.8% of the pool in the original 5,000-entrant simulations. Recomputing at the observed HYPE and EIGEN wallet counts moves the primary-program top-share envelope to roughly 14.3–37.0%. We tested that prediction against the HYPE genesis recipient vector and the both-phase EIGEN Season 1 claim-recipient vector, with ENA Season 1 as a lower-resolution cross-check.

The prediction is rejected at wallet level. That conclusion is stronger than the causal story we initially attached to it, so this revision separates the two.

The scale of the miss is worth stating directly. Against the model envelope's roughly 14.3% lower edge, HYPE's measured 0.73% top share is **19.6× lower** and EIGEN's 2.40% top share is **6.0× lower**. The two primary vectors contain **329,947 positive-allocation wallets in aggregate** (90,912 HYPE + 239,035 EIGEN). Those are wallet counts, not resolved beneficial owners, so the comparison rejects the wallet-level forecast without establishing person-level diversification.

## The model-risk reading

| Validation layer | Evidence | Governance status |
|---|---|---|
| Conceptual specification | A standard Tullock contest with heterogeneous linear marginal costs | Coherent for the stated game; material real-world mechanisms are omitted |
| Implementation verification | First-order conditions, inactive-entry conditions, brute-force deviations, and an independently coded best-response check | **Passed** for solving the stated model |
| Outcome analysis | HYPE and EIGEN wallet vectors versus matched-*n* simulated moments | **Failed** for the active-set / top-share descriptive use |
| Use limitation | Conditional mechanism identities do not require the rejected active-set fit | Retain for bounded scenario analysis; do not use as an allocation forecast without new evidence |
| Data / identity risk | Observations are wallets or claim recipients, not resolved beneficial owners | Separate measurement problem; neither the model nor the ledger closes it |

This is why publishing a failed prediction is more valuable than quietly replacing it with a better story. Verification asks whether code implements the model. Validation asks whether the model is adequate for its intended use. Those are different controls.

| Question | Finding | Evidence boundary |
|---|---|---|
| Does the model match top-wallet concentration? | **No.** HYPE top-1 is 0.73%; EIGEN raw top-1 is 2.40% | Observed HYPE allocation plus both-phase EIGEN claim-recipient ledger |
| Does the model match participation at the same parameter values? | **No.** Observed positive-allocation wallet counts are orders of magnitude larger | Wallets are not beneficial owners |
| Are the observed distributions equal? | **No.** Top 1% of wallets holds about 59–63% across the three measured vectors | Concentrated, but in a different shape from the modeled tiny active set |
| Why does the model fail? | **Not identified by this study** | Budget constraints / capital exposure are working hypotheses, not causal estimates |

## The data

**HYPE genesis.** The collector returns 90,918 addresses; after six enumerated system-account exclusions, the analysis contains **90,912 recipient wallets holding 269.6m HYPE**. The accounting reconciliation closes against the published genesis components used by the collector. The vector is post-eligibility: issuer rules operated before distribution, so this paper does not observe the counterfactual pre-filter population. We therefore do not assign a causal direction to those filters without measuring the excluded set.

**EIGEN Season 1.** We aggregate transfers from both distributor phases to **239,035 wallets and 101.1m EIGEN**. The first collection omitted Phase 2; the corrected release adds it and publishes a seed = claims + forfeiture-sweep conservation check for each distributor. [Eigen Foundation's own Season 1 documentation](https://docs.eigenfoundation.org/faq/season-1) confirms the two-phase design and the additional 100-EIGEN per-address allocation. Because unclaimed allocations and eligibility restrictions are not observed symmetrically, HYPE carries more weight in the top-wallet rejection.

**ENA Season 1.** Four sibling claim contracts seeded from the same issuer address reconcile to approximately 750m units. After excluding the issuer's **336.6m** sweep-back from the recipient vector and closing a 47m coverage gap found during review, the released vector contains **46,198 wallets and 407.8m ENA**. We deliberately do **not** equate that ledger reconciliation to public "claimed percentage" figures unless their denominator, time window, and treatment of sweep-backs match ours. ENA is lower-resolution because claim executors may aggregate beneficiaries; it is a cross-check, not equal-quality evidence for the primary test.

## The result

| | Model predicted (matched n) | HYPE measured | EIGEN measured |
|---|---|---|---|
| Top-1 recipient | 14.3–37.0% of pool | **0.73%** | **2.40%** |
| Top-10 recipients | 79.1–100% | 4.7% | 12.7% |
| Active participants | 6–22 | 90,912 | 239,035 |

The model band was recomputed at each program's own entrant count. The grid-based rejection then evaluates 15 cost-dispersion values from 10⁻⁴ to 1.2 with 200 Monte Carlo economies at each value: **zero of 3,000 draws per program jointly produced a top-1 share within a factor of two of the observed one and an active set of at least half the observed wallet count.** Within that prespecified grid, lowering dispersion raises modeled participation while collapsing the top share; increasing dispersion raises the top share while shrinking the active set. No sampled parameter reconciles both moments. The paper reports this as a grid-based simulation test, not proof over every possible alternative model or parameterization.

## What the allocations actually look like

The empirical distributions are still highly unequal. The top 1% of wallets holds 58.6% of HYPE's measured user pool, 61.3% of raw EIGEN claims, and 62.7% of the measured ENA recipient vector. HYPE's wallet-level Gini is **0.947**; EIGEN's bonus-adjusted vector is **0.943**. The important observation is not that these numbers look similar; it is that a distribution with hundreds of thousands of positive-allocation wallets can still be highly concentrated while remaining fundamentally different from the model's handful-of-active-players shape.

From a distribution-risk seat, that produces a second caution: **wide participation is not the same as diversified economic ownership.** A top percentile holding roughly 59–63% is compatible with a very large positive-recipient population. Conversely, wallet concentration is not beneficial-owner concentration. Neither statistic, by itself, estimates secondary-market liquidity, sell pressure, governance control, or loss severity.

![Lorenz curves for the measured HYPE and bonus-adjusted EIGEN wallet vectors compared with the selected Tullock-model benchmark, showing broad positive recipient populations in the observed vectors versus a much smaller modeled active set.](/research/airdrop-lorenz.svg "Wallet-level comparison only. The observed vectors remain highly concentrated, but their distributional shape is materially broader than the selected active-set model benchmark; wallets are not beneficial owners.")

### Interpretation versus identification

A **working hypothesis** is that capital or activity budgets are the omitted constraint. HYPE and EIGEN rewarded activities related to trading or restaking, so an allocation that co-moves with participant capital is economically plausible; a budget-bound pro-rata mechanism can produce many positive allocations with a heavy upper tail. The backed-out Tullock parameter also moves toward very low marginal-cost dispersion when forced to match the observed top share.

The data in this paper do **not** measure participant capital at the relevant snapshots, estimate marginal costs, or randomly vary the reward rule. They therefore do not identify "allocation mirrors capital" as the cause of the observed shape. That hypothesis should be tested by joining future recipient vectors to pre-distribution balance/activity distributions, rather than stated as an empirical fact.

## What survives from the theory, and what we retract

The theory paper's **conditional** mechanism results do not depend on the rejected active-set fit: within its symmetric benchmark, shifting marginal cost toward protocol fees changes the modeled destination of spend; under a fixed aggregate budget, strictly proportional fee points are invariant to wallet splitting. EIGEN's additional 100-token per-address allocation is directly documented by Eigen Foundation and creates a mechanical reason that splitting can matter. This dataset does not estimate how many wallets, if any, were created because of that incentive.

What we retract is the prior instruction to "underwrite a points program as an allocation to roughly ten counterparties." These data support a different measurement statement: the top percentile of **wallets** holds roughly 59–63% in the three measured vectors. They do not establish how many beneficial owners sit behind those wallets, whether those owners are coordinated, or what their future selling behavior will be.

The capital-mirror hypothesis makes a useful prospective test: **if** pre-distribution depositor/activity concentration forecasts final allocation concentration out of sample, it should be measurable mid-season. We have not run that test. It is a research agenda, not a current forecasting result.

## Beneficial-owner resolution is the largest remaining measurement risk

All headline statistics are wallet-level. Wallet splitting can make beneficial-owner concentration **higher** than measured wallet concentration; omnibus or custodial collection can make a single wallet represent many beneficiaries, pushing in the opposite direction. The sign is therefore not known without entity resolution.

We quantify how much clustering would be required to rescue the model rather than assume it away. Using each program's stored σ = 0.2 matched-*n* median as the lower benchmark, the wealthiest **63 HYPE wallets** would have to be treated as one entity to reach 16.1%; the participation moment would require roughly 90,000 wallets to collapse to about 21 entities. EIGEN's top-share result is more sensitive: merging its top **13 wallets** reaches its 14.35% matched median. That asymmetry is why HYPE carries the cleaner top-wallet rejection and EIGEN contributes more through its participation moment.

## Decision use

For model governance, the clean status is **challenged for descriptive forecasting; retained for bounded mechanism analysis**. Reuse of the active-set forecast should require a new population, an explicit intended use, and new outcome evidence rather than pointing back to the solver verification.

For program diligence, the immediate conclusion is negative but useful: do not convert participant headcount into a beneficial-owner diversification claim, and do not use the rejected Tullock active-set result as a substitute. Measure the actual allocation vector, document claim/eligibility filters, reconcile the distributor population, and treat entity resolution as a separate control.

For mechanism design, per-wallet nonlinearities should be tested explicitly for wallet-splitting incentives. Fee denomination may change where modeled activity cost accrues, but this paper does not show that it causes broad or narrow ownership. Suwappu has a commercial interest in that design choice, so our own incentive program is not offered as validating evidence.

## Data and code

**[Both primary wallet vectors, the collectors, the analysis, and the simulation test are published here](/research/replication)** — 329,947 recipient rows across the HYPE genesis and EIGEN claim-recipient vectors used for the primary test, the model solver reused verbatim from the theory paper, fixed seeds throughout. This post is an abridgement; [the paper](/research/replication/papers/airdrop-concentration.md) carries the full method, matched-*n* bands, prespecified grid-based simulation test, and ENA post-mortem, and where the two disagree, the paper governs.

For program-design provenance, the primary external source for EIGEN is the [Eigen Foundation Season 1 documentation](https://docs.eigenfoundation.org/faq/season-1), which documents the two phases and the additional per-address allocation. The outcome quantities above come from the released recipient vectors and collectors rather than from that program document; the distinction between source-defined mechanics and measured outcomes is deliberate.

---

*Disclosures: this is research, not investment, legal, accounting, or prudential advice. Suwappu has a commercial interest in fee-denominated incentive design; this paper rejects a more dramatic concentration claim from our own prior work. We hold no position in HYPE, EIGEN, or ENA taken on the basis of this analysis. No issuer named here reviewed the study. The primary evidence is public chain state or public APIs collected 31 July–1 August 2026, and all headline concentration statistics are wallet-level.*`;

const ERC8056_BODY = `# A 10-for-1 stock split can leave your ERC-20 balance unchanged

*Research note. Published 7 August 2026. Evidence state: RESEARCH. ERC-8056 is a Draft standards-track ERC, not a finalized standard. This study tests integration semantics and public code-search visibility; it does not claim a live user incident or that any named product lacks runtime support.*

Here is a crypto failure mode that can produce a **10x wrong number without a failed RPC call, a reverted transaction, or a broken ERC-20 contract**.

Robinhood Stock Tokens keep the raw ERC-20 balance static when certain corporate actions change the shares represented by each token. The extra meaning lives in an onchain multiplier exposed through **uiMultiplier()**. In Chainlink's official 10-for-1 example, the underlying share price moves from $200 to $20, the multiplier moves from 1x to 10x, and the Chainlink token feed stays at $200.

The raw **balanceOf()** can stay exactly the same.

That sounds like a corner case until you notice what it does to ordinary crypto assumptions. A wallet can decode the balance correctly and show the wrong share-equivalent quantity. A portfolio tracker can read a fresh price and be off by 10x. Another integration can take a correct Chainlink token price, apply the multiplier again, and be off by 10x in the other direction.

**The contract did not break. The abstraction got a new layer.**

![Before and after a documented 10-for-1 split example: raw ERC-20 balance remains one, while the ERC-8056 multiplier moves from one to ten and share-equivalent units move from one to ten.](/research/social/erc8056-v1-split.svg "A 10-for-1 split can leave the raw ERC-20 amount unchanged. Chainlink's adjusted token price remains continuous in the documented example while the share-equivalent amount changes.")

## The same holding now has three different numbers

Robinhood describes its Stock Tokens as tokenised debt securities issued by Robinhood Assets (Jersey) Limited. They provide economic exposure to underlying securities but do **not** grant legal or beneficial rights in those underlying securities. At the contract level they are 18-decimal ERC-20s.

The corporate-action mechanism is where “standard ERC-20” stops being enough context for a UI. [Robinhood's Stock Token documentation](https://docs.robinhood.com/chain/stock-tokens/) says dividends and stock splits adjust the shares-per-token ratio through an onchain multiplier while the raw balance stays static until redemption. Its [developer guide](https://docs.robinhood.com/chain/building-with-stock-tokens/) says **balanceOf()** and **totalSupply()** stay fixed and defines share-equivalent amount as raw token amount multiplied by **uiMultiplier()**.

[Draft ERC-8056](https://eips.ethereum.org/EIPS/eip-8056) standardizes that extra UI layer. Standard ERC-20 operations remain raw. The core extension exposes an 18-decimal **uiMultiplier()**; optional views include **balanceOfUI()** and **totalSupplyUI()**. The draft tells wallet integrators to detect support through ERC-165, display raw and UI amounts clearly, and keep transfers in raw units.

So there are at least three quantities an integration must not collapse into one generic “amount” field:

| Surface | Meaning | Multiplier treatment |
|---|---|---|
| ERC-20 balanceOf() | Raw token amount used by standard token operations | Apply once to derive share-equivalent UI amount |
| Robinhood REST /prices | Raw underlying-equity bid/ask | Apply once when deriving value per raw token |
| Chainlink Stock Token feed | Price of one token, already underlying price × multiplier | **Do not apply again** |

[Robinhood's API documentation](https://docs.robinhood.com/chain/stock-token-apis/) makes the price split explicit: REST /prices is raw underlying-equity price, while the onchain Chainlink feed is multiplier adjusted. [Chainlink's Robinhood feed documentation](https://docs.chain.link/data-feeds/tokenized-equity-feeds/robinhood) gives the same formula and the 10-for-1 example.

## One official example, three outcomes

Take Chainlink's documented post-split state: one raw token, a $20 underlying share price, a 10x UI multiplier, and a $200 Chainlink token feed.

| Integration path | Reported result | Why |
|---|---:|---|
| Correct token valuation | **$200** | 1 raw token × $200 adjusted token feed |
| Miss the multiplier on raw REST price | **$20** | 1 raw token × $20 raw share price |
| Apply multiplier again to Chainlink | **$2,000** | $200 adjusted token feed × 10x again |

![Three valuation paths for the same documented split fixture: correct token value at $200, a $20 understatement when the multiplier is omitted from raw equity price, and a $2,000 overstatement when the multiplier is applied twice to the adjusted token feed.](/research/social/erc8056-v2-price.svg "Every input can be fresh and correctly decoded. The failure is losing track of whether a price or amount is raw or already adjusted.")

This is not a claim that a real holder lost money or that a named wallet showed these numbers. It is the arithmetic implied by the documented interfaces. The failure is **semantic provenance**: the application no longer knows which transformation has already happened.

## We searched public crypto code for the new semantic layer

On 7 August 2026 we ran a purposive public-code audit across nine open-source codebases spanning wallets, portfolio/accounting, an explorer frontend, a DEX interface, and general EVM libraries:

| Repository | Layer |
|---|---|
| MetaMask/metamask-extension | Wallet |
| RabbyHub/Rabby | Wallet |
| rainbow-me/rainbow | Wallet |
| trustwallet/wallet-core | Wallet core |
| rotki/rotki | Portfolio/accounting |
| blockscout/frontend | Explorer frontend |
| wevm/viem | EVM library |
| ethers-io/ethers.js | EVM library |
| Uniswap/interface | DEX interface |

We searched the GitHub-indexed default-branch code for **uiMultiplier**, **balanceOfUI**, **UIMultiplierUpdated**, **ERC-8056**, and the four interface identifiers published by the draft. **All eight searches returned zero matches across the nine-repository scope.** A positive-control search for **balanceOf** returned indexed code in the same scope.

![Public-code audit card listing nine repositories and zero matches for the eight canonical ERC-8056 search markers, plus the same zero-marker result for Suwappu main.](/research/social/erc8056-v3-audit.svg "This is an identifier-based public-code search, not runtime conformance testing. Zero canonical markers do not prove that a product lacks support.")

The caveat is as important as the result. **Zero code-search matches is not zero runtime support.** A product can use a private backend, third-party metadata, dynamically constructed calls, generated code, unindexed branches, or different names. And a generic library does not need a first-class ERC-8056 module for an application to call the extension.

So the finding is deliberately narrow: the canonical ERC-8056 integration vocabulary was not visible in this public-code sample at observation time. We do **not** call these wallets broken, rank their support, or estimate an ecosystem-wide adoption rate.

## Suwappu failed the same search

We ran the same marker set against Suwappu's own pre-study main snapshot, commit **8ca242149eb40c7f90b0c2ac02a4ca850e432e4c**, across the bot, TypeScript API, webapp, terminal, packages, contracts, showcase source, and docs. It returned zero matches too.

That is not evidence of an exposed Suwappu Stock Token trading bug. Current source explicitly keeps canonical Robinhood Stock Token trading **fail-closed** until a dedicated jurisdiction and eligibility flow exists; the guard is visible in the pinned [discovery handler](https://github.com/0xSoftBoi/suwappubot/blob/8ca242149eb40c7f90b0c2ac02a4ca850e432e4c/bot/handlers/paste_trade.py#L196-L207) and [swap callback](https://github.com/0xSoftBoi/suwappubot/blob/8ca242149eb40c7f90b0c2ac02a4ca850e432e4c/bot/handlers/swap.py#L2030-L2041).

The useful conclusion is engineering governance: **ERC-8056 handling belongs in the admission criteria before that gate can safely be removed.** Catching the mismatch while the route is closed is the cheap version of finding it.

## What a correct integration has to remember

1. **Detect the scaled-UI interface explicitly.** ERC-8056 is Draft; treat that status as a versioning risk rather than assuming every ERC-20 has these methods.
2. **Give quantities semantic names.** Raw token amount, share-equivalent amount, raw underlying price, and adjusted token price should not share an ambiguous “amount” or “price” field.
3. **Apply the multiplier exactly once.** Raw Robinhood REST share price needs it to become per-token value; the Chainlink token feed already has it.
4. **Model the transition, not just the steady state.** Pending multiplier/effective time, oracle pause, feed staleness, and L2 sequencer state matter around corporate actions.
5. **Test 10x and 0.1x, not only 1.0x.** A test suite that only sees the launch multiplier cannot distinguish ERC-20-only display logic from correct scaled-UI handling.
6. **Keep transfers raw.** The multiplier changes presentation semantics; standard ERC-20 transfer operations remain raw.

The invariant we would want before enabling the asset class is simple: for the same holding and observation time, every supported price/amount path must reconcile to the same economic value after its documented transformation. If the REST, Chainlink, and UI paths disagree, fail closed instead of guessing which surface has already been adjusted.

## The broader point

ERC-20 compatibility solved a huge part of composability by making token plumbing generic. Real-world assets bring external state back into the interface: corporate actions, issuer terms, market sessions, oracle pauses, and price provenance.

ERC-8056's design is interesting precisely because it tries to preserve the raw ERC-20 world while adding one missing semantic layer for the UI. That makes the new failure mode subtle: **settlement compatibility can survive while display compatibility does not.**

**[Open the working paper and machine-readable audit](/research/replication)**. The [working paper](/research/replication/papers/erc8056-stock-token-interface-risk.md) is canonical; the released JSON records the repository set, query set, positive control, Suwappu self-check, and split fixture used here.

---

*Disclosures and limits: ERC-8056 is Draft. The nine-repository audit is purposive, identifier-based public-code search and is not runtime conformance testing. We did not establish a live non-1x multiplier incident or a user-visible failure in any named product. Robinhood Stock Tokens are tokenised debt securities with jurisdiction and eligibility restrictions; this research is not an acquisition/trading guide and does not suggest bypassing those restrictions. Suwappu has a commercial interest in cross-chain execution infrastructure, while canonical Robinhood Stock Token trading remains fail-closed in the cited source snapshot. This is not investment, legal, tax, accounting, or financial advice.*`;

const HYPERUNIT_BODY = `# Building HyperLiquid into a bot: HyperUnit, region gating, and egress

*Engineering control note. Source-verified against current main on 12 October 2026; industry figures sourced as cited below. Written for the compliance, risk, and oversight reader.*

| | |
|---|---|
| **TO** | Bank compliance, risk, and oversight functions; central-bank and regulatory readers |
| **FROM** | Suwappu Research |
| **DATE** | 12 October 2026 |
| **RE** | What a bot's HyperLiquid integration teaches about bridge trust, geo-blocking, and settlement finality |

## Why now

Three things happened in the last year that make this memo timely rather than timeless. The FSB's October 2025 thematic peer review found "significant gaps and inconsistencies" in crypto-asset supervision, with global stablecoin arrangements lagging — the venues at HyperLiquid's scale are growing inside that gap. ESMA's October 2026 opinion gave crypto platforms three months to strip out non-MiCA stablecoins — the compliance perimeter is moving under live products. And HyperLiquid itself blocked HTX-linked wallets in June 2026 after UK sanctions — a venue enforcing sanctions at the application layer, in real time, against real users. The questions below are operational, not theoretical.

## Executive summary

1. **Bridges were the dominant crypto-theft surface, and keys — not code — caused the largest losses.** Chainalysis counted $2 billion stolen across 13 bridge hacks in 2022, 69% of all stolen crypto funds that year. The three largest key-compromise cases (Ronin, Multichain, Harmony Horizon) were all attributed to North-Korea-linked actors. Any institution touching a bridge is underwriting a key-management story first and a smart-contract story second.
2. **HyperUnit's trust model is materially stronger than the multisigs that failed — but it is unaudited, its integrators verify less than it provides, and its parameters have already drifted.** A 2-of-3 guardian threshold with enclaved key shares and circuit-breaker pause policies compares favorably with the 2-of-4 multisig behind the $100M Harmony Horizon theft. No public audits of HyperUnit were found. The bot studied here checks that two guardian signatures are *present* on a deposit address; it does not verify they are *authentic* — even though the bridge publishes the guardian keys and reference verification code and asks integrators to use them. And the bot's hardcoded deposit minimums have already drifted from the bridge's published schedule: its SOL floor now sits *below* the bridge's. Signature count is not authentication, and a hardcoded table is not a control.
3. **Geo-blocking's real guarantee is "blocked when positively known."** OFAC's enforcement record shows the failure mode is always the ongoing/unknown case: Bittrex paid $24.3M after failing to screen IP addresses at all; Kraken paid $362K for applying geolocation at onboarding only, despite holding IP data on subsequent transactions. No FATF, OFAC, or EU publication squarely evaluates geo-blocking effectiveness — the control is required but unmeasured.
4. **Settlement is not finality, and a warning is not a control.** A completed first leg without the second is value in limbo — Herstatt's shape, unchanged since 1974. The bot's CCTP rail documents exactly this stranding risk in prose while nothing in code prevents it.
5. **Ingress without disclosed egress is a consumer-protection pattern worth naming.** Three deposit rails run in; zero bot-mediated withdrawals run out. The venue's exit exists, but the intermediary that engineered the entrance says nothing about it.

## 1. Why bridges are the memo, not the footnote

Before the integration detail, the loss data — because it sets the stakes for every trust claim that follows.

**Exhibit 1 — Largest cross-chain bridge exploits**

| Exploit | Amount | Date | Cause |
|---|---|---|---|
| Ronin | ~$624M | Mar 2022 | 5-of-9 validator keys compromised (Lazarus) |
| BNB Chain (BSC Token Hub) | ~$566M notional minted | Oct 2022 | Proof-verification bug; forged mint |
| Wormhole | ~$321–326M | Feb 2022 | Forged guardian signature bypassed verification |
| Nomad | ~$190M | Aug 2022 | Replica initialisation bug; 300+ copycats |
| Multichain | ~$125–126M | Jul 2023 | MPC private-key compromise; suspected insider |
| Harmony Horizon | ~$97–100M | Jun 2022 | 2-of-4 multisig key compromise (Lazarus/APT38) |

*Sources: Chainalysis, "Cross-Chain Bridge Hacks Emerge as Top Security Risk" (Aug 2, 2022) — $2B across 13 bridge hacks in 2022, 69% of stolen funds; CertiK, The Register, FBI attributions as cited in Sources.*

![Bar chart of the six largest bridge exploits: key-compromise losses (Ronin $624M, Multichain $126M, Harmony $100M) exceed smart-contract-bug losses, and the key-compromise cases were attributed to North-Korean actors.](/research/bridge-exploits.svg "Keys lost more than code did. Chainalysis: $2B across 13 bridge hacks in 2022 — 69% of all stolen crypto funds that year.")

Two patterns matter for what follows. First, the key-compromise losses (Ronin, Multichain, Harmony) exceed the smart-contract-bug losses, and the former were state-actor operations. Second, Wormhole's failure mode — a *forged guardian signature* that bypassed verification — is the precise attack that a "two signatures present" check does not defend against. Keep that in mind for section 3.

The venue at the center of this memo operates at a scale where these are not theoretical risks. HyperLiquid's TVL was near $7.5B in late September 2026 (DefiLlama), with 2025 trading volume around $2.9T (ASXN Data). It also geo-blocks at the interface layer — US persons, Ontario residents, and sanctioned jurisdictions are excluded in its Terms, and in June 2026 it blocked HTX-linked wallets after UK sanctions on Huobi. The bridge this memo studies serves that venue.

## 2. The trust model, stated plainly

HyperUnit (hyperunit.xyz) is the canonical bridge for native BTC, ETH, SOL, and eleven other native assets onto HyperLiquid's HyperCore as spot tokens. It is operated by Unit, an independent research collective working closely with Hyperliquid Labs. Its security design, read live on its documentation site for this memo: an initial guardian set led by Unit, Hyperliquid Labs, and Infinite Field; consensus on critical events via a **2-of-3 MPC threshold signature scheme**, with key shares generated distributively, encrypted at rest, and combined only inside secure enclaves; and collective circuit-breaker policies allowing the guardians to pause operations on detected malicious activity.

That is a serious design — threshold signatures in enclaves with a pause button is a different universe from a 2-of-4 multisig whose keys lived wherever Harmony's did. Three caveats belong beside it:

- **No public audits were found.** The documentation was last updated around January 2026. Do not represent HyperUnit as audited; we do not.
- **Guardian identities beyond the three named organizations are not publicly disclosed**, and no threshold change has been announced.
- **Sanctions screening lives at the guardian, not the protocol.** Unit Labs states that its guardian screens wallet addresses against the OFAC SDN list and will not propose or sign transactions that fail screening — but "each Guardian validator operates independently and may apply its own compliance standards." Screening is per-guardian policy, not a protocol guarantee: with a 2-of-3 threshold, one guardian's refusal does not stop the other two. IP geofencing and VPN detection, meanwhile, are explicitly frontend-only: "Unit Labs makes no representations about other sites or platforms." The bridge's real sanctions control is address screening at consensus; its geography control stops at its own website. An integrator's region gate is therefore a *terms* control, not a *sanctions* control — a distinction a bank's counsel should insist on.
- **The "no public audit" finding is corroborated independently.** An October 2026 third-party explainer likewise notes that Unit's documentation cites no completed third-party security audit. Operational history is also public: when one guardian went offline on April 15, 2025, Bitcoin withdrawals and address generation were delayed — a live demonstration that 2-of-3 means the system *degrades* gracefully but the user still waits.

![Three bridge guardian configurations: Ronin 5-of-9 and Harmony Horizon 2-of-4 both failed through key compromise; HyperUnit 2-of-3 uses threshold signatures in secure enclaves and remains operating.](/research/guardian-thresholds.svg "A 5-of-9 failed and a 2-of-3 holds: quorum size never was the security variable. HyperUnit is unaudited; operating is absence of incident, not proof of security.")
- **The FSB's October 2025 thematic peer review** found "significant gaps and inconsistencies" in jurisdictions' implementation of its crypto-asset recommendations, with global stablecoin arrangements lagging in particular — the supervisory perimeter around venues like this is still being built.

## 3. A signature count is not an authentication

The bot's HyperUnit client only *generates the deposit address and watches the mint*. It never holds keys and never signs — a deliberate custody boundary: the bot is an introducer to the bridge, not a party to the MPC. Three client-side guardrails stand between the user and loss: an asset allowlist; hard minimums (0.002 BTC, 0.05 ETH, 0.1 SOL) below which the bridge silently eats deposits as sweep dust — a hardcoded table that can drift from upstream; and a guardian-attestation threshold that refuses any \`/gen\` response without at least two non-empty guardian signatures.

The threshold is the honest control; its limit is the memo's second takeaway. The code verifies signature **presence**, not signer **authenticity** — the signatures are surfaced so a caller *could* pin them against the published guardian keys, but the pinning is a recorded follow-up, not an implemented check. Wormhole lost $321M to a forged guardian signature that bypassed verification. "Two signatures were attached" and "the guardians signed" are different claims, and an intermediary that conflates them launders the bridge's trust assumptions into its own.

This is the exact shape of risk the US banking agencies' interagency third-party guidance (OCC Bulletin 2023-17, June 2023) addresses: a bank's use of a third party does not diminish its obligations — the third party is treated as an extension of the bank, managed across the relationship lifecycle by risk, substitutability, and failure mode. We cite it as the supervisory vocabulary for the question, not as a claim that it governs this bot. The question it frames is the right one: **what does the intermediary verify itself, and what does it take on faith?** Here the answer is documented: presence, not authenticity; and the documentation — not the marketing — is where that answer lives.

The remaining non-enforcements, stated plainly: nothing reconciles the minted amount against what was sent; the region check lives in the Telegram handler, so any future caller of the bridge client bypasses it silently; and mint-status polling is manual only — past the ETA the user just keeps tapping "check status."

### Measured October 12, 2026: the drift is real

The memo's warnings about hardcoded tables and unverified signatures were checked against the bridge's live documentation today. Both proved out.

**Minimums.** The bot hardcodes deposit floors of 0.002 BTC, 0.05 ETH, and 0.1 SOL — written once on June 18, 2026 and never touched since (git-verified; ~4 months of drift). Checked against the bridge's documentation today, the numbers disagree in *both* directions:

| Asset | Bot's hardcoded floor | Bridge docs: deposit-lifecycle page | Bridge docs: supported-assets page |
|---|---|---|---|
| BTC | 0.002 | 0.002 | 0.0003 |
| ETH | 0.05 | 0.05 | 0.007 |
| SOL | 0.1 | 0.2 | 0.12 |

Three findings in one table. First, the bridge's own documentation is internally inconsistent: two official pages state different minimums for every asset. Second, the bot's table matches one page for BTC/ETH and *neither* page for SOL — it is a snapshot of a moving target, pinned to no version. Third, the unsafe direction is real: a 0.1–0.119 SOL deposit passes the bot's guardrail and falls below both of the bridge's stated floors ("transactions below the minimum amounts cannot be processed"). The guardrail no longer guards. There is a documented revert process for eligible cases; "eligible" and "automatic" are doing work in that sentence that the bot does not do for the user.

The general lesson is sharper than "sync your tables": **when the upstream cannot keep its own numbers consistent across two pages, any hardcoded copy is fragile by construction.** The control is not a table; it is a refresh policy — read the schedule at decision time, or fail closed when you cannot.

**Key-pinning.** The bridge's documentation publishes the mainnet guardian public keys, ships reference verification code, and states that developers "are encouraged to incorporate address verification in their interfaces." The bot does not. This moves the finding from "the bridge doesn't support verification" to the sharper true statement: **the bridge hands integrators the keys, the code, and the request — and the integrator declines.** That is a diligence question for any bank evaluating a bridge integration: not "does the bridge support verification" but "does your vendor perform it."

*Sources: HyperUnit "Supported Assets" (docs.hyperunit.xyz) and "Guardian Signatures" (docs.hyperunit.xyz), read October 12, 2026; bot source as cited in the Evidence ledger.*

## 4. What happens on unknown: geo-blocking's real guarantee

The most important compliance question about any geo-restriction is the one nobody puts in the brochure: **what happens when the region is unknown?** This codebase answers it twice, differently — and that is the honest version.

**Derivatives: fail-open.** The API middleware returns HTTP 451 only when the region is *positively known* to be restricted — resolved from a trusted header (honored only with a matching provenance secret), falling back to offline GeoIP, with a sticky stored region that survives VPN changes. Any error — GeoIP failure, missing module, database failure — resolves to *unknown*, and unknown is allowed. The docstring states it plainly.

**HyperUnit: fail-closed.** The native-deposit path is offered only when the stored region is known *and* not restricted. Unknown means not offered; a lookup exception means not offered. The gate is applied twice — the menu hides the option and the callback re-checks before generating an address.

**Exhibit 2 — OFAC crypto enforcement: the failure mode is always the ongoing/unknown case**

| Action | Penalty | Finding |
|---|---|---|
| Bittrex, Oct 2022 | $24.3M (OFAC) + $29.3M (FinCEN) | ~$263M in sanctioned-jurisdiction transactions; root cause was failure to screen IP-address information |
| Kraken, Nov 2022 | $362K | Applied geolocation "only at the time of onboarding and not with respect to subsequent transactional activity, despite having reason to know based on available IP address information" |
| Poloniex, May 2023 | $7.6M | 65,942 apparent violations; "reason to know" via KYC plus IP data |
| Binance, Nov 2023 | $968M (OFAC's share of the $4.3B coordinated resolution) | 1.67M apparent violations across Iran, Syria, North Korea, Cuba, and Ukraine/Russia programs, 2017–2022 |
| Garantex/Grinex, Aug 2025 | Designations | $100M+ illicit flows; successor entities and ruble stablecoin network sanctioned |

*Sources: U.S. Treasury/OFAC releases (treasury.gov, ofac.treasury.gov).*

![Log-scale chart of OFAC crypto penalties 2022–2025, from Kraken's $362K to Binance's $968M, with OFAC's Kraken finding quoted: geolocation applied at onboarding only, despite IP data on subsequent transactions.](/research/ofac-enforcement.svg "The failure mode is the ongoing case. Bittrex total includes the parallel $29.3M FinCEN action.")

The Kraken finding is the one to memorize: the violation was not the absence of a geo-block but its **temporal scope** — onboarding-only in a world where IP data existed for every subsequent transaction. Every geo-compliance claim decomposes into an identification step and a default step. Vendors will show you the first and bury the second. The question to ask is always the second one — and then the third: what is the *ongoing* scope?

Two further findings for the diligence file. First, the venue geo-blocking stack, per Binance's own 2023 account: KYC nationality, IP including known VPN endpoints, mobile carrier, device fingerprints, banking and blockchain deposit data, card BINs — defense in depth, because any single signal (IP especially) is spoofable; the CFTC separately alleged Binance coached US users to use VPNs. Second, an honest gap: **no FATF, OFAC, or EU publication squarely evaluates geo-blocking effectiveness for virtual-asset providers.** OFAC enforcement treats ongoing geolocation screening as expected; FATF treats IP tracing as a CDD input. The control is required but unmeasured — which means every effectiveness claim about it is currently an assertion, not a finding.

![Diagram of three independent geo-blocking layers — the bot's user-facing gate, the bot's non-US infrastructure egress, and the bridge's own enforcement — each able to hold while another gives.](/research/geo-blocking-layers.svg "Three layers, three independent failures. The Kraken lesson applies at every layer: controls must cover ongoing activity, not onboarding only.")

For the record, this memo's own stack does not speak with one voice: the sticky region is written by the API middleware and read by the Python bot, but the Python derivatives gate fails open — so a user with an empty stored region passes the Telegram perps handlers while the API layer would 451 the same user on an observed restricted IP. And the trusted IP-country header is honored only with a configured provenance secret; without one, any caller can spoof it. Whether that secret is set in production is unverified — which is itself the lesson: a control whose precondition is a deployment setting is only as strong as the setting.

## 5. Settlement is not finality: the one-way door and the limbo leg

There is no bot-mediated path for funds to leave HyperLiquid — no withdrawal action, route, or handler anywhere in the codebase. Internal moves exist (spot↔perp, staking, vaults); nothing exits the venue. Three rails run in (Across, CCTP, HyperUnit); zero run out. A depositor exits through HyperLiquid's own frontend or API, outside the bot's controls, logging, and region gating. Name the pattern for the consumer-protection reader: **ingress is engineered; egress is someone else's problem.** The exit exists — the venue's — but the intermediary that engineered the entrance says nothing about it.

The CCTP rail carries the sharper settlement lesson. It is deposit-direction only and explicitly unfinished: the burn half is user-signable, but the destination half needs a funded relayer. A completed burn without the destination credit leaves funds minted on HyperEVM but never credited to HyperCore — the oldest settlement risk in the book wearing new clothes. Herstatt was 1974; the shape (first leg complete, second leg pending, value in limbo) has not changed. The module docstring warns against exactly this and names Across the default for that reason. **A warning is not a control**: nothing in code prevents the burn without a relayer.

CPMI-IOSCO's July 2022 guidance applying the PFMI to stablecoin arrangements is the right vocabulary here — "same risk, same regulation," with settlement finality as a defined legal moment, and an explicit flag that probabilistic DLT settlement is inconsistent with it. We use it as a measuring stick, not a classification. The BIS's Project Rialto (2026) makes the positive case from the other side: settling payment-versus-payment obligations in tokenised central-bank money *enhances* finality — finality is a property you engineer, not a word you assert.

A final detail for the diligence file: sub-minimum deposits on federated bridges are not returned — they are destroyed. Hyperliquid's own bridge documentation states the 5 USDC minimum with "lost forever" below it; the same dust rule appears across orchestration providers. The bot's hard-minimum table is therefore not UX polish; it is the only thing standing between the user and irreversible loss.

## The objection, answered

The fair objection to this memo: HyperUnit is among the better bridge designs operating today — threshold signatures, enclaved key shares, circuit breakers, published guardian keys, guardian-level sanctions screening. The integrator studied here is a Telegram bot. Why should a bank care about the bot's mistakes rather than the bridge's design?

Because banks never buy the bridge. They buy the integrator — the wallet, the API, the white-label frontend. Every institutional bridge exposure is mediated by someone's client code, and the client code is where this memo's findings live: the pinned table, the unchecked signatures, the region gate in the wrong layer. The bridge can be excellent and the integration can still fail the user. Diligence that stops at the bridge's architecture doc is diligence of the wrong object.

## 6. Implications

| Seat | Implication |
|---|---|
| Bank compliance | Ask every crypto vendor two questions: what is the default on *unknown*, and what is the *ongoing* (not onboarding-only) scope of geolocation? Then ask for the evidence. The Kraken and Bittrex actions are the template for what examiners already expect. |
| Third-party risk | Apply the OCC 2023-17 frame: map what the intermediary verifies itself (signature presence, minimums, allowlists) versus what it takes on faith (guardian authenticity, bridge solvency, upstream minimum tables). Price and govern the gap. |
| FMI oversight | Treat two-leg bridge flows as settlement risk until both legs are final by a defined rule. A documented warning without a code-level interlock is a disclosure, not a control. |
| Consumer protection | Require intermediaries that engineer ingress to disclose the egress path and its operator. "You can deposit here" without "here is how you leave, and who operates it" is an incomplete disclosure. |
| Central banks | The FSB's October 2025 peer review says stablecoin-arrangement supervision is lagging with "significant gaps" — the venues at HyperLiquid's scale are growing inside that gap. BIS work (Bulletin 108, AER 2025 Ch. III) is converging on the same point: stablecoin transfers do not settle on central-bank balance sheets and cannot ensure par across issuers and chains under all conditions. |

## What Suwappu is changing

This memo studies our own product, so it should say what changes. These are commitments, not aspirations:

1. **Minimums move from hardcoded table to read-at-decision-time**, with fail-closed behavior when the schedule cannot be fetched. The SOL floor is corrected immediately.
2. **Guardian signature verification gets implemented** — the bridge publishes the keys and the reference code; there is no remaining excuse.
3. **The region check moves into the bridge client**, so every caller inherits it instead of only the Telegram handler.
4. **Deposit status gets a real poller** backed by the operations API, replacing manual "tap to check."

Each ships as its own change with its own review; this memo will be updated with links when they land.

## Risks — what would change our view

- If guardian key-pinning is implemented, section 3's "count is not authentication" retires; if a public audit appears, the unaudited caveat falls.
- If a withdrawal path ships, the one-way door becomes history; if the Python derivatives gate goes fail-closed, the two-voice problem closes.
- Production evidence — egress proxy provisioned, CCTP relayer funded, provenance secret configured, VERIFY-marked constants confirmed on-chain — would move each implementation claim from "written to do" to "observed doing."
- If an official-sector body publishes an effectiveness evaluation of geo-blocking controls, section 4's "required but unmeasured" assessment changes.

## Sources

- Chainalysis, "Cross-Chain Bridge Hacks Emerge as Top Security Risk" (Aug 2, 2022). https://www.chainalysis.com/blog/cross-chain-bridge-hacks-2022/
- Unit documentation: Security architecture (https://docs.hyperunit.xyz/architecture/security) and Team (https://docs.hyperunit.xyz/unit/about-unit/team); hyperunit.xyz — read live Oct 12, 2026.
- CPMI-IOSCO, "Application of the Principles for Financial Market Infrastructures to stablecoin arrangements" (Jul 13, 2022). https://www.bis.org/press/p220713.htm
- FSB, High-level Recommendations for crypto-asset activities and global stablecoin arrangements (Jul 17, 2023). https://www.fsb.org/2023/07/high-level-recommendations-for-the-regulation-supervision-and-oversight-of-crypto-asset-activities-and-markets-final-report/
- FSB, Thematic Peer Review on the FSB Global Regulatory Framework for Crypto-asset Activities (Oct 2025). https://www.fsb.org/2025/10/thematic-review-on-fsb-global-regulatory-framework-for-crypto-asset-activities/
- IOSCO, "Policy Recommendations for Decentralized Finance," Final Report FR11/23 (Dec 19, 2023).
- OCC Bulletin 2023-17 / Interagency Guidance, "Third-Party Relationships: Risk Management" (Jun 6, 2023).
- OCC News Release 2025-16 / Interpretive Letter 1183 (Mar 7, 2025). https://www.occ.gov/news-issuances/news-releases/2025/nr-occ-2025-16.html
- BIS Bulletin No. 108, "Stablecoin growth – policy challenges and approaches" (Jul 11, 2025). https://www.bis.org/publ/bisbull108.htm
- U.S. Treasury, Bittrex enforcement (Oct 11, 2022). https://home.treasury.gov/news/press-releases/jy1006
- OFAC, Kraken enforcement release (Nov 28, 2022). https://ofac.treasury.gov/media/929541/download
- U.S. Treasury, Garantex/Grinex designations (Aug 14, 2025). https://home.treasury.gov/news/press-releases/sb0225
- OFAC, Binance enforcement (Nov 21, 2023): $968,618,825 settlement for 1,667,153 apparent violations, 2017–2022. https://ofac.treasury.gov/recent-actions/20231121
- DefiLlama (via datawallet.com Hyperliquid statistics, late Sept 2026): Hyperliquid TVL $7.49B; ASXN Data: 2025 trading volume $2.95T. https://www.datawallet.com/crypto/hyperliquid-statistics
- GAO-24-106178, "Economic Sanctions: Agency Efforts Help Mitigate Some of the Risks Posed by Digital Assets" (Dec 13, 2023).
- HyperUnit documentation, read live Oct 12, 2026: "Supported Assets," "Deposit Lifecycle" (internally inconsistent minimums), "Guardian Signatures" (published keys + reference code), "Regulatory Compliance" (per-guardian sanctions screening; frontend-only geofencing), "Security" (TSS/enclave architecture).
- Datawallet, "Hyperunit Explained" (Oct 2026) — independent corroboration of no published audit; April 15, 2025 guardian outage.
- Git history: bot minimums table introduced 2026-06-18 (dfb51845), unmodified since.
- Implementation claims: current Suwappu main (bot/services, bot/handlers, api-ts middleware), source-verified Oct 12, 2026; production provisioning unverified.

---

*Disclosures: Suwappu builds the infrastructure this memo inspects — including the gaps it names. That commercial and authorship interest is why the gaps are published rather than softened. No bridge operator, venue, or official-sector body named here reviewed the memo. Official-sector publications are cited as analytical lenses; nothing in this memo classifies Suwappu, HyperUnit, or HyperLiquid under any cited framework. This is research, not investment, legal, or prudential advice.*

![Deposit flow showing the fail-closed region gate, the /gen attestation check, the hard-minimum funding step, and the 2-of-3 MPC mint into the HyperCore account, with the enforced/not-enforced control boundary.](/research/hyperunit-deposit-flow.svg "The bot gates, attests, and watches. It does not custody, pin guardian keys, reconcile minted amounts, or withdraw.")
`;

const SUPPLY_BODY = `# The aggregate is not the portfolio: twelve months of a multichain stablecoin

*Empirical note. First published 10 December 2026; revised 11 December 2026 with the round-trip, half-life, entry-batch, churn, co-movement, multi-measure concentration, reconciliation, legacy-escrow and measurement-coverage analyses below. This study decomposes the released 17-leg USDT0 supply panel. It does not measure holders, velocity, redemption, or any USD mark, and it draws no inference about Tether's reserve portfolio. Not investment advice, not an audit, not an opinion on any issuer's solvency. The working paper in the replication bundle carries the detail; this is the read-out.*

The headline on a multichain stablecoin is usually one number. Over the twelve months to 25 July 2026, measured USDT0 supply rose 27.8%, from 2,642.5m to 3,378.3m token units, after peaking at 7,687.4m. Both figures are correct. Both describe one deployment.

Read the same series with the largest leg removed. It starts at 2,642.5m and ends at 2,643.4m. That is a change of +0.9m, or +0.035%, across 365 days, produced by 1,393m of gross movement across the other sixteen legs. The system did not grow. It rotated, and the rotation netted to nothing.

## Executive findings

1. **One leg is 99.9% of the net change.** Plasma rose 734.9m units; the whole 17-leg system rose 735.8m. Every other leg, added together, is +0.9m.
2. **The other sixteen legs moved 1,393m gross and returned to their starting value.** Excluding Plasma, supply goes 2,642.5m to 2,643.4m over 365 days: +0.035%, a gross-to-net ratio of roughly 1,500:1. The system is churning, not compounding.
3. **The year moved 15x more than its endpoints suggest.** Summing every 48-hour step gives 32,285.2m of path movement against 2,127.4m of endpoint movement. Across the sixteen non-Plasma legs the path is 11,945.6m for a net of +0.9m — a churn ratio near 12,900:1, not the 1,500:1 the endpoint table reports.
4. **The aggregate's dynamics are one leg.** Plasma's 48-hour changes explain 96.7% of the variance of the aggregate's 48-hour changes (correlation 0.983). Arbitrum and Polygon explain 2.5% each. Plasma's own variance is 100.0% of the aggregate's. The second moment of the index is a property of one deployment, not of seventeen.
5. **The peak was one deployment.** On 18 October 2025 the aggregate was 7,687.4m; Plasma alone was 5,337.3m of it, or 69.4%. The next-largest leg that day was Arbitrum at 12.7%. Before Plasma existed the same structural point held with a different name: Polygon was 52.9% of the aggregate on 10 September 2025.
6. **The new supply did not come out of the old chains.** In Plasma's 26-day ramp, incumbents fell 470m against a 5,349m increase, or 8.8%. The rise was new issuance, not migration, as far as this panel can see.
7. **New deployments decay quickly.** Eight of seventeen legs halved from their own peak; the median was 56 days. Plasma took 26 days.
8. **Concentration is not monotone.** HHI falls from 0.376 to 0.199 across the year (effective legs 2.66 to 5.03) but rises first to a maximum of **0.517 on 8 October 2025** — 1.93 effective legs, the least diversified observation in the panel — falling back to 0.513 by the supply peak ten days later. End-point reporting shows diversification; the path shows a squeeze.
9. **The squeeze was one deployment, not the system.** Excluding the largest leg, concentration is *monotone*: 0.376 → 0.326 → 0.247, effective legs 2.66 → 3.07 → 4.05. The October maximum only exists when the arriving deployment is counted inside the total it is dominating.
10. **The incumbent cohort changed leader while netting to zero.** The eight original legs fell 24.5% together, but Arbitrum went from 38.6% to 44.3% of that cohort and Polygon from 47.1% to 43.4%: leadership changed hands inside the cohort whose aggregate was flat.
11. **The published aggregate is 17 native legs, and it says so.** Adding the legacy escrows gives 2,885.8m to 3,593.4m, a 24.5% rise rather than 27.8%, with the legs at 91.6% and 94.0% of the combined total. Every share here uses the seventeen-leg denominator; the boundary is stated rather than assumed.
12. **A standing legacy layer is outside the seventeen legs.** Three bridge escrows hold 215.0m units at the end of the panel, 6.4% of the aggregate, down 11.6% over the year and **up 15.4% across the Plasma ramp**. Like the supply series, this layer does not show capital leaving the old bridges when new supply arrives.
13. **The legs do not co-move.** Across the 28 pairs of the eight original legs the mean 48-hour correlation is −0.005, and the covariance terms in the aggregate's variance sum to −4.0% rather than a positive number. There is no common flow visible here: the pools are independent. What is coupled is the index, not the chains.
14. **Two standard concentration measures disagree about the year.** HHI falls 47.2% (0.376 to 0.199) while Gini rises 6.4% (0.662 to 0.704), on the same legs, because HHI follows the largest leg down and Gini follows the tail splitting up. Both are right.
15. **Seventeen chains is a count, not a balance.** Eight of the seventeen legs sit below 1% of aggregate supply at the end of the panel and hold 3.0% between them. The count of live deployments rose from 8 to 17, but it takes six legs to carry 90% of supply at the end against three at the start; the tail's economic weight stayed in low single digits.

## The round trip

Table 1 — the same change, four ways.

| Series | Start | Peak (date) | End | Net | Peak to end |
|---|---|---|---|---|---|
| All 17 legs | 2,642.5m | 7,687.4m (18 Oct 25) | 3,378.3m | +27.8% | −56.1% |
| 8 legs live at start | 2,642.5m | 2,977.4m (19 Aug 25) | 1,996.4m | −24.5% | −32.9% |
| 9 legs first read later | 0.0m | 5,375.4m (8 Oct 25) | 1,382.0m | — | −74.3% |
| All legs except Plasma | 2,642.5m | 3,059.6m (9 Mar 26) | 2,643.4m | **+0.03%** | −13.6% |

The last row is the finding. Four columns of a stablecoin panel can each be individually correct and the aggregate still describe a single event.

![Two series on one axis: total measured supply, and the same series with its largest chain deployment removed. The dark line rises to 7,687m in October 2025 and returns to 3,378m. The orange line stays near its starting value for the whole panel.](/research/social/supply-decomposition.svg "Total supply and total supply excluding the largest leg. The excluded series starts at 2,642.5m and ends at 2,643.4m, a change of +0.035%, while moving 1,393m in gross terms across the remaining sixteen legs.")

## New supply, not migrated supply

The obvious objection: Plasma's ramp was funded by capital leaving the incumbent chains, so the aggregate is a reallocation and the ex-Plasma flatness is an accounting artifact.

The panel can test it. Plasma first prints a material reading on 12 September 2025 and peaks on 8 October. Inside that 26-day window Plasma adds 5,349m and the eight incumbent legs change by −470m combined, 8.8% of the ramp. The largest single incumbent move is Polygon at −581m. Total supply rises 175.7% in the same window.

Table 2 — the ramp window, 12 September to 8 October 2025.

| Series | Start | End | Change | As share of the 5,349m ramp |
|---|---|---|---|---|
| Plasma | 0.0m | 5,348.7m | +5,349m | 100% |
| Eight incumbent legs | 2,758.0m | 2,288.1m | −470m | 8.8% |
| Total measured supply | 2,780.0m | 7,663.6m | +4,884m | 91.3% |
| All legs except Plasma | 2,780.0m | 2,314.8m | −465m | 8.7% |

A migration story needs the second row to be close to minus the first. It is an order of magnitude short. Whatever funded Plasma, the panel says it was mostly not the incumbent legs' balances within this measurement window.

## Deployments decay

Every leg has a peak. Measuring the days from that peak to half of it gives a crude but consistent half-life, and it separates the deployments that held from the ones that did not.

![Horizontal bars showing days from each chain deployment's own peak to half of that peak, longest at the top. Eight legs crossed the threshold; a dashed line marks the 56-day median.](/research/social/supply-decay.svg "Every leg with a peak large enough to halve, measured from its own maximum to 50% of it. The nine that never halved are called out separately: six are right-censored and three genuinely held.")

Table 3 — days from each leg's own peak to 50% of that peak.

| Leg | Half-life | Retention at panel end |
|---|---|---|
| Berachain | 14 days | 32.2% |
| Plasma | 26 days | 13.7% |
| Unichain | 38 days | 4.5% |
| Mantle | 42 days | 54.1% |
| Rootstock | 70 days | 45.2% |
| Ink | 102 days | 26.6% |
| Flare | 174 days | 26.9% |
| HyperEVM | 246 days | 47.5% |
| **Median, 8 of 17 legs** | **56 days** | — |

Nine legs never halved, and they are not one group. Six peaked within the final month — four on the last observation itself — so their half-life has not been observed at all; these are right-censored, not stable. The other three had time: Arbitrum 346 days after its peak, Polygon 318, Optimism 116, and each still held above half (75.8%, 58.5%, 65.2%). Those three are genuinely slow-decaying deployments, and merging them with the censored six would have hidden both facts. Reporting a median across all seventeen legs would have looked tidier and been wrong.

The practical reading: a deployment's peak is not a level to underwrite. Eight of the seventeen legs lose half their own peak at some point, and among those the median is 56 days — so four of seventeen are down 50% within two months, and the fastest three (Berachain, Plasma, Unichain) inside six weeks. The other nine either had no time to decay or, in three cases, simply held.

## Concentration is a path, not a delta

Table 4 — HHI, effective legs (1/HHI), top-1 and top-3 share.

| Date | HHI | Effective legs | Top-1 share | Top-3 | Live legs |
|---|---|---|---|---|---|
| 26 Jul 25 | 0.376 | 2.66 | 47.1% (Polygon) | 90.7% | 8 |
| 8 Oct 25 | **0.517** | **1.93** | **69.8% (Plasma)** | 94.1% | 10 |
| 18 Oct 25 | 0.513 | 1.95 | 69.4% (Plasma) | 93.7% | 10 |
| 25 Jul 26 | 0.199 | 5.03 | 26.2% (Arbitrum) | 73.6% | 17 |

A year-end comparison reports HHI 0.376 to 0.199, a 47% fall: "the system diversified." The path went the other way first. Effective legs fell to 1.93 on 8 October 2025, the least diversified observation in the panel, and every end-point summary misses it because the maximum is interior. Note also that the concentration maximum and the supply maximum are ten days apart: the system was at its most concentrated as the ramp finished, and had already begun to unwind by the time supply peaked.

## Legs arrive in batches

First-nonzero dates are not spread evenly. Three legs (Conflux, Mantle, Optimism) print their first reading on the same 48-hour observation, 11 November 2025. Seven distinct entry dates produce the nine legs that arrive after the panel begins.

Table 5 — first nonzero reading, by date.

| Date | New legs | Names |
|---|---|---|
| 26 Jul 25 | 8 | Arbitrum, Berachain, Flare, HyperEVM, Ink, Polygon, Rootstock, Unichain |
| 6 Sep 25 | 1 | XLayer |
| 12 Sep 25 | 1 | Plasma |
| 11 Nov 25 | 3 | Conflux, Mantle, Optimism |
| 7 Feb 26 | 1 | Morph |
| 19 Mar 26 | 1 | Tempo |
| 21 Jul 26 | 1 | Monad |
| 25 Jul 26 | 1 | Stable |

A shared date is a deployment batch, not three chains independently attracting demand in the same 48 hours. It is consistent with issuer- or partner-side scheduling, and it matters for anyone reading chain-level growth as a demand signal: the arrival is an administrative event, and only the ramp afterwards is a market one.

## The path, not the endpoint

Peak-to-end is one pair of observations. Three path statistics say more about what the year was actually like.

**Drawdown.** Measured from a running high, the aggregate fell **−57.4%**; the same panel without Plasma fell **−26.1%**. The gap between those two numbers is the launch and unwind of one deployment, and it is the difference between a system in distress and a system that mostly went sideways.

**Step size.** Averaged over the 182 intervals, the aggregate moved **124.3m units every 48 hours** in absolute terms. The largest single 48-hour rise was +2,162.5m and the largest fall −1,584.2m. A monitor sampling this series would see billion-unit moves on a stable dollar, which is the aggregate restating one deployment rather than the system repricing.

**Persistence of the top slot.** The largest leg changed hands three times. Plasma held the top position in **101 of 183 observations** (55.2%), Arbitrum in 51 (27.9%) and Polygon in 31 (16.9%). A series whose leading term is a different entity at different dates is not describing one system across time.

## The churn between two dates

Table 1 reports 1,393m of gross movement across the sixteen non-Plasma legs. That is *endpoint* gross: the sum of each leg's |end − start|. It is a floor on what moved, because a leg that rises and falls back to its starting value contributes nothing to it and yet may have carried a billion units.

Summing the absolute change of every leg on every 48-hour step measures the path instead.

Table 6 — path movement against endpoint movement.

| Measure | All 17 legs | Excluding Plasma |
|---|---|---|
| Endpoint gross, \|end − start\| | 2,127.4m | 1,393m |
| Path gross, sum of \|48h change\| | 32,285.2m | 11,945.6m |
| Net change over the year | +735.8m | +0.9m |
| Path gross per unit of net | 43.9:1 | **12,866:1** |

The panel moved **32,285.2m units through the year** to finish 735.8m higher, so the path is 15.2x the endpoint figure. Plasma alone is 20,339.6m of it, or **63.0%**. Remove Plasma and the remaining sixteen legs churn **11,945.6m to net +0.928m** — a ratio of roughly **12,900:1**, an order of magnitude above the 1,500:1 the endpoint table reports. The endpoint number is not wrong; it is the minimum. A monitor comparing churn to a liquidity buffer needs the path.

| Leg | Path movement | Share of total |
|---|---|---|
| Plasma | 20,339.6m | 63.0% |
| Arbitrum | 3,157.5m | 9.8% |
| Polygon | 2,281.2m | 7.1% |
| Mantle | 1,875.2m | 5.8% |
| HyperEVM | 1,137.6m | 3.5% |

The same conclusion appears in the aggregate's dynamics. Regressing the 48-hour change in total supply on the 48-hour change in each leg, Plasma explains **96.7%** of the variance of the aggregate's changes (r = 0.983, slope 0.984). Arbitrum and Polygon explain **2.5%** each, Mantle 0.3%. The aggregate does not have seventeen degrees of freedom; on this panel it has about one. A covariance-based risk model fitted to total supply would be estimating Plasma's variance and calling it the system's.

## Concentration without the largest leg

HHI on the full panel is dominated by whichever deployment is biggest. Removing Plasma entirely asks a cleaner question: is the *rest* of the system diversifying?

| Date | HHI, all 17 legs | HHI, ex-Plasma | Effective legs, ex-Plasma |
|---|---|---|---|
| 26 Jul 25 | 0.376 | 0.376 | 2.66 |
| 8 Oct 25 | **0.517** | 0.332 | 3.01 |
| 25 Jul 26 | 0.199 | **0.247** | 4.05 |

![Two concentration paths over the panel. The navy line for all seventeen legs spikes to 0.517 in October and falls back; the orange line for the same panel excluding its largest deployment declines steadily and never spikes.](/research/social/supply-concentration-path.svg "HHI with and without the largest deployment. On the full panel the index rises to 0.517 mid-year before falling to 0.199; excluding the largest leg the same series runs 0.376 to 0.247 without an interior maximum.")

The path differs in an important way. On the full panel the peak is 0.517 on 8 October, so the system looks *most* concentrated mid-October. Excluding Plasma, the peak never happens: the remaining sixteen legs go from 0.376 to 0.332 to 0.247, monotonically less concentrated. **Both statements are true of the same data.** The October squeeze was not the system becoming concentrated; it was one deployment arriving on top of a system that was quietly diversifying underneath it.

That is the cleanest version of the paper's argument, and it needs the leg-level panel to see. A headline HHI computed on the aggregate cannot distinguish a system that concentrated from a system that gained a very large member.

## Seventeen pools, not one system

Everything so far has been about levels. The panel also says something about *coupling*, and it says the opposite of what the level story suggests.

Take the eight legs that exist from the first observation, so there is no zero-fill and no censoring, and correlate their 48-hour changes pairwise. Across all 28 pairs the mean correlation is **−0.005**. The most negative pair is Flare and Polygon at −0.31; the most positive is Berachain and Rootstock at +0.26. Nothing co-moves strongly, and on average nothing co-moves at all.

That resolves in the variance. Decomposing the variance of the aggregate's 48-hour change into the legs' own variances plus every covariance term:

| Component | Value | Share of aggregate variance |
|---|---|---|
| Aggregate 48h variance | 9.967e16 | 100% |
| Sum of the 17 legs' own variances | 1.037e17 | **104.0%** |
| All covariance terms | −4.035e15 | **−4.0%** |
| Plasma's own variance | 9.971e16 | **100.0%** |

If the legs shared a common flow, the covariance terms would be large and positive and the aggregate would be more volatile than the sum of its parts. They are −4.0%: the aggregate's variance is *very slightly less* than the sum of the individual variances, which is what independent processes do. The aggregate is a sum of seventeen nearly independent pools.

And then one of them is the whole thing. Plasma's own variance is **100.0% of the aggregate's** — the other sixteen legs' variances add up to 104% in total, but their covariances with each other and with Plasma cancel 4% of it. The aggregate's dispersion is one leg's dispersion plus noise that nets out.

This is the same finding as finding 4, from the other direction, and it sharpens the paper's claim. The chains are not coupled: there is no common flow to manage, no shared funding market visible at 48-hour resolution. What is coupled is the *index* — its level and its variance are both dominated by whichever deployment is largest at the time. Diversification of flow is real here. Diversification of the reported number is not.

## Two measures, opposite directions

The paper has argued that no single number describes this year. It can be put more sharply: two entirely standard numbers, computed on the same seventeen legs, disagree about whether the year was diversifying.

![Two indexed concentration series on one axis. The navy HHI line rises to 138 mid-year and falls to 53 by the end. The orange Gini line rises to 117 and ends at 106, above where it began.](/research/social/supply-index-disagreement.svg "HHI and Gini across the same legs, each indexed to 100 on 26 July 2025. HHI loses 47% over the year while Gini gains 6%.")

| Measure | 26 Jul 25 | Peak | 25 Jul 26 | Change |
|---|---|---|---|---|
| HHI, 17 legs | 0.376 | 0.517 (8 Oct 25) | 0.199 | **−47.2%** |
| Gini, live legs | 0.662 | 0.774 (20 Oct 25) | 0.704 | **+6.4%** |

Both are correct. HHI weights by size, so it follows the largest leg down when that leg shrinks; Gini weights by rank, so it rises when the tail splits into many small legs even though the top has fallen away. The panel did exactly both things at once. A reader given either number alone would draw the opposite conclusion about whether the system had become more or less concentrated, and neither reader would be making an error.

Note also that the two peaks are eight days apart — 8 October for HHI, 20 October for Gini — and both sit in the same window as the supply peak on 18 October. Three measures of concentration, three slightly different maxima, one event.

## The tail is a count, not a balance

"Seventeen chains" is a deployment count. As a description of where the money sits it is misleading at every date in the panel.

| Date | Legs under 1% of aggregate | Their share of supply |
|---|---|---|
| 26 Jul 25 | 2 | 0.1% |
| 18 Oct 25 | 4 | 1.5% |
| 25 Jul 26 | 8 | 3.0% |

A second cut gives the same answer in units a reader can count.

| Date | Live legs | Legs carrying 50% | Legs carrying 90% |
|---|---|---|---|
| 26 Jul 25 | 8 | 2 | 3 |
| 18 Oct 25 | 10 | 1 | 3 |
| 25 Jul 26 | 17 | 2 | 6 |

Live deployments more than doubled, from 8 to 17, and the number of legs needed to carry 90% of supply went from three to six. That is the entire diversification, and it is bought in the tail. By the end of the panel, eight of seventeen legs sit below 1% of aggregate supply and hold **3.0%** between them. The count of live deployments nearly doubled across the year while the tail's economic weight stayed in low single digits. Any claim that rests on "number of chains supported" is a statement about coverage of administrative reach, not about the distribution of balances.

## What a monitor should read

1. **Report the cohort split, not the aggregate.** "Supply grew 28%" and "the original chains shrank 24%" describe different systems, and the second one is the one that recurs.
2. **Report gross and net together, and report path gross, not endpoint gross.** 1,393m of endpoint gross against +0.9m net already says the system churned. The path figure is 11,945.6m against the same +0.9m, roughly 12,900:1, and 32,285.2m across all legs. Endpoint gross is a floor; a monitor sizing a buffer against the floor is sizing it against a number that cannot be reached in a normal month.
3. **Treat an interior concentration maximum as the headline, not the endpoint delta.** This panel's most concentrated observation is 8 October 2025 and 2.6x the end-point value.
4. **Do not extrapolate a launch ramp.** Eight of seventeen legs halved from their own peak, at a median of 56 days, and the two fastest lost half their balance inside six weeks. A ramp reading is a moment, not a level.
5. **Report concentration with and without the largest member.** The two readings disagree on direction, not just size. The full-panel path peaks mid-year; the ex-largest path is monotone. One number cannot tell a system that concentrated from a system that gained a very large member.
6. **Report at least two concentration measures, and say which one you mean.** HHI and Gini move in opposite directions on this panel over the same year: −47.2% against +6.4%. HHI answers "how big is the largest", Gini answers "how unequal is the spread", and a system can pass one test while failing the other.
7. **Test for co-movement before treating the aggregate as one risk object.** On this panel the legs' 48-hour correlations average −0.005 and the covariance terms are −4.0% of the aggregate's variance. Risk that does not co-move does not add; an aggregate variance figure that assumes otherwise overstates it, and one computed on the index attributes the largest leg's variance to the system.
8. **Count what sits outside the frame before quoting a share.** 215.0m units, 6.4% of the aggregate, sit in legacy bridge escrows the seventeen-leg series does not include. A coverage claim that ignores them overstates its own completeness, and a migration claim that ignores them repeats the analysis this section contradicts.
9. **Do not report chain count as distribution.** Eight of the seventeen legs hold 3.0% of supply between them at the end of the panel. "Live deployments" measures coverage of administrative reach; the tail share measures where the balance is.

## What the number includes, in someone else's terms

"Stablecoin supply" is not one measurement. Trackers differ on whether bridged representations and issuer treasuries are counted, and the differences are large enough to change a headline: Artemis subtracts bridged supply from chain totals, usdc.cool reports TokenSupply − Treasury − Banned as native and then Native + BridgedIn − BridgedOut as net, Allium publishes total, circulating and adjusted circulating supply with a per-deployment is_native flag, and DefiLlama shows Minted and Bridged In as separate columns on the same table. A figure is comparable only once its boundary is stated.

This panel is one issuer's **omnichain representation**. Its seventeen legs are native issuance for that instrument, and three legacy bridge escrows are recorded alongside without being part of them:

| Line | 26 Jul 25 | 25 Jul 26 |
|---|---|---|
| Sum of 17 native chain legs — **the aggregate used throughout this article** | 2,642.5m | 3,378.3m |
| Legacy bridge escrows — recorded, excluded | 243.3m | 215.0m |
| Sum of both | 2,885.8m | 3,593.4m |

The seventeen legs are **91.6%** of the combined opening total and **94.0%** of the closing one. Every share quoted above uses the seventeen-leg denominator. A reader who instead adds the legacy layer is comparing against a system 8.4 percentage points larger at the start of the panel, and the largest shift that creates is in the entrant's share, not in any conclusion.

### The definition record

Per-figure caveats scattered through a paper are hard to use. The same information as a record, in the form on-chain research generally expects:

| Field | This study |
|---|---|
| Metric | Supply by chain deployment, and its aggregate, in token units |
| Unit | Token units. **Not USD** — no price, peg or mark is applied anywhere. |
| Address set | 17 chain deployments of one omnichain stablecoin. No wallet-level data. |
| Entity model | None. No address clustering, no holder classes, no labels. |
| Time boundary | UTC timestamp, 48-hour cadence, 183 observations, 26 Jul 2025 – 25 Jul 2026. |
| Price source | None. A unit count inherits no price methodology. |
| Transformation | Summation across legs; shares, HHI, Gini, half-lives and gross movement computed from the leg series. **No smoothing** on any published figure. |
| Revision policy | The panel is fixed. A figure that changes is a defect in the replication code, not a data revision. |

Two of those rows carry most of the weight. **No smoothing** is deliberate: the whole argument rests on path behaviour — interior maxima, path-versus-endpoint churn, a variance decomposition — and every one of those would be dulled or destroyed by a moving average. **Token units, not USD** is the other: at a stable peg the two are near-identical, which is exactly why applying a price would add a dependency and buy nothing.

## What the panel does not record

Three things sit outside or inside the measurement frame, and each one changes how far a result travels.

**A legacy layer that is not in the seventeen legs.** The panel records three bridge escrow balances alongside the supply series, and they total **243.3m units at the start and 215.0m at the end** — 9.2% and 6.4% of the aggregate respectively. These are not part of the seventeen-leg supply figure. They are the older bridged representation, and they are the third independent series that can speak to the migration question.

| Escrow | Start | End |
|---|---|---|
| Optimism L1Bridge | 243.196m | 214.897m |
| Arbitrum L1Gateway | 0.140m | 0.139m |
| Polygon ERC20Pred | 0.000m | 0.000m |
| **Total** | **243.3m** | **215.0m** (−11.6%) |

If the omnichain representation were absorbing balances out of the old bridges, this layer should drain. Over the full year it fell 11.6% while the aggregate rose 27.8%. Across the 26-day Plasma ramp it **grew 15.4%**, from 198.0m to 228.5m, and it fell in only 35 of 182 intervals. It reached its low of 144.2m on 21 February 2026, four months after the ramp, and its high of 258.7m on 5 August 2025, before the ramp began. Nothing here drains when new supply arrives.

**Frozen reads are negligible.** Across 3,094 leg-intervals (17 legs × 182 transitions), only **17 readings (0.55%)** repeat a nonzero value from the previous observation, and 11 of those are Morph, a leg averaging 2.5m. A stale read on this panel is rare enough not to move any figure quoted above.

**One RPC episode, and it did not corrupt the series.** The chains_rpc_error flag is set on exactly **15 consecutive observations, 18 January to 15 February 2026** — a contiguous 28-day block. Three tests say the supply series survived it: the number of legs printing a balance is unchanged through the window, no leg goes to zero or freezes, and the mean absolute 48-hour change *inside* the window is 59.7m against 129.5m outside. That last number is the informative one: the episode coincided with a quieter stretch, not a broken one. A monitor that discarded the window would be discarding a real quiet month.

**The recorded live-chain count is never larger than what the panel can see.** The chains_live field — the collector's count of queried chains — exceeds the number of legs with a nonzero balance on 33 of 183 observations, by at most two, and is never below it. The direction matters: the metadata never claims a deployment the balance column contradicts.

None of this rescues the zero-fill caveat in the Limits — an archive-unreadable leg and an undeployed leg remain indistinguishable — but it does bound the other two channels. On this panel the measurement error is small enough that the results are a property of the system rather than of the collection.

## The leader changed inside the incumbents too

The ex-Plasma result — sixteen legs, 1,393m gross, +0.9m net — is compatible with a static internal split. It is not what happened. Inside the eight original legs, which fell 24.5% in total, shares moved enough to change the leader:

| Original leg | Start share | End share | Change |
|---|---|---|---|
| Arbitrum | 38.6% | **44.3%** | +5.7pp |
| Polygon | **47.1%** | 43.4% | −3.7pp |
| Unichain | 5.0% | 0.3% | −4.7pp |
| HyperEVM | 3.6% | 5.4% | +1.8pp |
| Berachain | 0.1% | 1.9% | +1.9pp |
| Flare | 2.7% | 1.2% | −1.6pp |
| Ink | 2.8% | 3.4% | +0.5pp |
| Rootstock | 0.1% | 0.1% | +0.0pp |

Arbitrum overtook Polygon. That is the top-slot change the persistence statistic counted, and it happened *within* the cohort that nets to zero, not only because of the entrant. A "flat" aggregate can conceal a change of leadership.

## Limits

- **Zero-fill.** The parent panel labels each cell ok, not-deployed, pre-history or rpc-error, but not-deployed is not confirmed by an eth_getCode check, so an archive-depth failure and a genuine non-deployment are indistinguishable. Historical supply is biased *down*, which inflates entrant contribution on the margin. Every "from zero" number here inherits that direction of bias.
- **Right-censoring.** Nine legs never halved inside the panel, and they are two different things. Six peaked within the final month (four on the last observation) and so are right-censored: their half-life is unobserved, not infinite. Three — Arbitrum, Polygon, Optimism — had 116–346 days after their peak and genuinely did not halve. The 56-day median is computed on the eight legs that did cross the threshold, so it describes decay where decay happened; it is not a rate that applies to every deployment, and it cannot speak for the six whose half-life the panel never saw.
- **Supply is not usage.** No holders, volume, or velocity column exists in this panel. An idle lockup and an active float are identical in this series.
- **Descriptive, not causal.** Issuer decisions place deployments and move backing; the data cannot separate market flow from operator action. The 8.8% figure bounds migration within this panel's measurement window; it does not prove no migration occurred, only that none is visible at the scale required.
- **48-hour cadence.** Two observations straddle the August 2025 backing migration. Intraday and same-day dynamics, including the batch that produces a first-nonzero date, are not resolved.
- **One asset, one year.** These are token units of one omnichain dollar across twelve months. The shape of the finding is a caution about cohort decomposition generally; it is not a law, and this asset's path is not a proxy for stablecoins as a class.

## Disclosures

Suwappu builds cross-chain execution infrastructure on several chains in this panel and holds operational stablecoin balances, including USDT and USDT0, incidental to running it, with no directional position informed by this analysis. No issuer or chain reviewed this note before publication. Nothing here is investment advice, a reserve attestation, an audit opinion, or a recommendation to buy, hold, or treat any asset as eligible settlement collateral.

## Replication

replication/code/supply_decomposition.py reads replication/data/usdt0_timeseries.csv and prints every figure above: the three-series decomposition, the round-trip gross-to-net ratio, per-leg half-lives with the censored legs separated from the ones that genuinely held, the ramp-window migration test, the entry batches, drawdown and 48-hour step size, top-leg persistence, concentration excluding the largest leg, the tail share and legs-to-threshold counts, the path-versus-endpoint churn with its variance decomposition, the pairwise co-movement matrix, HHI against Gini, within-cohort share shifts, the legacy escrow layer, the supply reconciliation and the measurement-coverage checks (frozen reads, the rpc-error episode, chains_live against deployed legs). Passing --write-data regenerates the tidy long panel and a machine-readable metrics record, and the verifier reconstructs the aggregate from the long file rather than trusting it. Passing --write-svg regenerates all four exhibits. Offline, no credentials.

replication/code/verify_supply_decomposition.py re-derives all 255 published figures by an independent route and exits non-zero on any disagreement, so no number can drift from the data it cites. Two figures were corrected with it before publication: the net change is 27.8%, not 27.9%, and three of the nine non-halving legs had ample time after their peak and genuinely held rather than being right-censored.`;

export const researchPosts: ResearchPost[] = [
    {
    slug: 'multichain-supply-decomposition',
    title: 'The aggregate is not the portfolio: twelve months of a multichain stablecoin',
    date: '2026-12-10',
    updated: '2026-12-11',
    category: 'Empirical test',
    kind: 'research',
    excerpt:
      'Total supply grew 27.8% over the year and fell 56.1% from its peak, and both numbers describe one deployment. Remove the largest of seventeen chain legs and the series starts and ends within 0.9m units of itself, after 1,393m of gross movement. Half the legs lose half their balance in a median of 56 days.',
    readMins: 11,
    status: 'published',
    paperPath: '/research/replication/papers/supply-decomposition.md',
    indexFigure: {
      src: '/research/social/supply-decomposition.svg',
      alt: 'Two series over twelve months: total measured supply rising to a 7,687m peak in October 2025, and the same series with its largest chain deployment removed, staying near its starting value throughout.',
      caption:
        'Total supply against total supply excluding the largest leg. The excluded series begins at 2,642.5m and ends at 2,643.4m: +0.035% across a year that moved 1,393m in gross terms.',
    },
    keywords: [
      'USDT0', 'multichain stablecoin', 'supply decomposition', 'chain cohorts',
      'stablecoin concentration', 'reserve monitoring', 'Herfindahl', 'onchain monitoring',
    ],
    body: SUPPLY_BODY,
  },
    {
    slug: 'erc8056-stock-split-interface-risk',
    title: 'A 10-for-1 stock split can leave your ERC-20 balance unchanged',
    date: '2026-08-07',
    category: 'Tokenized assets',
    kind: 'research',
    excerpt: 'Robinhood Stock Tokens expose a strange RWA edge: raw ERC-20 balance can stay fixed while share-equivalent units jump 10x. We audited nine open-source crypto codebases for canonical ERC-8056 markers and found none — an integration signal, not proof of broken wallets.',
    readMins: 9,
    status: 'published',
    paperPath: '/research/replication/papers/erc8056-stock-token-interface-risk.md',
    indexFigure: {
      src: '/research/social/erc8056-v1-split.svg',
      alt: 'Before and after a documented 10-for-1 split: raw ERC-20 balance stays at one while the UI multiplier rises from one to ten and share-equivalent units rise from one to ten.',
      caption: 'A corporate action can change the user-facing share quantity without touching the raw ERC-20 balance. The integration risk is semantic, not transactional.',
    },
    keywords: [
      'ERC-8056', 'EIP-8056', 'Robinhood Stock Tokens', 'Robinhood Chain',
      'tokenized equities', 'tokenized real-world assets', 'wallet integration',
      'stock split', 'uiMultiplier', 'Chainlink tokenized equity feeds',
    ],
    body: ERC8056_BODY,
  },
  {
    slug: 'omnichain-dollar-collateral',
    title: 'USDT0 backing reconciliation: separating protocol coverage from issuer risk',
    date: '2026-07-31',
    updated: '2026-08-06',
    category: 'Reserve risk',
    kind: 'research',
    excerpt: 'The documented USDT0 perimeter reconciles to 1.000298x against observed USDT backing at head. That is a protocol-accounting result — not evidence about Tether\'s underlying reserves, redemption capacity, or legal availability.',
    readMins: 13,
    status: 'published',
    evidence: {
      status: 'MEASURED',
      asOf: '2026-08-01',
      basis: 'Public chain state · code and data released',
      boundary: 'Protocol token-unit reconciliation; not an issuer reserve attestation.',
    },
    paperPath: '/research/replication/papers/usdt0-collateral-reconciliation.md',
    report: {
      path: '/research/reports/accounting-for-an-omnichain-dollar.pdf',
      title: 'Accounting for an Omnichain Dollar',
      subtitle: 'USDT0 token-unit backing, assurance perimeter, and bank-control implications.',
      date: '2026-08-06',
      pages: 9,
      metrics: [
        { value: '1.0003x', label: 'observed token-unit coverage' },
        { value: '~3bp', label: 'measured difference / not a cushion' },
        { value: '20', label: 'direct supply legs at head' },
      ],
    },
    indexFigure: {
      src: '/research/usdt0-corrected-series.svg',
      alt: 'Corrected measured USDT0 coverage series after the canonical Polygon predicate is included.',
      caption: 'The V2 shortfall disappears when the canonical Polygon backing account is included; the complete head snapshot separately reconciles to 1.0003x.',
    },
    keywords: [
      'omnichain stablecoin', 'USDT0', 'stablecoin backing reconciliation',
      'stablecoin issuer risk', 'cross-chain supply accounting', 'stablecoin settlement risk',
      'LayerZero OFT', 'lock and mint bridge', 'bank stablecoin diligence',
    ],
    body: USDT0_BODY,
  },
  {
    slug: 'pricing-cross-chain-latency',
    title: 'What is a minute of cross-chain execution worth? Pricing latency without confusing ETA for finality',
    date: '2026-08-08',
    category: 'Execution governance',
    kind: 'research',
    excerpt: 'At 3.65% SOFR, a 10bp speed concession equals 9.86 days of simple ACT/360 carry—not minutes. The paper turns that gap into a falsifiable calibration framework for cross-chain execution, while keeping provider ETA separate from settlement finality.',
    readMins: 18,
    status: 'published',
    evidence: {
      status: 'RESEARCH — SOURCE-VERIFIED',
      asOf: '2026-08-08',
      basis: 'Pinned router source + NY Fed rate benchmark · code/data released',
      boundary: 'Scenario calibration, not production TCA; realized latency value and finality remain unmeasured.',
    },
    paperPath: '/research/replication/papers/settlement-latency-value.md',
    heroArt: {
      src: '/research/cross-chain-latency-editorial.jpg',
      alt: 'A precision stopwatch feeds an amber ribbon across a navy ledger gap, through a translucent ETA marker and then a separate navy-and-brass finality gate before continuing into a long accordion of ivory paper leaves.',
      caption: 'Editorial illustration, not quantitative evidence: the translucent marker represents the provider-reported ETA/expected-arrival milestone; the separate sealed gate represents an independently defined finality endpoint. At 3.65% SOFR, the pinned 10bp policy ceiling equals 9.86 days of simple ACT/360 carry; the study’s reproducible calibration figure contains the quantitative evidence.',
    },
    indexFigure: {
      src: '/research/latency-carry.svg',
      alt: 'Log-scale chart comparing the 10bp routing-policy ceiling with simple SOFR financing carry for one to sixty minutes saved.',
      caption: 'At 3.65% SOFR, 10bp equals 9.86 days of simple ACT/360 carry. Minute-scale speed needs an economic justification beyond cash carry alone.',
    },
    keywords: [
      'cross-chain execution', 'routing latency', 'transaction cost analysis',
      'settlement finality', 'SOFR', 'execution policy', 'bridge routing',
      'treasury liquidity', 'latency economics',
    ],
    body: LATENCY_BODY,
  },
  {
    slug: 'points-programs-tullock-contests',
    title: 'Incentive budgets as market design: what survives after the model fails',
    date: '2026-07-26',
    updated: '2026-08-08',
    category: 'Model risk',
    kind: 'research',
    excerpt: 'Treat the reward pool as a budget-allocation mechanism. The active-set forecast failed; what remains is narrower but useful: a conditional view of cost capture, identity-splitting incentives, and why solver verification is not model validation.',
    readMins: 14,
    status: 'published',
    evidence: {
      status: 'MODEL — CHALLENGED',
      asOf: '2026-08-08',
      basis: 'Exact equilibrium + seeded Monte Carlo · field test released',
      boundary: 'Retained for conditional mechanism analysis; rejected for wallet-level allocation forecasting.',
    },
    paperPath: '/research/replication/papers/points-tullock-contests.md',
    indexFigure: {
      src: '/research/points-participation.svg',
      alt: 'Model output showing the active set shrinking as assumed cost dispersion increases across simulated economies.',
      caption: 'Implementation can be correct while the intended model use is wrong. This active-set output is retained as a scenario benchmark after failing wallet-level outcome analysis.',
    },
    keywords: [
      'points program design', 'airdrop farming', 'Tullock contest',
      'token distribution', 'sybil resistance', 'rent seeking',
      'incentive program design', 'crypto airdrop economics', 'model risk',
      'reward program economics',
    ],
    body: POINTS_BODY,
  },
  {
    slug: 'airdrop-concentration',
    title: 'When a mathematically correct model is wrong: an allocation-model validation case study',
    date: '2026-07-31',
    updated: '2026-08-08',
    category: 'Model validation',
    kind: 'research',
    excerpt: 'The solver passed; the forecast failed. HYPE and EIGEN reject the model’s wallet-level active-set prediction, turning this into a case study in outcomes analysis, use limitation, data lineage, and the gap between wallets and beneficial owners.',
    readMins: 13,
    evidence: {
      status: 'MEASURED',
      asOf: '2026-08-01',
      basis: '329,947 primary recipient wallets · code and data released',
      boundary: 'Wallet-level outcomes; beneficial owners and causal mechanism unresolved.',
    },
    paperPath: '/research/replication/papers/airdrop-concentration.md',
    indexFigure: {
      src: '/research/airdrop-lorenz.svg',
      alt: 'Lorenz curves comparing observed HYPE and bonus-adjusted EIGEN wallet allocations with the Tullock-model allocation shape.',
      caption: 'Outcome analysis rejects the tiny active-set shape. The measured vectors remain highly unequal, while wallet-to-beneficial-owner resolution remains a separate control problem.',
    },
    keywords: [
      'airdrop concentration', 'airdrop allocation data', 'Hyperliquid HYPE airdrop',
      'EigenLayer EIGEN airdrop', 'Tullock contest empirics', 'points program design',
      'token distribution Gini', 'airdrop farming', 'model validation', 'outcomes analysis',
    ],
    status: 'published',
    body: AIRDROP_BODY,
  },
  {
    slug: 'tempo-fee-payer-0x76',
    title: 'The fee payer as a treasury control surface: sponsored execution on Tempo',
    date: '2026-07-31',
    updated: '2026-08-08',
    category: 'Payments control',
    kind: 'engineering',
    excerpt: 'Fee sponsorship is more than “gasless” UX: it separates asset authority from network-fee liability and can turn fee funding into a central treasury function. The current implementation proves the primitive but not yet ledger-grade budget control.',
    readMins: 11,
    status: 'published',
    evidence: {
      status: 'SOURCE-VERIFIED',
      asOf: '2026-08-08',
      basis: 'Current main + Tempo primary specifications',
      boundary: 'Implementation verified; production enablement and realized fee control unverified.',
    },
    indexFigure: {
      src: '/research/tempo-fee-payer-control.svg',
      alt: 'Control map showing Tempo sender asset authority separated from sponsor network-fee authority in one transaction.',
      caption: 'The fee payer is a separate treasury authority, not “free gas.” Implementation is source-verified; production enablement and receipt-reconciled hard budgets remain unverified.',
    },
    keywords: [
      'Tempo blockchain', 'fee sponsorship', 'stablecoin network fees',
      'treasury controls', 'type 0x76', 'sponsored transactions',
      'payments operations',
    ],
    body: TEMPO_BODY,
  },
  {
    slug: 'best-price-routing',
    title: 'A router is an execution policy: price, evidence quality, and the TCA gap',
    date: '2026-07-31',
    updated: '2026-08-08',
    category: 'Execution governance',
    kind: 'engineering',
    excerpt: 'The integration count is inventory; the real product is the decision policy. Current routing changes objective with evidence quality and prices time only narrowly, while realized TCA, failure cost, finality, and route-risk calibration remain open.',
    readMins: 12,
    status: 'published',
    evidence: {
      status: 'SOURCE-VERIFIED',
      asOf: '2026-08-08',
      basis: 'Current main + primary execution/control sources',
      boundary: 'Quote-selection policy verified; realized TCA and best-execution outcome unproven.',
    },
    indexFigure: {
      src: '/research/routing-decision-waterfall.svg',
      alt: 'Decision waterfall for quote routing, from the returned comparison set through evidence-quality gates and the final cross-chain tiebreak.',
      caption: 'The integration roster is inventory; the router is the policy. Evidence quality determines whether the current engine may rank net of gas or must fall back to gross output.',
    },
    keywords: [
      'DEX routing', 'cross-chain routing', 'transaction cost analysis',
      'execution policy', 'best execution', 'quote aggregation',
      'routing governance',
    ],
    body: ROUTING_BODY,
  },
  {
    slug: 'hyperliquid-egress',
    title: 'Building HyperLiquid into a bot: HyperUnit, region gating, and egress',
    date: '2026-10-12',
    category: 'Architecture',
    kind: 'engineering',
    excerpt: 'What happens when the region is unknown? One codebase answers twice — fail-open for derivatives, fail-closed for HyperUnit — plus a signature count that is not an authentication and a one-way door with no bot-mediated withdrawal. Three lessons for the oversight reader.',
    readMins: 12,
    status: 'published',
    evidence: {
      status: 'SOURCE-VERIFIED',
      asOf: '2026-10-12',
      basis: 'Current main source (bot/services, bot/handlers, api-ts middleware)',
      boundary: 'Implementation verified; production provisioning, relayer funding, and on-chain confirmation of VERIFY-marked constants unverified.',
    },
    indexFigure: {
      src: '/research/hyperunit-deposit-flow.svg',
      alt: 'Deposit flow showing the fail-closed region gate, the /gen attestation check, the hard-minimum funding step, and the 2-of-3 MPC mint into the HyperCore account.',
      caption: 'The bot gates, attests, and watches. It does not custody, pin guardian keys, reconcile minted amounts, or withdraw.',
    },
    keywords: [
      'HyperLiquid', 'HyperUnit', 'native deposits', 'MPC bridge',
      'region gating', 'geo-compliance', 'fail-closed', 'fail-open',
      'HyperCore', 'CCTP', 'settlement finality', 'third-party risk',
      'PFMI',
    ],
    body: HYPERUNIT_BODY,
  },
  {
    kind: 'engineering' as const,
    slug: 'kms-key-management',
    title: 'Managing hot-wallet keys: KMS envelope encryption and migrating off Fernet',
    date: '',
    category: 'Security',
    excerpt: 'How managed-wallet keys are encrypted at rest with kms_aesgcm_v2, and what it took to migrate legacy records without downtime.',
    status: 'planned',
  },
  {
    kind: 'engineering' as const,
    slug: 'mcp-for-swaps',
    title: 'An MCP server for cross-chain swaps: a safe DeFi tool for agents',
    date: '',
    category: 'Agents',
    excerpt: 'The design of an agent-facing swap surface — tool shape, quote/settlement contract, and the policy guardrails that keep autonomous execution in bounds.',
    status: 'planned',
  },
  {
    kind: 'research' as const,
    slug: 'route-benchmarks',
    title: 'Measured dispersion in production quote races',
    date: '',
    category: 'Benchmarks',
    excerpt: 'The Python engine logs returned multi-provider quote sets and the agent/web path samples alternative LI.FI routes. A publishable benchmark still requires those decision records to be joined to realized fills, gas, failures, and finality on a common basis.',
    status: 'planned',
  },
];

export const publishedPosts = researchPosts.filter((p) => p.status === 'published');
export const plannedPosts = researchPosts.filter((p) => p.status === 'planned');
export function getPost(slug: string) {
  return researchPosts.find((p) => p.slug === slug && p.status === 'published');
}
