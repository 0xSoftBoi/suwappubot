/**
 * Thin, browser-safe client for the Suwappu endpoints the Agent Desk uses.
 *
 * Everything exposed as a WebMCP site tool is unauthenticated and read-only.
 * The one exception is the spend-policy section at the end, which only the
 * human's own buttons call, with a key they paste. Nothing in this file can
 * move funds: trades are proposals a human approves in the page UI, and the
 * signing happens in the user's own wallet surface (Telegram / Terminal).
 */
import { API_BASE_URL } from '@/lib/links';
import type { SpendPolicyBody } from './mandate';

export interface ChainInfo {
  id: number;
  key: string;
  name: string;
  logoURI?: string;
}

export interface TokenInfo {
  symbol: string;
  name: string;
  address: string;
  chain: string;
  decimals: number;
  logoUrl?: string | null;
}

export type RouteOrder = 'RECOMMENDED' | 'FASTEST' | 'CHEAPEST' | 'SAFEST';

/**
 * One leg of a routed swap. Most cross-chain routes are more than one
 * transaction — a swap on the source chain, a bridge relay, a swap on the
 * destination — and the preview reports each leg rather than a flattened
 * route string.
 */
export interface PreviewHop {
  index: number;
  /** 'swap' (same-chain DEX), 'cross' (bridge/relay), 'protocol', … */
  type: string;
  tool: string;
  toolName: string;
  fromChain: string | null;
  toChain: string | null;
  fromToken: string | null;
  toToken: string | null;
  fromAmount: string | null;
  toAmount: string | null;
  estimatedGasUsd: string | null;
  feeUsd: string | null;
  estimatedDurationSeconds: number | null;
}

export interface SwapPreview {
  indicative: true;
  executable: false;
  previewId: string;
  order: RouteOrder;
  fromChain: string;
  toChain: string;
  fromToken: { address: string; symbol: string; decimals: number };
  toToken: { address: string; symbol: string; decimals: number };
  /** Human-readable, as requested — the API echoes it back rather than wei. */
  fromAmount: string;
  fromAmountBaseUnits?: string;
  fromTokenDecimals?: number;
  fromAmountUsd: string;
  /** Human-readable, like fromAmount — base units live alongside. */
  toAmount: string;
  toAmountMin: string;
  toAmountBaseUnits?: string;
  toAmountMinBaseUnits?: string;
  toAmountUsd: string;
  exchangeRate: string;
  priceImpact: string;
  estimatedGasUsd: string;
  bridgeFeeUsd: string;
  estimatedDurationSeconds: number;
  slippage: number;
  route: string;
  /** Absent only from an older API build; treat as a single unknown hop. */
  hops?: PreviewHop[];
  hopCount?: number;
  notice: string;
}

export interface PreviewParams {
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  fromAmount: string;
  slippage?: number;
  order?: RouteOrder;
}

export class DeskApiError extends Error {
  constructor(
    message: string,
    /** The API's stable error_code, when it sent one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    headers: { Accept: 'application/json' },
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (T & { error?: string; message?: string })
    | null;
  if (!res.ok || body === null) {
    const detail =
      (body && (body.message || body.error)) || `${res.status} ${res.statusText}`;
    throw new DeskApiError(detail);
  }
  return body as T;
}

export function listChains(signal?: AbortSignal): Promise<{ chains: ChainInfo[] }> {
  return getJson<{ chains: ChainInfo[] }>('/public/swap/chains', signal);
}

export async function findTokens(
  query: string,
  chain: string,
  signal?: AbortSignal,
): Promise<TokenInfo[]> {
  const qs = new URLSearchParams({ q: query, chain });
  const rows = await getJson<TokenInfo[]>(`/webapp/tokens/search?${qs}`, signal);
  return Array.isArray(rows) ? rows : [];
}

export async function getPrices(
  symbols: string[],
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  if (symbols.length === 0) return {};
  const qs = new URLSearchParams({ tokens: symbols.join(',') });
  const body = await getJson<{ prices?: Record<string, number> }>(
    `/webapp/tokens/prices?${qs}`,
    signal,
  );
  return body.prices ?? {};
}

export function previewSwap(
  params: PreviewParams,
  signal?: AbortSignal,
): Promise<SwapPreview> {
  const qs = new URLSearchParams({
    fromChain: params.fromChain,
    toChain: params.toChain,
    fromToken: params.fromToken,
    toToken: params.toToken,
    fromAmount: params.fromAmount,
    order: params.order ?? 'RECOMMENDED',
  });
  if (params.slippage !== undefined) qs.set('slippage', String(params.slippage));
  return getJson<SwapPreview>(`/public/swap/preview?${qs}`, signal);
}

// ── Server-side enforcement: agent spend policies ───────────────────
//
// GET/POST/DELETE /v1/agent/policies, called with the agent's bearer token,
// which the human pastes into the page and which lives only in this tab's
// session storage.

export interface SpendPolicy {
  id: string;
  name: string;
}

async function authedJson<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  apiKey: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const parsed = (await res.json().catch(() => null)) as
    | (T & { error?: string; error_code?: string; hint?: string; details?: unknown })
    | null;
  if (!res.ok || parsed === null) {
    const detail =
      (parsed && [parsed.error, parsed.hint, parsed.details && JSON.stringify(parsed.details)].filter(Boolean).join(' ')) ||
      `${res.status} ${res.statusText}`;
    throw new DeskApiError(detail, parsed?.error_code);
  }
  return parsed as T;
}

/** `replaced` lists the earlier policies this install actually retired. */
export function installSpendPolicy(
  apiKey: string,
  body: SpendPolicyBody,
): Promise<{ policy: SpendPolicy; replaced: string[] }> {
  return authedJson('POST', '/v1/agent/policies', apiKey, body);
}

export function listSpendPolicies(apiKey: string): Promise<{ policies: SpendPolicy[] }> {
  return authedJson('GET', '/v1/agent/policies', apiKey);
}

export function deleteSpendPolicy(apiKey: string, id: string): Promise<{ deleted: boolean }> {
  return authedJson('DELETE', `/v1/agent/policies/${encodeURIComponent(id)}`, apiKey);
}
