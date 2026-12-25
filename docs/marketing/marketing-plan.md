# Suwappu — marketing plan v2

> **Read `docs/marketing/research-v3.md` first.** It corrects four assumptions in this file:
> `/llms.txt` and `/compare` already exist and are strong; the safety *stance* became category
> convention in 2026 so the published ladder is the moat, not the opinion; x402 is plumbing, not a
> growth channel; and the registry order changes (Smithery's connection layer shut down 31 Oct 2026,
> PulseMCP submissions are paused). The copy, claim discipline and metric sections below still stand.

Supersedes v1 (deleted: it was a generic funnel template that would have produced 40 clips nobody
watches). Facts below are from `README.md`, `docs/product-status.md`, `docs/agent-clients.md` and
`showcase/src/data/stats.generated.json` at `99161598`. Verify numbers before publishing; the
generated stats file is the only allowed source.

---

## 1. The wedge

Every competitor sells the same thing: *trade anything, anywhere, fast.* That category is saturated,
the claims are unverifiable, and the audience has been burned by exactly those claims.

We have one asset nobody can copy without hurting themselves: **we publish what our tools are not
allowed to do.**

The execution ladder (0 discover → 1 quote → 2 simulate → 3 prepare unsigned → 4 managed) is
shipping product, documented per surface, with an explicit note that our MCP tool literally named
`execute_swap` is **Level 3 and does not move funds**. That is the most trust-generating sentence in
the entire crypto-agent market, and it is already true.

**So the position is not "cross-chain trading". It is:**

> **Suwappu is the execution layer that tells you exactly which calls can move your money.**

Category we are creating: **agent execution safety** — not "AI trading bot", not "DEX aggregator".

Why this wins:
- It reframes our weakness (we are small, unknown) as the reason to trust us.
- It is the exact question a builder types into a search bar before wiring an LLM to a wallet:
  *"how do I give my agent trading access without giving it keys"*. Nobody owns that answer.
- Competitors who adopt the framing validate us; the ones who don't look evasive.
- It converts on the deepest-intent audience, where CAC is near zero.

Positioning sentence (pick one per surface, never mix):
1. **Give your agent a trading desk. Not your keys.** (builders)
2. **Quote 21 venues. Sign nothing you didn't approve.** (traders)
3. **Level 3 means Level 3.** (insider line; use in threads, docs, stickers)

## 2. Coined vocabulary (use these words, they are the brand)

| Term | Meaning | Where it appears |
|---|---|---|
| **Execution ladder** | Levels 0–4 of authority, published per surface | docs, hero, pitch |
| **Unsigned by default** | Level 3 returns a tx; the caller signs | SDK/MCP copy |
| **Mandate, not keys** | Spend policies + approvals + audit for agents | Agent Desk, Enterprise |
| **Show the route** | We display which venue won, not just the price | ticket, bot, threads |
| **Blast radius** | What an agent can do if it goes wrong — a config value, not a hope | security content |

Write "execution layer" and "unsigned" until the team is sick of them. Vocabulary compounding is the
cheapest brand equity available and it is already half-built into the docs.

---

## 3. The four proof assets (build these before any promotion)

1. **`/ladder`** — public capability ladder. A table of every surface × level, with ✓/✗, and a
   column titled *"can move funds?"*. Generated from `docs/product-status.md`, not hand-written.
   This is the single most linkable page we will ever ship. Every thread links here.
2. **`/llms.txt` + machine-readable capability manifest** — because in 2026 our real competition for
   attention is an LLM suggesting a tool. Publish what we support *and what we don't* in text/plain
   at the root so agents recommend us accurately. Costs an afternoon, compounds forever, nobody in
   the category has done it.
3. **The execution ticket, as a shareable card** — the homepage ticket (intent → route → simulate →
   authorize, with the winning venue named) rendered as an OG image with a permalink per quote.
   This is the only screenshot in crypto trading that is impossible to fake, because it names a
   venue and a route.
4. **`/status` block in the footer** — uptime, last deploy, latest changelog entry. We already have
   all three. Showing them is free credibility.

Rule: **no campaign until /ladder and /llms.txt are live.** Marketing a trust position without
shipping the trust artifact is worse than not doing it.

---

## 4. Claim discipline (the thing v1 got wrong)

Every public number must come from a file we can point at, and must carry its own caveat in the same
breath. Approved forms:

- ✅ "45 platform chains, 18 on the Agent API, 21 routing integrations — platform totals, not a claim
  that every route races every provider."
- ❌ "Best price across 45 chains." (unverifiable, and false at the edge)
- ❌ "Cheapest fees." (1.0% → 0.1% by tier; others quote 0; we lose that fight and it's not our pitch)
- ✅ "0.1% on Enterprise, 1.0% on Free — we show the arithmetic instead of the word 'cheap'."
- ❌ Any traction, volume, user count, or partner logo not backed by a checkable artifact.

The About page already promises "no certifications we have not earned, no traction we cannot back
up". Marketing either holds that line or destroys the position it is built on. If a growth idea needs
a fake number, the idea is wrong.

---

## 5. Copy, ready to ship

**Pinned post**
> We split execution into five levels: discover, quote, simulate, prepare, execute.
> Only level 4 can move your money. Most agent tools blur all five into one button.
> Ours is published, per surface, including the tools that look dangerous and aren't.
> → suwappu.bot/ladder

**Thread — builders (7 posts)**
1. Every "agent trading API" has the same flaw: the endpoint that quotes is the endpoint that can
   empty the wallet. You find out which one you called after the fact.
2. We split it into levels. 0 discover. 1 quote. 2 simulate. 3 prepare an unsigned tx. 4 managed
   execution. The level *is* the permission.
3. Level 0–2 are read-only. Your agent can be brilliant and broke at the same time.
4. Level 3 hands back an unsigned transaction. The caller signs. We call this unsigned by default.
5. Our MCP tool is named `execute_swap`. It is Level 3. It does not move funds. We kept the name and
   wrote the truth in the docs instead of renaming it into a better story.
6. Level 4 exists — separate endpoint, separate auth, spend policy, approvals, audit log. Turn it on
   when the value at risk justifies it, not because a demo looked good.
7. Start at level 0. `POST /v1/agent/register`, then `GET /v1/agent/chains`. Discover at runtime, do
   not hardcode a chain count. Docs: suwappu.bot/ladder

**Thread — traders (5 posts)**
1. A swap quote that doesn't tell you which venue won is a number you're asked to believe. Ours names
   the venue and shows the route before you sign.
2. 21 routing integrations, chain-gated. A quote only uses venues that can actually serve the pair —
   not a marketing list of everything we've ever connected.
3. Same command in Telegram: `/s`. Max slippage on the confirm screen. Nothing signs until you say so.
4. Cross-chain means a bridge leg, and bridges are where transfers disappear. The terminal shows a
   custody timeline: where the money is while it's in flight.
5. Fees, plainly: Free 1.0%, Pro 0.5%, Premium 0.3%, Enterprise 0.1%. We publish the arithmetic
   instead of the word "cheap". → suwappu.bot/pricing

**Short posts (repeat weekly, one screenshot each)**
- Route of the week: a real quote where the non-obvious venue won, the venue named, one sentence on
  why. Unfakeable, and no competitor can post it.
- "Our MCP tool called execute_swap cannot execute. Here's why that's a feature." (link /ladder)
- "Blast radius is a config value. Here are the three limits we expose: spend policy, approvals,
  audit." (screenshot of the policy screen)
- Bridge in flight, with the custody timeline visible.

**Landing hero**
> **Give your agent a trading desk. Not your keys.**
> 45 chains, 21 venues raced per quote, and every capability labelled with what it is allowed to do —
> including the ones that can't move your money.
> `[Start at level 0]` `[Open the bot]`

**Cold email (desks, 5 sentences max)**
> Subject: your agent's blame radius
> If your agent calls a swap tool modelled as a single "execute" action, the blast radius of a
> hallucinated parameter is your whole treasury. Suwappu exposes five levels of authority instead:
> quote, simulate and prepare are read-only or unsigned, and only Level 4 can move funds — with spend
> policies, approvals and an audit log. Enterprise is 0.1% per swap with org keys and 10k req/min.
> The capability matrix is public at suwappu.bot/ladder. Worth 20 minutes?

---

## 6. Distribution, in priority order

1. **MCP/agent registries + awesome-lists** (Glama, Smithery, mcp.so, PulseMCP, GitHub lists).
   Highest intent per unit of effort in the category. Also: `@suwappu/mcp-server` npm README is a
   landing page — treat it as one.
2. **The `/ladder` page as a citation target.** Pitch it to agent-security writers, not crypto
   influencers. One link from an AI-safety newsletter outvalues 50 retweets.
3. **3 tutorials** — rebalance with spend caps; simulate-then-sign as a pattern; paper-mode autopilot
   *in that order*. Written against the real endpoints, tested end-to-end before publishing.
4. **X**, 1 post/weekday + 1 thread/week, all screenshots from production, zero emoji.
5. **Telegram channel** — the bot is the product; keep the channel to what the bot just did.
6. **Paid** — retargeting on `/pricing` and `/ladder` visitors only, plus one boosted post per month
   chosen from what already worked. No spend before a theme has organically cleared 3× median.

Skip: influencer shilling, trading-signal partnerships, airdrop farming, "gm" posting, memecoin
bounties. Each one buys reach with the exact credibility the position depends on.

---

## 7. Sequencing

- **Week 1–2:** `/ladder`, `/llms.txt`, ticket OG cards, `/status` footer. Nothing else.
- **Week 3–4:** 8 registry listings + 3 tutorials + the two threads. No paid.
- **Week 5–8:** weekly route-of-the-week + one comparison page per week (`/vs/bullx`, `/vs/photon`,
  `/vs/banana-gun`, `/vs/1inch`) — honest rows, including the ones we lose.
- **Week 9–12:** first desk outreach on the emails opened from the ladder page; referral loop
  (`/ref` + `/checkin`) measured on invite→first swap, not signups.

Capacity is one person. That is 4–5 assets a week. Do not plan 40 videos; plan 12 posts that each
contain a fact only we can prove.

---

## 8. Measurement

North star: **new keys that reach Level 2 (simulate) in their first 7 days.** Not signups, not
visits — simulate is the moment a builder decides we are safe enough to wire in.

| Metric | Why | Check |
|---|---|---|
| `/ladder` → register conversion | Does the trust position actually convert? | analytics + utm |
| keys reaching Level 2 / week | the real activation event | Agent API logs |
| keys reaching Level 3 within 30 days | depth of trust (they signed our tx) | API logs |
| quote → confirmed swap | retail funnel health | bot metrics |
| 2nd swap within 14 days | retention | bot metrics |
| citations of `/ladder` | brand asset working | referrers |

If `/ladder` traffic is high but registrations are flat, the position is right and the onboarding is
broken — fix the first useful integration, not the messaging.

---

## 9. Failure modes to watch

- **We drift into "fast and cheap".** Every category default pulls that way. The ladder is the only
  defensible ground; return to it when a campaign feels generic.
- **We publish a capability the status page doesn't confirm.** Screenshot the status matrix before
  every campaign; the status page is the source of truth, and prose rots faster than code.
- **Prediction markets and perps in restricted jurisdictions.** Any asset that mentions `/predict` or
  HyperLiquid carries the geo note, no exceptions.
- **The trust play looks slow.** It is. It also converts the audience that stays and pays.
