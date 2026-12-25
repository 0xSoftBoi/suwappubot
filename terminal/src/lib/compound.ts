// Typed client + pure parsers for Compound's own public v3 markets API
// (`v3-api.compound.finance`) — first-party, no API key, the same one
// app.compound.finance's own UI queries. (Compound's older v2 API at
// api.compound.finance was shut down in 2023; v3/Comet moved to this host.)
//
// The summary payload doesn't carry the market's base-asset symbol/decimals
// (only USD price and collateral symbols) — the panel resolves that by
// reading the Comet contract's own `baseToken()` on-chain via viem, the same
// "ask the contract" pattern `erouter/quoter.ts` already uses for Curve.

import { scale, toNumber } from './format'

const SUMMARY_URL = 'https://v3-api.compound.finance/market/all-networks/all-contracts/summary'

class CompoundApiError extends Error {}

export const COMPOUND_CHAIN_NAMES: Record<number, string> = {
  1: 'Ethereum',
  10: 'Optimism',
  137: 'Polygon',
  8453: 'Base',
  42161: 'Arbitrum',
  59144: 'Linea',
  534352: 'Scroll',
  5000: 'Mantle',
  130: 'Unichain',
  2020: 'Ronin',
}

export interface CompoundMarket {
  chainId: number
  chainName: string
  cometAddress: string
  supplyAprPct: number | null
  borrowAprPct: number | null
  totalSupplyUsd: number | null
  utilizationPct: number | null
  baseUsdPrice: number | null
  collateralSymbols: string[]
}

function parseMarket(raw: unknown): CompoundMarket | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const chainId = toNumber(row.chain_id)
  const comet = row.comet as Record<string, unknown> | undefined
  const cometAddress = typeof comet?.address === 'string' ? comet.address : ''
  if (chainId === null || !cometAddress) return null
  const collateralRaw = Array.isArray(row.collateral_asset_symbols) ? row.collateral_asset_symbols : []
  return {
    chainId,
    chainName: COMPOUND_CHAIN_NAMES[chainId] ?? `Chain ${chainId}`,
    cometAddress,
    // APRs arrive as plain decimal fractions (e.g. "0.0713" = 7.13%), but
    // `utilization` is passed through as Comet's raw on-chain fixed-point
    // value (`getUtilization()`, scaled 1e18) — confirmed against a live
    // payload: "908621046555114617" / 1e18 = 0.9086 (90.86%), not 9.09e19%.
    supplyAprPct: scale(toNumber(row.supply_apr), 100),
    borrowAprPct: scale(toNumber(row.borrow_apr), 100),
    totalSupplyUsd: toNumber(row.total_supply_value),
    utilizationPct: scale(toNumber(row.utilization), 1e-16),
    baseUsdPrice: toNumber(row.base_usd_price),
    collateralSymbols: collateralRaw.filter((s): s is string => typeof s === 'string'),
  }
}

export function parseCompoundMarkets(payload: unknown): CompoundMarket[] {
  // Not the documented shape: an error, not "Compound has no markets".
  if (!Array.isArray(payload)) throw new CompoundApiError('Compound API returned an unexpected response')
  return payload.map(parseMarket).filter((m): m is CompoundMarket => m !== null)
}

export async function fetchCompoundMarkets(): Promise<CompoundMarket[]> {
  const res = await fetch(SUMMARY_URL)
  if (!res.ok) throw new CompoundApiError(`Compound API ${res.status}`)
  return parseCompoundMarkets(await res.json())
}

export function compoundAppUrl(): string {
  return 'https://app.compound.finance/markets'
}
