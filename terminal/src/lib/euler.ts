// Typed client + pure parsers for Euler's own public Data API V3
// (`v3.euler.finance/v3`) — first-party, no API key, CORS-open, documented
// at docs.euler.finance ("Euler Data API V3"). Confirmed live:
// `GET /v3/evk/vaults?chainId=&limit=&offset=` returns EVK lending vaults
// with a `{data, meta}` envelope; `meta.total` drives pagination since the
// API caps `limit` at 100 per page. The documented `sort=-totalSupplyUsd`
// param doesn't actually order results (verified against a live response),
// so vaults are paged in full per chain and sorted client-side instead.
//
// Units, per Euler's OpenAPI schema (v3.euler.finance/v3/openapi.json):
// `supplyApy`/`borrowApy` are already percent numbers (5.12 = 5.12%), while
// `utilization` is a 0-1 ratio. `totalSupplyUsd` is null, not 0, when the
// vault's asset has no usable price.

import { byNumberDesc, scale, toDecimals, toNumber } from './format'

const API_BASE = 'https://v3.euler.finance/v3'
const PAGE_SIZE = 100

class EulerApiError extends Error {}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url)
  if (!res.ok) throw new EulerApiError(`Euler API ${res.status}`)
  return res.json()
}

// Chains Euler lists that overlap with the terminal's swap desk (Polygon
// currently has zero Euler vaults, so it's excluded here even though the
// swap desk supports it).
export const EULER_CHAINS: { id: number; label: string }[] = [
  { id: 1, label: 'Ethereum' },
  { id: 8453, label: 'Base' },
  { id: 42161, label: 'Arbitrum' },
  { id: 56, label: 'BSC' },
  { id: 43114, label: 'Avalanche' },
]

export interface EulerVault {
  address: string
  name: string
  symbol: string
  chainId: number
  assetSymbol: string
  assetAddress: string
  assetDecimals: number | null
  tvlUsd: number | null
  supplyApyPct: number | null
  borrowApyPct: number | null
  utilizationPct: number | null
}

function parseVault(raw: unknown): EulerVault | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const address = typeof row.address === 'string' ? row.address : ''
  const chainId = Number(row.chainId)
  if (!address || !Number.isFinite(chainId)) return null
  const asset = row.asset as Record<string, unknown> | undefined
  return {
    address,
    name: typeof row.name === 'string' && row.name ? row.name : address.slice(0, 10),
    symbol: typeof row.symbol === 'string' ? row.symbol : '',
    chainId,
    assetSymbol: typeof asset?.symbol === 'string' && asset.symbol ? asset.symbol : '?',
    assetAddress: typeof asset?.address === 'string' ? asset.address : '',
    assetDecimals: toDecimals(asset?.decimals),
    tvlUsd: toNumber(row.totalSupplyUsd),
    supplyApyPct: toNumber(row.supplyApy),
    borrowApyPct: toNumber(row.borrowApy),
    utilizationPct: scale(toNumber(row.utilization), 100),
  }
}

export function parseEulerVaultsPage(payload: unknown): { vaults: EulerVault[]; total: number } {
  // Not the documented envelope: an error, not "Euler has no vaults here".
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  if (!Array.isArray(obj.data)) throw new EulerApiError('Euler API returned an unexpected response')
  const vaults = obj.data.map(parseVault).filter((v): v is EulerVault => v !== null)
  const meta = obj.meta as Record<string, unknown> | undefined
  return { vaults, total: toNumber(meta?.total) ?? vaults.length }
}

// Fetches every vault for the chain (Euler caps `limit` at 100/page; a chain
// tops out around 130 vaults today, so this is at most two round trips) and
// ranks by TVL client-side, since the API's documented sort param doesn't
// actually order the response.
export async function fetchEulerVaults(chainId: number): Promise<EulerVault[]> {
  const first = parseEulerVaultsPage(
    await getJson(`${API_BASE}/evk/vaults?chainId=${chainId}&limit=${PAGE_SIZE}&offset=0`),
  )
  let vaults = first.vaults
  for (let offset = PAGE_SIZE; offset < first.total; offset += PAGE_SIZE) {
    const page = parseEulerVaultsPage(
      await getJson(`${API_BASE}/evk/vaults?chainId=${chainId}&limit=${PAGE_SIZE}&offset=${offset}`),
    )
    vaults = vaults.concat(page.vaults)
  }
  return vaults.sort((a, b) => byNumberDesc(a.tvlUsd, b.tvlUsd))
}

export function eulerVaultUrl(chainId: number, address: string): string {
  return `https://app.euler.finance/vault/${address}?chainId=${chainId}`
}
