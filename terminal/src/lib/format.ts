// Number parsing and compact USD / percent formatting shared by the venue
// panels (Curve, Lido, Aave, Compound, Euler, Yearn, Uniswap, PancakeSwap).
// Not the same convention as `marketDataFormat.ts`'s `formatCompactUsd` —
// that one is scoped to the proprietary market-data store panel (uppercase
// B/M/K, nullable string input); this one matches what Curve's panel has
// used since it shipped (lowercase t/b/m/k).

// A figure the protocol's API did not send stays null all the way to the
// screen, where it renders as a dash. It must never become a zero: "$0" and
// "0.00%" are claims about a market, not placeholders.
export const NO_VALUE = '—'

export function toNumber(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// ERC-20 decimals. Null (not a default of 18) when missing or malformed, so a
// token with unknown units is never handed to the swap desk.
export function toDecimals(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255 ? value : null
}

export function scale(value: number | null, factor: number): number | null {
  return value === null ? null : value * factor
}

// Descending comparator that keeps unknown figures at the bottom.
export function byNumberDesc(a: number | null, b: number | null): number {
  if (a === null) return b === null ? 0 : 1
  if (b === null) return -1
  return b - a
}

export function compactUsd(value: number | null): string {
  if (value === null) return NO_VALUE
  const sign = value < 0 ? '-' : ''
  const magnitude = Math.abs(value)
  if (magnitude >= 1e12) return `${sign}$${(magnitude / 1e12).toFixed(2)}t`
  if (magnitude >= 1e9) return `${sign}$${(magnitude / 1e9).toFixed(2)}b`
  if (magnitude >= 1e6) return `${sign}$${(magnitude / 1e6).toFixed(2)}m`
  if (magnitude >= 1e3) return `${sign}$${(magnitude / 1e3).toFixed(2)}k`
  if (magnitude === 0) return '$0'
  return `${sign}$${magnitude.toFixed(2)}`
}

export function percent(value: number | null): string {
  return value === null ? NO_VALUE : `${value.toFixed(2)}%`
}
