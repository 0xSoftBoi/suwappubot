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

  it("keeps sender, recipient and amount out of the external link", () => {
    expect(externalUsdcReview(request, empty, false, false)).toBe(
      "https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/",
    );
  });

  it("never offers a second path while pending, failed or unavailable", () => {
    expect(externalUsdcReview(request, undefined, false, false)).toBeNull();
    expect(externalUsdcReview(request, empty, true, false)).toBeNull();
    expect(externalUsdcReview(request, empty, false, true)).toBeNull();
    const unavailable = [{ provider: "test", reason: "timeout" }];
    expect(externalUsdcReview(request, { routes: [], unavailable }, false, false)).toBeNull();
  });

  it("leaves an existing quote alone", () => {
    const response: BridgeRoutesResponse = {
      routes: [{
        ...request, provider: "test", fromAmount: "250000000", toAmount: "249000000",
        toAmountMin: "248000000", toAmountHuman: 249, feeCostUsd: 1, gasCostUsd: 0,
        totalCostUsd: 1, estimatedTime: 30, settlement: "tx", trustModel: "solver",
        zeroSlippage: false,
      }],
    };
    expect(externalUsdcReview(request, response, false, false)).toBeNull();
  });

  it("checks direction, token, amount and network before providing a link", () => {
    for (const change of [
      { token: "USDT" }, { fromChain: "base" }, { fromChain: "base", toChain: "arbitrum" },
      { toChain: "avalanche" }, { amount: "0" }, { amount: "0.0000001" },
    ]) {
      expect(externalUsdcReview({ ...request, ...change }, empty, false, false)).toBeNull();
    }
  });
});
