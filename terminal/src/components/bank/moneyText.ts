import { amountParts } from './ui'

/** Plain-text money for review rows and sentences: "$25.50" or "25.50 EURC". Display precision only. */
export function moneyText(minor: string | null | undefined, decimals: number | null | undefined, asset?: string | null): string {
  const p = amountParts(minor, decimals, asset)
  if (!p) return '--'
  return `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}`
}
