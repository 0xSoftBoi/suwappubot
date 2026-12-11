# Marketing research v3 — competitive landscape, Nov–Dec 2026

Evidence gathered 10 Dec 2026. Sources at the bottom. This document corrects four assumptions from
`marketing-plan.md` v2 that the research does not support. Read the corrections first.

---

## 0. Four corrections to v2

**1. `/llms.txt`, `/compare` and `/for-agents` already exist and are good.**
`showcase/public/llms.txt` is unusually strong: it states the execution ladder, that `execute_swap`
never signs, that A2A has no execution method, and that the agent API fee is route-specific. It also
tells agents not to hardcode chains. v2's advice to "build a machine-readable manifest" was written
before reading it. **Do not rebuild. Promote it** — it is a differentiator nobody else ships.

**2. The safety framing is becoming category convention, so the stance is no longer the moat.**
Two independent comparison sites already open with the same question we use as our hook:
- TraderSpy (Aug 2026): *"do you want the agent to see your money, or to move it?"*
- Trigr (Sep 2026): *"the safer setup keeps those jobs in separate sessions and lets a deterministic
  agent, not a chat, do the live trading."*

The stance is table stakes by late 2026. What is still unowned is the **mechanism published per
tool**: five named levels, a status matrix that ages, and a tool called `execute_swap` that we admit
is Level 3. The artifact is the moat, not the opinion. That is why `/ladder` leads the campaign.

**3. x402 is plumbing, not a growth channel.**
Numbers from December 2026: ~46,700 paid endpoints listed in the x402 Bazaar, 4–6M payments/month,
~$1.63M value across 13.4M payments in November, and 80% of endpoints paid by a single wallet (the
builder testing itself). 57% of paid calls are onchain/crypto data. 87% of payments are worth
$0.0001–$0.10. Suwappu's pay-per-call support is a real convenience for an agent with no account —
keep it in listings as a checkbox — but a launch narrative built on x402 volume would be building on
a number that is mostly self-testing. Do not lead with it.

**4. The execution rails we compete with are single-venue and custodial. The cross-chain gap is real.**
The 2026 "execution MCP" set is Coinbase for Agents (launched 11 Jun 2026, funds sit with Coinbase),
OKX Agent Trade Kit (160+ tools, custodial exchange account), Alpaca (65 tools, brokerage), ccxt-mcp
(104 exchanges, bring your own keys, one exchange at a time), Bybit, Bitget. Nobody in that list is a
multi-venue router across chains for an agent. That is our actual whitespace — and it is a *routing*
claim, which we can prove with a quote ticket, not a marketing claim.

---

## 0.5 GitHub check (added 10 Dec 2026) — my clone was 7 weeks stale

Everything above was researched against a local clone at `99161598` (20 Oct 2026).
`git fetch` shows **origin/main is 311 commits ahead**. The competitive analysis still holds; the
product inventory below does not. What the stale tree hid:

**New surfaces since the clone:** WhatsApp is a full trading channel (`bot/services/whatsapp_flows/`
has `swap_flow.py`, `orders_flow.py`, `copy_flow.py`, `perps_flow.py`, `predict_flow.py`, `snipe_flow.py`).
**Discord is alerts only** (`bot/services/discord_alerts.py` — no trading). New public routes on
`showcase`: `/start`, `/solutions`, `/solve`, `/status`, `/brand`, `/arbiter`, `/architecture`,
`/government`, `21 deep product pages` (#1138, #1142). **Suwappu Bank** — a stablecoin neobank inside
the Mini App and the bot — shipped (#1150, #1151, #1154, #1159). `app.suwappu.bot` is dead by design
(#1156); never link it.

**Two public-claim defects, both cheap to fix and both load-bearing for the honesty position:**

1. **The GitHub repo description is wrong.** It reads *"swap tokens across 14 chains via Telegram,
   WhatsApp, Discord"*. Every other surface — `stats.generated.json`, `llms.txt` (regenerated
   21 Nov), README badges, the live site — says **45 platform chains / 18 Agent API chains / 21
   venues**. Discord is alerts-only, so listing it as a swap venue overstates. This string is the
   search snippet, the social preview and the first line a developer reads. **Highest ROI fix in
   this document.**
2. `gitbook/api-reference/wallets.md` — the session-key audit (F7) already flags overstated claims
   there. Same category of defect, same fix.

**And one trap: do not market chain-enforced session keys yet.**
PR #1155 added agent-wallet session keys (EIP-7702 + MetaMask Delegation Framework: per-tx cap,
per-day cap, 30-day expiry, owner-only revoke, enforced by the chain rather than by our API). It is
the strongest sentence in the repo — *"limits the chain enforces, not limits our API code"* — and it
is **off by default and not yet safe to claim**. `docs/audits/session-keys-security.md` leaves open:
F1 (the agent API key sets and removes its own caps, so a stolen key raises its own limits), F3
CRITICAL (api-ts holds raw-hash Turnkey signing, which makes chain caveats moot under process
compromise), F4 partially open (no minimum output and no call-count limit until expiry). Marketing a
chain-enforced limit while the key that spends can also edit the limit is precisely the failure this
plan's claim discipline exists to prevent. Revisit when F1 and F3 close.

**What is safe to market from the same batch:** the Bank's approval model — a browser session can
view and prepare but *cannot move money*, every money action is approved inside Telegram, default
deny (#1159). That is shipped behaviour, and it is the "mandate, not keys" story with real machinery
behind it.

**Reality check on the audience:** 4 stars, 5 forks, no releases. There is no organic GitHub
audience to activate; every channel in §6 must be outbound.

---

## 1. The competitive map, as buyers see it

Every comparison page in the category sorts vendors into these buckets. We should use their buckets
rather than invent our own, because that is how the search happens.

| Bucket | Who occupies it | Their weakness we attack |
|---|---|---|
| **Market data** | CoinGecko, CoinMarketCap, CoinPaprika, DexPaprika, Birdeye, CCXT public | No execution at all; commodity, price-pressured |
| **Analytics / signals** | Nansen, altFINS, Glassnode, Dune, Santiment, CryptoRank | Read-only opinions; no settlement |
| **Execution rails (single venue)** | Coinbase for Agents, OKX Agent Trade Kit, Alpaca, Bybit, ccxt-mcp | One venue, one chain family, often custodial |
| **Validation layers** | Trigr, Coinrule | Stop at paper; no real settlement |
| **Consumer bots** | BullX, Photon, Banana Gun, Maestro, Trojan, Axiom, GMGN | No API/MCP, no org controls, no cross-chain routing transparency |
| **Cross-chain infra** | LI.FI, 0x, 1inch, Jupiter, CoW, Across, CCTP | Infrastructure, not a product; no agent surface, no org policy |

**Where we sit:** the only row that is *cross-chain routing × agent-native surface × published
authority ladder*. Every column of that intersection is currently empty in the comparison charts
people actually read.

Our comparison table has to survive the obvious rebuttal: *"ccxt-mcp covers 104 exchanges."* Answer:
those are 104 order books, not 45 chains of onchain liquidity; they cannot move USDC on Base to a
Solana token in one intent, and none of them publish an authority level per tool.

## 2. Distribution: what the registry research actually says

- **Official MCP Registry** (`registry.modelcontextprotocol.io`) is the canonical machine-readable
  feed; downstream directories consume it. Reverse-DNS name proves publisher control. Publishing
  `server.json` here is the single highest-leverage listing action. A copy already exists at
  `packages/openclaw/server.json` — confirm it is the authoritative one and that it is submitted.
- **Glama** — largest index (~115–120k servers), letter grades for licence/quality/maintenance.
  Our Apache-2.0 licence and CI badges are exactly what those grades reward.
- **PulseMCP** — labels official vs community; **submissions were paused** for ingestion rework as of
  Nov 2026. Don't plan around it this quarter.
- **Smithery** — its connection layer (API, Connect, CLI, proxy URLs) **stopped 31 Oct 2026** and it
  is now part of Arcade. Treat as a directory listing only, not a hosting path.
- **Cline marketplace and Docker MCP Catalog are the only registries that count real installs**
  (1.47M installs across 199 servers; Playwright image 2.77M pulls). They are small but their numbers
  are honest. A Docker-signed image is a trust signal this audience reads.
- **ERC-8004** agent registries: ~2.2M agents registered. A second discovery surface for
  agent-to-agent, worth one listing once identity work is ready.

**Order of operations:** official registry → Glama → Docker catalog → Cline → mcp.so → skip Smithery
hosting and PulseMCP until they unblock.

## 3. What the comparisons get right about us (copy their framing)

TraderSpy's five buckets — market data, analytics, onchain intelligence, derivatives, execution —
is the mental model buyers arrive with. Our `/ladder` page should cross-link to `/compare` and speak
that language, because "execution" is the bucket where we are strongest and the bucket where the
incumbents are weakest and fewest.

Also note what they say about the category's failure mode: *"No single server covers all five well.
The ones that claim to are usually thin in three of them."* Our homepage currently claims a lot
(swaps, perps, predictions, lending, copy, sniping, predictions, autopilot). **Pick two claims for the
main page — cross-chain execution and the authority ladder — and move the rest to `/products`.**
Breadth reads as thin in this market; depth reads as real.

## 4. Risks the research surfaced

1. **"Agent trading" is a crowded narrative with a trust problem.** Every incumbent comparison leads
   with safety concerns. Our advantage is verifiable artifacts (quote ticket, status matrix, unsigned
   default), so any campaign that drifts to "our AI trades for you" throws it away.
2. **Regulatory surface**: prediction markets (Polymarket) and perps (HyperLiquid) attract
   jurisdiction restrictions. Every asset using `/predict` or perps carries a geo note.
3. **Claim decay**: the chain/venue counts move. Anything citing 45/21/18 must be regenerated from
   `showcase/src/data/stats.generated.json` or dropped. Marketing copy that hardcodes a count and
   drifts is how the "honest about status" position dies.
4. **x402 optimism** (see §0.3). Keep it as a feature line, not a headline.

## 5. What this changes in the plan

- Campaign lead asset: `/ladder` (built — `artifacts/marketing/ladder/`), not a blog series.
- `/llms.txt` moves from "build" to "promote"; it is already better than most competitors'.
- Registry effort reordered; Smithery and PulseMCP removed from the critical path.
- Homepage narrowed to two claims; breadth moved to `/products`.
- Comparison content uses the five-bucket buyer vocabulary instead of our internal product taxonomy.
- Activation metric unchanged: keys reaching Level 2 (simulate) in 7 days.

---

## Sources

- Suwappu repo at `99161598`, plus `origin/main` fetched 10 Dec 2026 (`showcase/src/data/stats.generated.json`,
  `showcase/public/llms.txt`, `docs/audits/session-keys-security.md`, PRs #1138, #1142, #1150–#1159):
  `README.md`, `docs/product-status.md`, `docs/agent-clients.md`,
  `docs/distribution/registry-listings.md`, `packages/design-tokens/src/tokens.ts`
- TraderSpy, "Best MCP for Crypto Trading in 2026: 12 Servers Compared" (15 Aug 2026)
- CCXT, "Top 5 MCP servers for crypto trading, tested side by side" (15 Nov 2026)
- Trigr, "Best MCP Server for Trading: Execution vs Validation" (29 Sep 2026)
- Aperiodic, "Crypto MCP Servers Compared: 17 Market Data Servers" (28 Nov 2026)
- Anchor Terminal, "x402 in AI tools: the sellers got there first" (7 Dec 2026)
- ChainReport agent-economy tracker (accessed 10 Dec 2026)
- Chainalysis, "Agentic Payments Cross the Threshold" (3 Jun 2026)
- hedwigai, "MCP Registries Compared" (12 Nov 2026); PopMCP directory comparison (5 Oct 2026);
  The MCP Census registry comparison (4 Nov 2026)
