import type { SwapToken } from '../types/api'
import { nativeTokenFor, usdcFor } from './quoteTokens'

// The chains wagmi carries a public client for — the intersection where a
// venue panel's "Trade" prefill can actually load a pair into the swap desk.
// Single source of truth for the venue panels.
const SWAP_DESK_SLUGS: Record<number, string> = {
  1: 'ethereum',
  42161: 'arbitrum',
  10: 'optimism',
  137: 'polygon',
  8453: 'base',
  43114: 'avalanche',
  56: 'bsc',
}

export function swapDeskSlugForChainId(chainId: number): string | undefined {
  return SWAP_DESK_SLUGS[chainId]
}

export interface VenueToken {
  symbol: string
  address: string
  decimals: number | null
}

export interface VenuePair {
  base: SwapToken
  quote: SwapToken
}

function toSwapToken(token: VenueToken, slug: string): SwapToken | null {
  if (token.decimals === null || !/^0x[0-9a-fA-F]{40}$/.test(token.address)) return null
  return {
    symbol: token.symbol,
    name: token.symbol,
    address: token.address,
    chain: slug,
    decimals: token.decimals,
  }
}

// Builds the pair a venue's "Trade" button loads into the swap desk, or null
// when it can't be loaded safely: chain the desk doesn't cover, malformed
// address, or unknown decimals (a guessed scale would misprice the amount).
// Without an explicit quote the token is paired against the chain's USDC —
// and USDC itself against the native token, never USDC/USDC.
export function swapDeskPair(chainId: number, token: VenueToken, quote?: VenueToken): VenuePair | null {
  const slug = swapDeskSlugForChainId(chainId)
  if (!slug) return null
  const base = toSwapToken(token, slug)
  if (!base) return null
  if (quote) {
    const quoteToken = toSwapToken(quote, slug)
    return quoteToken ? { base, quote: quoteToken } : null
  }
  const usdc = usdcFor(slug)
  if (base.address.toLowerCase() === usdc.address.toLowerCase()) {
    return { base: nativeTokenFor(slug), quote: usdc }
  }
  return { base, quote: usdc }
}
