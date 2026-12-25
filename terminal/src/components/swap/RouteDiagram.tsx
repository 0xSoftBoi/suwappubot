import { useId, useState } from "react";
import type { SwapRouteStep } from "../../types/api";
import { venueLabel } from "../../lib/venueLabels";

export interface RouteDiagramProps {
  fromToken: { symbol: string; chain: string };
  toToken: { symbol: string; chain: string };
  /** Provider id of the quote (or of a past swap); the only thing always known. */
  route?: string | null;
  /** Leg-by-leg route. Without it the diagram is one honest hop via `route`. */
  steps?: SwapRouteStep[] | null;
  /**
   * Route-wide fee total. `null` means it is not fully known; leave it out to
   * total the hops instead.
   */
  totalFeeUsd?: number | null;
  defaultExpanded?: boolean;
}

interface Stage {
  symbol: string | null;
  chain: string | null;
  legs: SwapRouteStep[];
}

const UNKNOWN = "—";

const CHAIN_NAMES: Record<string, string> = {
  bsc: "BNB Chain",
  hyperevm: "HyperEVM",
  worldchain: "World Chain",
  zksync: "zkSync",
};

function chainName(chain: string | null | undefined): string {
  if (!chain) return UNKNOWN;
  return CHAIN_NAMES[chain] ?? chain.charAt(0).toUpperCase() + chain.slice(1);
}

function formatAmount(amount: string | null | undefined): string | null {
  const value = amount ? Number(amount) : NaN;
  if (!Number.isFinite(value)) return null;
  return value.toLocaleString(
    undefined,
    value >= 1 ? { maximumFractionDigits: 4 } : { maximumSignificantDigits: 4 },
  );
}

function formatUsd(usd: number | null): string {
  if (usd == null) return UNKNOWN;
  return usd > 0 && usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
}

function formatSeconds(seconds: number | null): string {
  if (seconds == null) return UNKNOWN;
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `~${Math.round(seconds)}s`;
  return `~${Math.round(seconds / 60)}m`;
}

function formatPercent(percent: number): string {
  return percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

/** Sum, or null as soon as one part is unknown — never a partial total. */
function sumKnown(values: Array<number | null | undefined>): number | null {
  let total = 0;
  for (const value of values) {
    if (value == null) return null;
    total += value;
  }
  return total;
}

/** Legs that spend the same token on the same chain sit side by side (a split). */
function toStages(steps: SwapRouteStep[]): Stage[] {
  const stages: Stage[] = [];
  for (const step of steps) {
    const symbol = step.fromToken ?? null;
    const chain = step.fromChain ?? null;
    const last = stages[stages.length - 1];
    if (last && symbol && last.symbol === symbol && last.chain === chain) {
      last.legs.push(step);
    } else stages.push({ symbol, chain, legs: [step] });
  }
  return stages;
}

/** Longest leg of each stage, one stage after another. */
function totalSeconds(stages: Stage[]): number | null {
  return sumKnown(
    stages.map(({ legs }) =>
      legs.some((leg) => leg.estimatedSeconds == null)
        ? null
        : Math.max(...legs.map((leg) => leg.estimatedSeconds ?? 0)),
    ),
  );
}

function Connector({ dashed }: { dashed: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 18 8"
      className="h-1.5 w-3.5 shrink-0 text-terminal-text-muted"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 4h15" strokeDasharray={dashed ? "2 3" : undefined} />
      <path d="M13.5 1.5 16.5 4l-3 2.5" />
    </svg>
  );
}

/** One end of the compact line; the chain name gives way before the symbol. */
function Endpoint({
  token,
  showChain,
}: {
  token: { symbol: string; chain: string };
  showChain: boolean;
}) {
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <span className="min-w-0 truncate font-mono text-terminal-text">
        {token.symbol}
      </span>
      {showChain && (
        <span className="min-w-0 shrink-[99] truncate text-[10px] text-terminal-text-secondary">
          {chainName(token.chain)}
        </span>
      )}
    </span>
  );
}

function Token({
  symbol,
  chain,
}: {
  symbol: string | null;
  chain: string | null;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span
        aria-hidden="true"
        className="h-[9px] w-[9px] shrink-0 rounded-full border border-terminal-text-secondary bg-terminal-bg"
      />
      <span className="min-w-0 truncate font-mono text-terminal-text">
        {symbol ?? UNKNOWN}
      </span>
      <span className="shrink-0 text-[10px] text-terminal-text-secondary">
        {chainName(chain)}
      </span>
    </div>
  );
}

function Leg({ leg }: { leg: SwapRouteStep }) {
  const isBridge = leg.kind === "bridge";
  const side = (amount?: string | null, symbol?: string | null) =>
    [formatAmount(amount), symbol ?? UNKNOWN].filter(Boolean).join(" ");
  const facts = [
    leg.estimatedSeconds != null && formatSeconds(leg.estimatedSeconds),
    leg.feeUsd != null && `${formatUsd(leg.feeUsd)} fee`,
  ].filter(Boolean);

  return (
    <li
      className={`ml-1 border-l pl-[13px] ${
        isBridge
          ? "border-dashed border-terminal-text-secondary"
          : "border-terminal-border-active"
      }`}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 py-1.5">
        <span className="min-w-0 break-words text-terminal-text">
          {leg.percent != null && (
            <span className="tnum mr-1.5 font-mono">
              {formatPercent(leg.percent)}
            </span>
          )}
          {leg.provider ?? "Unknown venue"}
        </span>
        <span className="text-[10px] text-terminal-text-secondary">
          {!isBridge
            ? "Swap"
            : leg.fromToken === leg.toToken
              ? "Bridge"
              : "Cross-chain"}
        </span>
        {facts.length > 0 && (
          <span className="tnum ml-auto font-mono text-[10px] text-terminal-text-secondary">
            {facts.join(" · ")}
          </span>
        )}
        <span className="tnum w-full break-words font-mono text-[10px] text-terminal-text-secondary">
          {side(leg.fromAmount, leg.fromToken)}
          <span aria-hidden="true"> → </span>
          <span className="sr-only"> to </span>
          {side(leg.toAmount, leg.toToken)}
        </span>
      </div>
    </li>
  );
}

/**
 * How a swap travels: one line by default, a vertical timeline when opened.
 * Draws only what the quote states — unknown values read "—".
 */
export function RouteDiagram({
  fromToken,
  toToken,
  route,
  steps,
  totalFeeUsd,
  defaultExpanded = false,
}: RouteDiagramProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const panelId = useId();

  const crossChain = fromToken.chain !== toToken.chain;
  const detailed = !!steps && steps.length > 0;
  const legs: SwapRouteStep[] = detailed
    ? steps
    : [
        {
          kind: crossChain ? "bridge" : "swap",
          provider: route ? venueLabel(route) : null,
          fromToken: fromToken.symbol,
          toToken: toToken.symbol,
          fromChain: fromToken.chain,
          toChain: toToken.chain,
        },
      ];

  const stages = toStages(legs);
  const venues = [...new Set(legs.map((leg) => leg.provider ?? UNKNOWN))];
  const hasBridge = legs.some((leg) => leg.kind === "bridge");
  const hopFees = sumKnown(legs.map((leg) => leg.feeUsd));
  const fees = totalFeeUsd === undefined ? hopFees : totalFeeUsd;
  // Fees charged outside any hop, so the total visibly adds up.
  const serviceFee = fees != null && hopFees != null ? fees - hopFees : 0;

  return (
    // The quote card is a live region; opening the diagram or refreshing the
    // quote shouldn't read the whole route out loud.
    <div aria-live="off">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
        className="terminal-mobile-touch flex w-full min-w-0 items-center gap-1 text-left"
      >
        <span className="sr-only">Route: </span>
        <Endpoint token={fromToken} showChain={crossChain} />
        <Connector dashed={hasBridge} />
        <span className="sr-only"> via </span>
        <span className="max-w-[7rem] shrink-0 truncate text-terminal-text-secondary">
          {venues.length > (crossChain ? 1 : 2)
            ? `${venues[0]} +${venues.length - 1}`
            : venues.join(", ")}
        </span>
        <Connector dashed={hasBridge} />
        <span className="sr-only"> to </span>
        <Endpoint token={toToken} showChain={crossChain} />
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className={`ml-auto h-3 w-3 shrink-0 text-terminal-text-secondary transition-transform duration-150 motion-reduce:transition-none ${
            expanded ? "rotate-180" : ""
          }`}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>

      <div id={panelId} hidden={!expanded} className="hairline-t mt-1.5 pt-2">
        <ol aria-label="Route steps">
          {stages.map((stage, index) => (
            <li key={index}>
              <Token symbol={stage.symbol} chain={stage.chain} />
              <ul>
                {stage.legs.map((leg, legIndex) => (
                  <Leg key={legIndex} leg={leg} />
                ))}
              </ul>
            </li>
          ))}
          <li>
            <Token symbol={toToken.symbol} chain={toToken.chain} />
          </li>
        </ol>

        <dl className="hairline-t mt-2 space-y-1 pt-2">
          {route && !venues.includes(venueLabel(route)) && (
            <div className="flex justify-between gap-2">
              <dt className="text-terminal-text-secondary">Found by</dt>
              <dd className="min-w-0 truncate">{venueLabel(route)}</dd>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <dt className="text-terminal-text-secondary">
              Route fees
              {serviceFee >= 0.005 &&
                ` (incl. ${formatUsd(serviceFee)} service fee)`}
            </dt>
            <dd className="tnum shrink-0 font-mono">{formatUsd(fees)}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-terminal-text-secondary">Route time</dt>
            <dd className="tnum shrink-0 font-mono">
              {formatSeconds(totalSeconds(stages))}
            </dd>
          </div>
        </dl>
        <p className="mt-1.5 text-[10px] text-terminal-text-secondary">
          {detailed
            ? "Excludes network gas. Pool fees are already in the rate."
            : "This provider only names the venue, not each step."}
        </p>
      </div>
    </div>
  );
}
