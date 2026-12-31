import { describe, expect, it } from "bun:test";
import { externalUsdcReview, isBridgeAmount } from "./bridgeAvailability";
import type { BridgeRoutesResponse } from "../types/bridge";

const request = {
  fromChain: "arbitrum",
  toChain: "base",
  token: "USDC",
  amount: "250",
  fromAddress: "private-sender",
  toAddress: "private-recipient",
};

const empty: BridgeRoutesResponse = { routes: [] };

describe("bridge route availability", () => {
  it("only requests positive decimal amounts", () => {
    for (const value of ["", "0", "0.0", " ", "-2", "1e2", "1.2.3", "2USDC", "Infinity"]) {
      expect(isBridgeAmount(value)).toBe(false);
    }
    for (const value of [".1", "1.", "12", "0.000001"]) {
      expect(isBridgeAmount(value)).toBe(true);
    }
  });

  function quoted(pair = request): BridgeRoutesResponse {
    return {
      routes: [{
        ...pair, provider: "test", fromAmount: "250000000", toAmount: "249000000",
        toAmountMin: "248000000", toAmountHuman: 249, feeCostUsd: 1, gasCostUsd: 0,
        totalCostUsd: 1, estimatedTime: 30, settlement: "tx", trustModel: "solver",
        zeroSlippage: false,
      }],
    };
  }

  for (const [fromChain, toChain] of [
    ["arbitrum", "base"], ["arbitrum", "ethereum"], ["ethereum", "base"],
    ["base", "ethereum"], ["polygon", "base"], ["base", "polygon"],
  ]) {
    it(`only includes the ${fromChain} to ${toChain} market in the URL`, () => {
      const pair = { ...request, fromChain, toChain };
      expect(externalUsdcReview(pair, quoted(pair), false, false)).toBe(
        `https://www.bitpont.com/bridge/${fromChain}/usdc/${toChain}/usdc/`,
      );
    });
  }

  it("requires a matching positive quote even when the response is successful", () => {
    expect(externalUsdcReview(request, undefined, false, false)).toBeNull();
    expect(externalUsdcReview(request, empty, false, false)).toBeNull();
    const wrongChain = quoted({ ...request, toChain: "ethereum" });
    expect(externalUsdcReview(request, wrongChain, false, false)).toBeNull();
    const zero = quoted();
    zero.routes[0].toAmountMin = "0";
    expect(externalUsdcReview(request, zero, false, false)).toBeNull();
  });

  it("rejects a quote for a different input amount on the same pair", () => {
    const stale = quoted();
    for (const amount of ["249.999999", "250.000001", "251", "0.000001"]) {
      expect(externalUsdcReview({ ...request, amount }, stale, false, false)).toBeNull();
    }
    expect(externalUsdcReview({ ...request, amount: "0250.000000" }, stale, false, false)).not.toBeNull();
  });

  it("matches input in exact USDC base units without floating-point rounding", () => {
    const large = quoted();
    large.routes[0].fromAmount = "9007199254740992000001";
    expect(externalUsdcReview({ ...request, amount: "9007199254740992.000001" }, large, false, false)).not.toBeNull();
    expect(externalUsdcReview({ ...request, amount: "9007199254740992.000002" }, large, false, false)).toBeNull();
    const atomic = quoted();
    atomic.routes[0].fromAmount = "1";
    atomic.routes[0].toAmount = "1";
    atomic.routes[0].toAmountMin = "1";
    expect(externalUsdcReview({ ...request, amount: ".000001" }, atomic, false, false)).not.toBeNull();
  });

  it("rejects a malformed or contradictory quote minimum", () => {
    for (const toAmount of ["0", "NaN", "247999999", "249000000.0"]) {
      const inconsistent = quoted();
      inconsistent.routes[0].toAmount = toAmount;
      expect(externalUsdcReview(request, inconsistent, false, false)).toBeNull();
    }
  });

  it("hides comparisons on pending, failed or unavailable results with cached quotes", () => {
    expect(externalUsdcReview(request, quoted(), true, false)).toBeNull();
    expect(externalUsdcReview(request, quoted(), false, true)).toBeNull();
    const unavailable = [{ provider: "test", reason: "timeout" }];
    expect(externalUsdcReview(request, { ...quoted(), unavailable }, false, false)).toBeNull();
  });

  it("checks direction, token, amount and network before providing a link", () => {
    for (const change of [
      { token: "USDT" }, { fromChain: "base" }, { fromChain: "base", toChain: "arbitrum" },
      { toChain: "avalanche" }, { amount: "0" }, { amount: "0.0000001" },
    ]) {
      const pair = { ...request, ...change };
      expect(externalUsdcReview(pair, quoted(pair), false, false)).toBeNull();
    }
  });
});
