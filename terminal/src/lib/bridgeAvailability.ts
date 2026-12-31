import type { BridgeRoutesRequest, BridgeRoutesResponse } from "../types/bridge";

export function isBridgeAmount(value: string): boolean {
  return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) &&
    Number.isFinite(Number(value)) && Number(value) > 0;
}

const usdcMarkets = new Set([
  "arbitrum/usdc/base",
  "arbitrum/usdc/ethereum",
  "ethereum/usdc/base",
  "base/usdc/ethereum",
  "polygon/usdc/base",
  "base/usdc/polygon",
]);

function exactUsdcInput(value: string): string | null {
  if (!isBridgeAmount(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > 6) return null;
  return `${whole}${fraction.padEnd(6, "0")}`.replace(/^0+/, "") || null;
}

export function externalUsdcReview(
  request: BridgeRoutesRequest,
  response: BridgeRoutesResponse | undefined,
  pending: boolean,
  failed: boolean,
): string | null {
  // The six reviewed native USDC markets all use six decimals. Never round
  // the request or compare it as a JavaScript number.
  const input = exactUsdcInput(request.amount);
  if (
    pending || failed || request.token !== "USDC" || input === null ||
    !Array.isArray(response?.routes) ||
    response.unavailable?.length ||
    !response.routes.some((route) =>
      route.fromChain === request.fromChain && route.toChain === request.toChain &&
      route.token === request.token && route.fromAmount === input &&
      /^[1-9]\d*$/.test(route.toAmountMin) && /^[1-9]\d*$/.test(route.toAmount) &&
      BigInt(route.toAmountMin) <= BigInt(route.toAmount)
    )
  ) return null;

  const market = `${request.fromChain}/usdc/${request.toChain}`;
  return usdcMarkets.has(market)
    ? `https://www.bitpont.com/bridge/${market}/usdc/`
    : null;
}
