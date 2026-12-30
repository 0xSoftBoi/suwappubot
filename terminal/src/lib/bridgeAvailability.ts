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

export function externalUsdcReview(
  request: BridgeRoutesRequest,
  response: BridgeRoutesResponse | undefined,
  pending: boolean,
  failed: boolean,
): string | null {
  if (
    pending || failed || !Array.isArray(response?.routes) ||
    response.unavailable?.length ||
    !response.routes.some((route) =>
      route.fromChain === request.fromChain && route.toChain === request.toChain &&
      route.token === request.token && /^[1-9]\d*$/.test(route.toAmountMin)
    ) ||
    request.token !== "USDC" || !isBridgeAmount(request.amount) ||
    (request.amount.split(".")[1]?.length ?? 0) > 6
  ) return null;

  const market = `${request.fromChain}/usdc/${request.toChain}`;
  return usdcMarkets.has(market)
    ? `https://www.bitpont.com/bridge/${market}/usdc/`
    : null;
}
