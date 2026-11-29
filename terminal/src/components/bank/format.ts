/** Plain-text formatting shared by every bank screen: money in sentences, dates, account names. One implementation each. */
import type { BankAccount } from '../../lib/bankApi'
import { amountParts, chainName } from './ui'
import { humanizeKey } from './humanError'

/** Plain text money at display precision: "$25.50" or "25.50 EURC". `trim` drops a trailing .00 ("$200"). */
export function moneyText(minor: string | null | undefined, decimals: number | null | undefined, asset?: string | null, trim = false): string {
  const p = amountParts(minor, decimals, asset)
  if (!p) return '--'
  const frac = trim && /^0*$/.test(p.frac) ? '' : p.frac
  return `${p.symbol ?? ''}${p.whole}${frac ? '.' + frac : ''}${p.code ? ' ' + p.code : ''}`
}

/** Exact amount text for review/confirm labels: every entered digit, trailing zeros trimmed (min 2 decimals for fiat). Never truncates. */
export function exactMoneyText(minor: string | null | undefined, decimals: number | null | undefined, asset?: string | null): string {
  const p = amountParts(minor, decimals, asset, true)
  if (!p) return '--'
  return `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}`
}

/** "28 Nov", with the year only when it is not this year. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}

/** "28 Nov 2026", always with the year. */
export function longDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function inDays(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - Date.now()
  if (Number.isNaN(ms)) return ''
  if (ms <= 0) return 'expired'
  const h = Math.round(ms / 3_600_000)
  return h < 48 ? `in ${Math.max(1, h)} h` : `in ${Math.round(h / 24)} days`
}

export const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

/** Person-readable account name: the label the user gave it, else its kind ("Checking"). */
export const accountName = (a: Pick<BankAccount, 'label' | 'kind'>) => a.label || humanizeKey(a.kind)
/** "USDC on Base" */
export const networkLine = (asset: string, chain: string) => `${asset} on ${chainName(chain)}`
export const accountMeta = (a: Pick<BankAccount, 'asset' | 'chain'>) => networkLine(a.asset, a.chain)
export const accountLabel = (a: Pick<BankAccount, 'label' | 'kind' | 'asset' | 'chain'>) => `${accountName(a)} · ${accountMeta(a)}`
