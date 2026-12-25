import type { TerminalPerpsOrder } from '../types/api'

// Take-profit / stop-loss helpers shared by the order ticket and the positions
// list. A position's levels are read from the triggers resting on HyperLiquid,
// never from a stored price, so what is shown is what is protecting it.

export type ProtectionKind = 'tp' | 'sl'
export type PerpSide = 'long' | 'short'

export const PROTECTION_LABEL: Record<ProtectionKind, string> = {
  tp: 'take profit',
  sl: 'stop loss',
}

export interface ProtectionLevel {
  // The level that would trigger first when several are resting.
  price: number
  count: number
  // Total size the resting triggers would close.
  coveredSize: number
  coversPosition: boolean
}

export function protectionLevel(
  orders: TerminalPerpsOrder[],
  position: { market: string; side: PerpSide; size: number },
  kind: ProtectionKind,
): ProtectionLevel | null {
  const closingSide = position.side === 'long' ? 'sell' : 'buy'
  const matches = orders.filter(
    (o) =>
      o.market === position.market &&
      o.side === closingSide &&
      o.tpsl === kind &&
      (o.triggerPrice ?? 0) > 0,
  )
  if (matches.length === 0) return null

  const prices = matches.map((o) => o.triggerPrice as number)
  // Price rises into a long's take profit and a short's stop: lowest first.
  const rising = (position.side === 'long') === (kind === 'tp')
  const coveredSize = matches.reduce((sum, o) => sum + o.size, 0)
  return {
    price: rising ? Math.min(...prices) : Math.max(...prices),
    count: matches.length,
    coveredSize,
    coversPosition:
      matches.some((o) => o.wholePosition) || coveredSize >= position.size * 0.999,
  }
}

// Null when the level is usable. HyperLiquid would trigger a level on the wrong
// side of the mark straight away, closing the position.
export function levelProblem(
  kind: ProtectionKind,
  side: PerpSide,
  raw: string,
  mark: number | null,
): string | null {
  const price = Number(raw.trim())
  if (!Number.isFinite(price) || price <= 0) {
    return `Enter the ${PROTECTION_LABEL[kind]} as a price, using digits and a decimal point.`
  }
  if (!mark) return null
  const mustBeAbove = (side === 'long') === (kind === 'tp')
  if (mustBeAbove ? price <= mark : price >= mark) {
    return `A ${side} ${PROTECTION_LABEL[kind]} must be ${mustBeAbove ? 'above' : 'below'} the mark price of $${formatPerpPrice(mark)}.`
  }
  return null
}

// Before fees, funding and slippage.
export function pnlAt(side: PerpSide, entry: number, price: number, size: number): number {
  return (side === 'long' ? 1 : -1) * (price - entry) * size
}

export function formatPerpPrice(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price) || price <= 0) return '—'
  if (price >= 1000) return price.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (price >= 1) {
    return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  }
  return price.toLocaleString('en-US', { maximumSignificantDigits: 5 })
}

export function formatSignedUsd(value: number): string {
  const amount = Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${value >= 0 ? '+' : '−'}$${amount}`
}
