# Arbiter: other ideas (3-lens research synthesis, 2026-11-06)

Three researcher passes: non-crypto buyers, where crypto money moves, TEE builders / NEAR hackathon. Evidence is thin everywhere. No pricing or willingness-to-pay data was found for ANY idea. Treat every "who pays" line as reasoning.

## Ranked ideas

| # | Idea | Fit with current code | Evidence of demand | Cheapest test |
|---|---|---|---|---|
| 1 | **Attested dispute resolution for NEAR Agent Market jobs** (replace its AI dispute agent with a signed, hash-pinned verdict) | Reuses `http_json_v1` + contract. No new rubric. | Market exists with escrow + AI dispute agent; no TEE verification found in it (near.ai blog). Hackathon-relevant. | Settle one real/mock market.near.ai job, incl. a fail+refund path, before Nov 14 |
| 2 | **Milestone payouts for DAOs / grant programs** ("release tag exists", "contract verified", "docs page contains X") | Fits the 4 checks exactly. | None found. Incumbent is a manual committee. | DM 30 small grant programs, pre-check one real milestone free. Kill: <3 replies, or their real milestones need logins/subjective judgment |
| 3 | **Verified Receipts** (signed proof of Hyperliquid fills / PnL claims) | NEEDS a new rubric: `http_json_v1` has no aggregation (sum/win-rate over an array). Not "no new code". | Perps/prediction markets are where fees are (HL ~$65-71M 30d revenue; prediction-market US volume ~$120B Oct 2026, volume only). No evidence anyone pays for verification. | `/verify <hl_address> <claim>` for 20-30 KOLs. Kill: <15 requesters or <5 public shares by day 14 |

## Killed (and why)
Parametric insurance (paid auth'd data feeds, needs capital pool, Chainlink/Etherisc incumbents), compliance timestamps (Wayback/RFC 3161), domain/NFT escrow (auth'd fetches), freelance disputes (subjective), ad/affiliate verification (private dashboards), SLA credits (one fetch is not monthly uptime), OSS bounties (Algora/Gitcoin, thin TEE value), launchpad claim checks (free scanners), prediction-market resolver (entrenched UMA/Kalshi; Suwappu no edge).

## Cautions on #3 (my own review of the researcher's pitch)
- Public HL fills/PnL are already visible on-chain and the HL leaderboard; earlier internal research rated copy-trading PnL attestation "mostly vapor on Hyperliquid".
- Suwappu's real edge (own route snapshots, TCA/markout) is NOT publicly fetchable, so the enclave cannot attest it. It would be "witnessed by Suwappu", not attested, and must be labelled that way.
- Needs both-stack checking (Python bot + api-ts) for the bot command.

## Honest-pitch items for the hackathon
- TEE.fail (DDR5 interposition) breaks TDX/SEV-SNP attestation keys: disclose, and keep escrow caps low.
- Shade-agent-style enclave-held accounts can be lost if the enclave goes down: Arbiter holds no unrecoverable keys.
- Hackathon facts (Nov 1-14, $250k NEAR, 13 tracks) are from news sites only; judging rubric not found. UNVERIFIED.

## Funding leads (none confirmed open)
Hackathon pool (closes Nov 14); NEAR Protocol Rewards (status unknown); NEAR AI Agent Fund (investment, not grant); EigenCloud verifiable-agent contests (ran Feb/Mar 2026). Ask in NEAR dev Telegram.

## Recommended sequence
1. Before Nov 14: idea #1 as the demo (market-style job, fail+refund path, tamper-evidence panel, 90s video). Live playground already shipped (cf0509fe).
2. After Nov 14, in parallel and cheap: idea #2 outreach (DMs only) and idea #3 as a 2-week KOL experiment. Pick whichever shows real pull first.
3. If neither shows pull in 4 weeks: stop treating verification as a product; keep it inside the agent control plane.

## Gaps
No fee numbers for launchpads, intents, stablecoin payments, bots, RWA. DefiLlama category table was truncated. No pricing evidence for any verification service.
