# @suwappu/sdk

TypeScript client for the [Suwappu](https://suwappu.bot) agent API: quotes, custody-aware swaps, portfolios, prices, perps, prediction markets, lending, and agent controls. Discover the current chain set with `listChains()` instead of hard-coding a count.

> **Version check:** this repository describes SDK source `0.6.0`. Run
> `npm view @suwappu/sdk version` before installing; if the registry is still
> behind `0.6.0`, newer methods on this page are not in that package yet. REST
> and the live OpenAPI contract remain the fallback compatibility surface.

## Install

```bash
bun add @suwappu/sdk
# or: npm install @suwappu/sdk
```

## Quickstart

Start with reads and quotes:

```ts
import { Suwappu } from "@suwappu/sdk";

const client = new Suwappu({ apiKey: process.env.SUWAPPU_API_KEY });

const quote = await client.getQuote({
  from: "USDC",
  to: "ETH",
  chain: "base",
  amount: "100",
});

console.log(quote.toAmount, quote.amountOutMin, quote.route);
console.log(await client.listChains());
```

The API key falls back to `SUWAPPU_API_KEY` when it is not passed to the
constructor. The base URL defaults to `https://api.suwappu.bot` and can be
overridden with `{ baseUrl }`.

## API surface

### Quotes, market data, and custody

```ts
await client.getQuote({ from, to, chain, amount });
await client.getQuote({
  from,
  to,
  fromChain,
  toChain,
  amount,
  walletAddress,
});

await client.getPortfolio(walletAddress, chain?);
await client.getPrices("ETH,USDC", chain?);
await client.listChains();
await client.listTokens(chain, search?);
```

### Market data (`/v1/data/*`)

Historical OHLCV, a consolidated token/chain reference registry, symbol
resolution, live price ticks over WebSocket, and per-key usage counters.

```ts
await client.getOhlcv({ symbol: "ETH", chain: "base", timeframe: "1h" });
await client.getReferenceChains();
await client.getReferenceTokens("base"); // omit chain for every chain's registry
await client.resolveSymbol("ETH", "base");
await client.getDataUsage();

const live = client.subscribeLive({
  symbols: ["ETH", "SOL"],
  onTick: (tick) => console.log(tick.symbol, tick.priceUsd, tick.ts),
});
live.subscribe(["BTC"]);
live.close();
```

A wallet-bound quote is useful when you intend to simulate or prepare that
specific route. The SDK has two deliberately separate transaction paths:

#### Self-custody: prepare, then sign yourself

```ts
const quote = await client.getQuote({
  from: "USDC",
  to: "ETH",
  chain: "base",
  amount: "100",
  walletAddress: "0xYourWallet",
});

const sim = await client.simulateSwap({
  quoteId: quote.id,
  walletAddress: "0xYourWallet",
});
if (!sim.wouldExecute) throw new Error(sim.warnings.join("; "));

const prepared = await client.prepareSwap({
  quoteId: quote.id,
  walletAddress: "0xYourWallet",
});
// prepared contains an unsigned transaction. Review it, sign with your own
// wallet, then submit it to the relevant chain RPC.
```

`prepareSwap()` calls `POST /v1/agent/swap`. It never signs or broadcasts
and it does not create a managed swap record.

#### Managed wallet: explicit server-side execution

```ts
const [wallet] = await client.agent.listWallets();
if (!wallet) throw new Error("Create a managed wallet first");

const quote = await client.getQuote({
  from: "USDC",
  to: "ETH",
  chain: "base",
  amount: "100",
  walletAddress: wallet.address,
});

const sim = await client.simulateSwap({
  quoteId: quote.id,
  walletAddress: wallet.address,
});
if (!sim.wouldExecute) throw new Error(sim.warnings.join("; "));

const execution = await client.executeManagedSwap(quote, {
  idempotencyKey: "rebalance-2026-08-06-001",
});
console.log(execution.swapId, execution.status, execution.txHash);
```

`executeManagedSwap()` calls `POST /v1/agent/swap/execute`, where the
authenticated agent's managed wallet is resolved server-side. Existing
`swap()` and `executeSwap()` methods remain backwards-compatible aliases for
this managed path; new code should prefer the explicit name.

Use a stable `idempotencyKey` for each intended managed trade. If a timeout,
network error, or 5xx leaves the on-chain outcome unknown, reconcile status or
history and retry with that same key instead of creating a fresh execution.

`getSwapStatus()` and `listSwaps()` inspect managed swap records:

```ts
await client.getSwapStatus(execution.swapId);
await client.listSwaps({ status: "completed", limit: 20 });
```

### Agent account

```ts
const { id, name, apiKey } = await client.register({ name: "my-agent" }); // shown once
await client.me();
await client.getBilling(); // credits, tier, metering + topup/subscribe info
```

### Wallets & swap safety

```ts
await client.agent.createWallet(); // idempotent — returns the existing one if any
await client.agent.listWallets();

// Dry-run before you commit. Surfaces reverts and gas while nothing is at stake.
const sim = await client.simulateSwap({ quoteId: quote.quote_id, walletAddress: "0x…" });
if (!sim.wouldExecute) throw new Error(sim.warnings.join("; "));

await client.listSwaps({ status: "completed", limit: 20 }); // this agent's history
```

### Agent control plane

Guardrails for agents that move real money: a human approves risky actions, every
action lands in a tamper-evident log, and one call halts everything.

```ts
// Approvals. Listing/deciding is an OWNER action — authenticate as the linked
// human (Mini App / owner JWT), not the agent API key. Only get() takes an agent key.
const pending = await owner.approvals.list({ status: "pending" });
await owner.approvals.approve(pending[0].id);
await owner.approvals.deny(pending[0].id);

// If the deployment sets APPROVAL_STEP_UP_REQUIRED=true, challenge first:
const { challenge } = await owner.approvals.stepUpChallenge(id);
await owner.approvals.approve(id, { stepUpChallenge: challenge });

// Audit chain. list() works with an agent or org key; verify() needs an ORG key
// (the chain is verified whole, so per-agent verification would leak other tenants).
await client.audit.list({ eventType: "swap.executed", since: "2026-01-01", limit: 100 });
await orgClient.audit.verify(); // { valid, count, firstBreakId }

// Kill switch — org API key required. Halts execution for the scope.
await orgClient.killswitch.set({ scope: "org", active: true, reason: "incident" });
await orgClient.killswitch.list();
```

To link an agent to a human owner, mint a code the owner redeems:

```ts
const { code, expiresAt } = await client.agent.linkCode(); // 409 if already linked
```

### Perps (Hyperliquid)

```ts
const perpMarkets = await client.perps.markets();
const eth = perpMarkets.find((market) => market.name === "ETH-USD");
// maxLeverage is the Suwappu quote cap; venueMaxLeverage is the raw venue max.
console.log(eth?.maxLeverage, eth?.venueMaxLeverage, eth?.markPrice, eth?.fundingRate);
await client.perps.quote({ market: "ETH-USD", side: "long", size: 0.5, leverage: 10 });
await client.perps.positions(address);
```

Perps `fundingRate` is the current raw Hyperliquid market rate, not accrued
position funding P&L. The Agent API does not expose perps execution.

### Prediction markets (Polymarket)

```ts
const markets = await client.predict.list({ query: "election", limit: 20 });
const market = await client.predict.market(id);
await client.predict.book(id);
await client.predict.price(id);
await client.predict.trades(id, 20);

// Trading is a separate authority boundary. Use an outcome token id, not
// market.id or market.conditionId. The current order route submits GTC limits.
const tokenId = market.tokens.find((token) => token.outcome === "Yes")?.tokenId;
if (tokenId) {
  await client.predict.order({ tokenId, price: "0.55", size: "10", side: "BUY" });
}
await client.predict.positions();
await client.predict.orders(status?);
```

### Lending (Morpho)

```ts
const markets = await client.lend.markets(8453);
const detail = await client.lend.market(markets[0].id, 8453);
```

`supplyApy`, `borrowApy`, and `utilization` are current percentages.
`totalSupplyUsd`, `totalBorrowUsd`, and `availableLiquidityUsd` are explicit
nullable USD values from Morpho; the older `totalSupply` / `totalBorrow` names
remain as deprecated aliases. `listed` is Morpho's interface listing status,
not a safety guarantee, and `warnings` contains active upstream market warning
types/levels. Market IDs are chain-scoped; detail defaults to Base (`8453`) if
the chain is omitted. Lending is read-only on the Agent API today.

## CLI

The package ships a `suwappu` binary built for both humans and agents —
every command supports `-o json` for machine-parseable output (default is a
human-readable table); errors in `-o json` mode are structured JSON with a
stable `error.code` instead of free text.

### Install & auth

```bash
bun add -g @suwappu/sdk   # or: npm install -g @suwappu/sdk

# Option A: register a fresh agent key and save it
suwappu register --name my-agent --save

# Option B: already have a key — save it interactively (masked input,
# written to ~/.config/suwappu/config.json with 0600 perms)
suwappu auth
suwappu auth status   # masked key + live GET /v1/agent/me check
```

Auth resolves in this order (highest wins): `--api-key <key>` flag >
`SUWAPPU_API_KEY` env var > `~/.config/suwappu/config.json`. The API base URL
resolves the same way via `--base-url` / `SUWAPPU_API_URL`.

### Commands

```bash
suwappu chains                                   # list supported chains
suwappu tokens --chain base --search USD         # list/search tokens on a chain
suwappu prices ETH USDC SOL                      # token prices, 24h change
suwappu portfolio --wallet 0xYourAddress --chain base

suwappu quote --from-chain base --to-chain arbitrum \
  --from-token USDC --to-token ETH --amount 100

# Prints the unsigned transaction from POST /v1/agent/swap. This CLI never
# signs or broadcasts — sign the result with your own wallet.
suwappu swap --from-chain base --to-chain arbitrum \
  --from-token USDC --to-token ETH --amount 100 \
  --from-address 0xYourWalletAddress

suwappu swap-status <swapId>                     # poll a managed /swap/execute record
suwappu me                                        # agent profile
suwappu billing                                   # credits, tier, metering status

# Machine output for any command:
suwappu chains -o json
```

### AI assistant

`suwappu ai` is an agent with live Suwappu tools: it can look up chains,
tokens, prices, balances, quotes and markets, simulate a swap, and build an
**unsigned** swap transaction for you to sign in your own wallet. Run it with
no prompt for an interactive session.

```bash
suwappu login                 # pick a provider interactively
suwappu login chatgpt         # Continue with ChatGPT — uses your ChatGPT plan
suwappu login claude          # Claude Console API key
suwappu login deepseek        # or: openai | openrouter | groq
suwappu login custom --endpoint http://localhost:11434/v1 --model qwen3   # any OpenAI-compatible endpoint

suwappu ai                    # interactive session (/help, /tools, /model, /compact)
suwappu ai "cheapest route from USDC on base to ETH on arbitrum?"
echo "summarize my portfolio" | suwappu ai
suwappu ai -c                 # continue the most recent session
suwappu ai --read-only ...    # no simulations, no transaction building
suwappu ai -o json ...        # one JSON event per line

suwappu ai status | providers | sessions
suwappu logout [provider]
```

**Signing in**

| Provider | How | Billed to |
|---|---|---|
| `chatgpt` | OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) plan-usage flow, in your browser | Your ChatGPT plan (manage at chatgpt.com/settings/usage) |
| `claude` | A [Claude Console](https://console.anthropic.com/settings/keys) API key | Your Console account |
| `gemini` | A [Google AI Studio](https://aistudio.google.com/apikey) API key | Your Gemini API account (not a Gemini / Google AI Pro subscription — Google does not allow that sign-in in third-party apps) |
| `grok` | An [xAI](https://console.x.ai) API key | Your xAI API account |
| `minimax`, `kimi`, `zai` | The provider's **plan** API key | Your MiniMax, Kimi Code or Z.ai GLM coding plan |
| `openai`, `deepseek`, `openrouter`, `groq`, `custom` | API key | That provider |

Coding plans follow each provider's own rules, which `suwappu login` shows
before you paste a key:

- **MiniMax** allows its plan key in any OpenAI-compatible tool. The plan key
  (`sk-cp-…`) is not interchangeable with a pay-as-you-go key.
- **Kimi Code** is for personal, interactive use only (no scripted or batch
  runs) and forbids altering client identity. Use `kimi-cn` for mainland China
  accounts.
- **Z.ai** limits the GLM Coding Plan to its officially supported tools.
  Suwappu CLI is not on that list, so plan quota may not apply.

Suwappu always sends its real `User-Agent` (`suwappu-cli/<version>`) and never
presents itself as another client.

There is no SuperGrok / X Premium sign-in: xAI has not published one for new
apps, and the existing integrations reuse the Grok CLI's own client identity.

There is no "sign in with your Claude subscription". Anthropic
[does not permit](https://code.claude.com/docs/en/legal-and-compliance)
third-party apps to offer Claude.ai login or to route requests through
Free/Pro/Max credentials, so `suwappu login claude` takes an API key.

API keys are read from a hidden prompt, `--key-stdin`, or the provider's
environment variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`,
`OPENROUTER_API_KEY`, `GROQ_API_KEY`) — never from a flag. Saved credentials
live in `~/.config/suwappu/credentials.json` (mode 0600), separate from
`config.json`. A named provider's key is only ever sent to that provider's own
host; `--endpoint` applies to `custom` only. Set `SUWAPPU_NO_BROWSER=1` to print the ChatGPT sign-in URL
instead of opening a browser (the callback must still reach `127.0.0.1` on the
machine running the CLI).

**What the assistant can and cannot do**

- *Read* tools (prices, quotes, balances, market data) run without asking.
- *Simulate* and *execute* tools ask for approval every time, showing the exact
  arguments. You approve by typing back a one-time code shown in the prompt, so
  neither stray keystrokes nor text printed by the model can approve a call.
  There is no "always allow". With no interactive terminal (pipes, `-o json`)
  these tools are refused, not auto-approved.
- Several read tools (quotes, prices, balances, token lists) call metered
  endpoints and use API credits. The assistant is limited to 8 tool calls per
  step and 40 per turn.
- For swaps, the wallet address you approve is both the sender and the
  recipient of the output. Check it is yours.
- The only execute tool is `build_swap_transaction`, which returns an unsigned
  transaction. The CLI never signs or broadcasts.
- Not available to the assistant at all: managed swap execution, key rotation,
  account deactivation, top-ups, wallet and policy changes, billing, and
  prediction-market orders.

Approval prompts reduce mistakes; they are not a security boundary. Review
every transaction in your wallet before signing.

Sessions are saved as append-only logs under `~/.suwappu/harness/sessions/`
(mode 0600), including every approval decision. `suwappu ai journal` and
`suwappu ai lessons` work as before.

**Local Claude Code / Codex CLI (legacy `ai setup`)**

`suwappu ai setup --backend claude|chatgpt` hands a one-shot prompt to your own
installed Claude Code or Codex CLI, which uses whatever login you configured in
it. Suwappu never reads or stores those credentials, and this mode has no
Suwappu tools or approvals: what that CLI may do (including running shell
commands) is governed by its own permission settings, not by anything above. `suwappu ai setup --backend router` (inline
OpenRouter-style key in `config.json`) also still works; `suwappu login` is the
replacement.

### Structured errors

With `-o json`, a failed command prints one JSON object on stdout and exits
non-zero — no output is written to stderr in JSON mode:

```json
{"success":false,"error":{"code":"rate_limited","message":"Rate limit exceeded. 30 requests per minute for free tier. Retry after 12s."}}
```

`error.code` is one of: `validation_error`, `unauthorized`,
`payment_required`, `forbidden`, `not_found`, `rate_limited`, `server_error`,
`external_service_error`, or a CLI-local code (e.g. `invalid_input`) for
failures that never reached the API.

## Error handling

Non-2xx responses throw a `SuwappuError` with `.status` and `.body`:

```ts
import { Suwappu, SuwappuError } from "@suwappu/sdk";

try {
  await client.getQuote({ from: "X", to: "Y", chain: "base", amount: "1" });
} catch (err) {
  if (err instanceof SuwappuError) console.error(err.status, err.body);
}
```
