import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { bridgeRoutesOptions } from "../hooks/useBridgeRoutes";
import type { BridgeRoutesRequest, BridgeRoutesResponse } from "../types/bridge";
import { api } from "./api";

const request: BridgeRoutesRequest = {
  fromChain: "arbitrum", toChain: "base", token: "USDC", amount: "250",
  fromAddress: "0x0000000000000000000000000000000000000001",
  toAddress: "0x0000000000000000000000000000000000000002",
};
const empty: BridgeRoutesResponse = { routes: [] };

describe("bridge quote request security", () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });

  afterEach(() => {
    client.clear();
  });

  it("does not reuse cached quotes across sender, recipient or slippage changes", async () => {
    const fetch = spyOn(api, "getBridgeRoutes").mockResolvedValue(empty);
    try {
      const options = bridgeRoutesOptions(request);
      await client.fetchQuery(options);
      await client.fetchQuery(options);
      expect(fetch).toHaveBeenCalledTimes(1);

      for (const changed of [
        { ...request, fromAddress: undefined },
        { ...request, toAddress: "0x0000000000000000000000000000000000000003" },
        { ...request, slippageBps: 50 },
      ]) {
        expect(bridgeRoutesOptions(changed).queryKey).not.toEqual(options.queryKey);
        await client.fetchQuery(bridgeRoutesOptions(changed));
      }
      expect(fetch.mock.calls.map(([input]) => input)).toEqual([
        request, { ...request, fromAddress: undefined },
        { ...request, toAddress: "0x0000000000000000000000000000000000000003" },
        { ...request, slippageBps: 50 },
      ]);
    } finally { fetch.mockRestore(); }
  });

  it("cannot manually refetch a disabled or invalid quote request", async () => {
    const fetch = spyOn(api, "getBridgeRoutes").mockResolvedValue(empty);
    try {
      for (const [input, enabled] of [
        [request, false], [null, true], [{ ...request, amount: "1e2" }, true],
        [{ ...request, toChain: request.fromChain }, true],
      ] as const) {
        const observer = new QueryObserver(client, bridgeRoutesOptions(input, enabled));
        expect(observer.getCurrentResult().fetchStatus).toBe("idle");
        const result = await observer.refetch();
        expect(result.isError).toBe(true);
        observer.destroy();
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it("cancels a superseded request while the intent delay is pending", async () => {
    const fetch = spyOn(api, "getBridgeRoutes").mockResolvedValue(empty);
    try {
      const options = bridgeRoutesOptions(request);
      const pending = client.fetchQuery(options).catch(() => undefined);
      await client.cancelQueries({ queryKey: options.queryKey, exact: true });
      await pending;
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it("propagates cancellation through the quote transport after it starts", async () => {
    let started!: (signal: AbortSignal) => void;
    const signalReady = new Promise<AbortSignal>((resolve) => { started = resolve; });
    const fetch = spyOn(api, "getBridgeRoutes").mockImplementation((_input, signal) => {
      if (!signal) throw Error("Missing cancellation signal");
      started(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
      });
    });
    try {
      const options = bridgeRoutesOptions(request);
      const pending = client.fetchQuery(options).catch(() => undefined);
      const signal = await signalReady;
      await client.cancelQueries({ queryKey: options.queryKey, exact: true });
      await pending;
      expect(signal.aborted).toBe(true);
      expect(client.getQueryData(options.queryKey)).toBeUndefined();
    } finally { fetch.mockRestore(); }
  });
});
