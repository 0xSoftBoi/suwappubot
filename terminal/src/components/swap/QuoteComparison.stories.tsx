import type { Meta, StoryObj } from "@storybook/react-vite";
import { QuoteComparison } from "./QuoteComparison";
import type { SwapQuote } from "../../types/api";

const baseQuote: SwapQuote = {
  id: "q-1",
  fromToken: {
    symbol: "WETH",
    name: "Wrapped Ether",
    address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    chain: "ethereum",
    decimals: 18,
  },
  toToken: {
    symbol: "USDC",
    name: "USD Coin",
    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    chain: "ethereum",
    decimals: 6,
  },
  fromAmount: "10",
  toAmount: "18809.375976",
  fromAmountUsd: 18831.5,
  toAmountUsd: 18809.37,
  exchangeRate: 1880.9376,
  priceImpact: 0.04,
  estimatedGas: "0.081",
  gasUsd: 0.081,
  route: "propamm_titan",
  expiresAt: new Date(0).toISOString(),
  minReceived: "18715.329",
  slippage: 0.5,
  estimatedDuration: 15,
} as SwapQuote;

const meta = {
  title: "Swap/QuoteComparison",
  component: QuoteComparison,
  parameters: { layout: "centered" },
} satisfies Meta<typeof QuoteComparison>;

export default meta;
type Story = StoryObj<typeof meta>;

/** PropAMM wins with a measurable edge — label + savings row both visible. */
export const PropAmmWinsWithSavings: Story = {
  args: {
    quote: {
      ...baseQuote,
      priceImprovementUsd: 4.72,
      runnerUpProvider: "kyberswap",
    } as SwapQuote,
  },
};

/** No runner-up raced: the savings row must disappear entirely. */
export const NoSavingsRow: Story = {
  args: {
    quote: {
      ...baseQuote,
      route: "kyberswap",
      priceImprovementUsd: null,
      runnerUpProvider: null,
    } as SwapQuote,
  },
};

/** Sub-cent edge is suppressed — "$0.00 saved" would read as broken. */
export const SubCentEdgeSuppressed: Story = {
  args: {
    quote: {
      ...baseQuote,
      priceImprovementUsd: 0.004,
      runnerUpProvider: "lifi",
    } as SwapQuote,
  },
};

/** Unknown venue id falls back to the raw string rather than blanking. */
export const UnknownVenueFallback: Story = {
  args: {
    quote: {
      ...baseQuote,
      route: "some_new_venue",
      priceImprovementUsd: 12.5,
      runnerUpProvider: "0x_crosschain",
    } as SwapQuote,
  },
};

/** Bridge then swap: the route opens into a timeline with a dashed bridge leg. */
export const CrossChainRoute: Story = {
  args: {
    quote: {
      ...baseQuote,
      route: "lifi",
      fromToken: { ...baseQuote.toToken, chain: "base" },
      toToken: { ...baseQuote.toToken, symbol: "ARB", chain: "arbitrum" },
      estimatedDuration: 6,
      routeFeeUsd: 0.5,
      routeSteps: [
        {
          kind: "bridge",
          provider: "Across",
          fromToken: "USDC",
          toToken: "USDC",
          fromChain: "base",
          toChain: "arbitrum",
          fromAmount: "99.6",
          toAmount: "99.5",
          estimatedSeconds: 4,
          feeUsd: 0.1,
        },
        {
          kind: "swap",
          provider: "Uniswap",
          fromToken: "USDC",
          toToken: "ARB",
          fromChain: "arbitrum",
          toChain: "arbitrum",
          fromAmount: "99.5",
          toAmount: "123.45",
          estimatedSeconds: 2,
          feeUsd: 0,
        },
      ],
    } as SwapQuote,
  },
};

/** One token split across two venues; fees and time unknown, so shown as "—". */
export const SplitRoute: Story = {
  args: {
    quote: {
      ...baseQuote,
      route: "kyberswap",
      routeFeeUsd: null,
      routeSteps: [
        {
          kind: "swap",
          provider: "Uniswap V3",
          fromToken: "WETH",
          toToken: "USDC",
          fromChain: "ethereum",
          toChain: "ethereum",
          percent: 60,
        },
        {
          kind: "swap",
          provider: "Curve",
          fromToken: "WETH",
          toToken: "USDC",
          fromChain: "ethereum",
          toChain: "ethereum",
          percent: 40,
        },
      ],
    } as SwapQuote,
  },
};
