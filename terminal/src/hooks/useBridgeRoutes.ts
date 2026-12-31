import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { waitForIntent } from "../lib/intentDelay";
import { isBridgeAmount } from "../lib/bridgeAvailability";
import type { BridgeRoutesRequest, BridgeTransfer } from "../types/bridge";
import { STATE_COPY } from "../components/bridge/custody";

/**
 * Cross-chain routes for a token.
 *
 * Mirrors useSwapQuote's intent/stale behaviour so route refreshes feel the
 * same as quote refreshes elsewhere in the terminal.
 */
export function bridgeRoutesOptions(
  request: Partial<BridgeRoutesRequest> | null,
  enabled = true,
) {
  const activeRequest = enabled && validBridgeRequest(request) ? request : null;
  const queryKey = request
    ? [
      "bridge-routes",
      request.fromChain,
      request.toChain,
      request.token,
      request.amount,
      request.slippageBps,
      // Quotes can depend on both wallets. A changed sender or recipient must
      // not reuse routes (including deposit addresses) from the previous request.
      request.fromAddress,
      request.toAddress,
    ]
    : ["bridge-routes", null];

  return queryOptions({
    queryKey,
    queryFn: async ({ signal }) => {
      // React Query's explicit refetch can run even when enabled is false.
      // Validate here too so an invalid or disabled request never reaches the API.
      if (!activeRequest) throw new Error("Bridge quote request is disabled or invalid");
      await waitForIntent(signal);
      return api.getBridgeRoutes(activeRequest, signal);
    },
    enabled: activeRequest !== null,
    staleTime: 10_000,
    gcTime: 30_000,
    retry: activeRequest ? 1 : false,
    refetchOnWindowFocus: false,
  });
}

function validBridgeRequest(
  request: Partial<BridgeRoutesRequest> | null,
): request is BridgeRoutesRequest {
  if (!request) return false;
  const { fromChain, toChain, token, amount } = request;
  // Same chain is a swap, not a bridge.
  return Boolean(fromChain && toChain && token && amount &&
    fromChain !== toChain && isBridgeAmount(amount));
}

export function useBridgeRoutes(
  request: Partial<BridgeRoutesRequest> | null,
  enabled = true,
) {
  return useQuery(bridgeRoutesOptions(request, enabled));
}

/**
 * Track one in-flight transfer.
 *
 * Polls while the transfer is unsettled and stops once it is. The polling
 * matters more here than it does for a swap: between leaving the source chain
 * and arriving on the destination there is a window where the user's funds are
 * on neither, and that window is where transfers get stuck. A screen that
 * silently stopped updating during it would be worse than no screen at all.
 */
export function useBridgeTransfer(transferId: string | null) {
  return useQuery({
    queryKey: ["bridge-transfer", transferId],
    queryFn: () => api.getBridgeTransfer(transferId as string),
    enabled: Boolean(transferId),
    // Poll while in flight; back off to nothing once settled.
    refetchInterval: (query) => {
      const data = query.state.data as BridgeTransfer | undefined;
      if (!data) return 5_000;
      return STATE_COPY[data.state].settled ? false : 5_000;
    },
    // Keep polling in a background tab: an unattended transfer is exactly the
    // case where the user comes back and wants the truth, not a stale frame.
    refetchIntervalInBackground: true,
    staleTime: 0,
    retry: 2,
  });
}
