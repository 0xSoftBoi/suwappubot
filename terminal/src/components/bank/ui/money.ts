/** Money semantics shared by every bank primitive. Spec: docs/plans/neobank-design-direction.md section c. */
import { isKnownDecimals } from '../../../lib/bankApi'

export type MoneyState = 'done' | 'pending' | 'failed' | 'held' | 'attention'
export type Direction = 'in' | 'out'

const STATE: Record<string, MoneyState> = {
  confirmed: 'done', completed: 'done', complete: 'done', paid: 'done', claimed: 'done', executed: 'done', active: 'done', released: 'done', ok: 'done', in_sync: 'done', approved: 'done', sent: 'done',
  pending: 'pending', submitted: 'pending', processing: 'pending', pending_settlement: 'pending', executing: 'pending', scheduled: 'pending',
  failed: 'failed', rejected: 'failed', reversed: 'failed', canceled: 'failed', cancelled: 'failed', void: 'failed', expired: 'failed', drift: 'failed',
  funded: 'held', frozen: 'held', pledged: 'held', paused: 'held',
  warn: 'attention', overdue: 'attention', disputed: 'attention', partial: 'attention', draft: 'attention', open: 'attention', needs_approval: 'attention', critical: 'failed',
}

const LABEL: Record<string, string> = {
  pending: 'Pending', submitted: 'Pending', processing: 'Processing', pending_settlement: 'Settling', executing: 'Sending', scheduled: 'Scheduled',
  failed: 'Failed', rejected: 'Declined', reversed: 'Reversed', canceled: 'Cancelled', cancelled: 'Cancelled', void: 'Cancelled', expired: 'Expired', drift: 'Out of sync', critical: 'At risk',
  funded: 'Held', frozen: 'Frozen', pledged: 'Held', paused: 'Paused',
  warn: 'Watch', overdue: 'Overdue', disputed: 'Disputed', partial: 'Partly paid', draft: 'Draft', open: 'Open', needs_approval: 'Needs approval',
}

/** Maps any server status to a money state. Unknown statuses read as pending, never as a raw enum. */
export function moneyState(status: string | null | undefined): MoneyState {
  if (!status) return 'done'
  return STATE[status] ?? 'pending'
}

/** Human label for a non-done status, or null when no pill should render. */
export function statusLabel(status: string | null | undefined): string | null {
  if (!status || moneyState(status) === 'done') return null
  return LABEL[status] ?? 'Processing'
}

const CHAINS: Record<string, string> = { base: 'Base', tempo: 'Tempo', ethereum: 'Ethereum', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon', solana: 'Solana', bsc: 'BNB Chain', avalanche: 'Avalanche', tron: 'Tron' }
export const chainName = (slug: string | null | undefined) => (slug ? CHAINS[slug] ?? slug.charAt(0).toUpperCase() + slug.slice(1) : '')

const FIAT_SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', SGD: 'S$', AUD: 'A$', CAD: 'C$', BRL: 'R$', MXN: 'MX$' }
const PEG: Record<string, string> = { USDC: 'USD', USDT: 'USD', PYUSD: 'USD', USDG: 'USD', DAI: 'USD', pathUSD: 'USD', EURC: 'EUR', EURT: 'EUR', BRZ: 'BRL', XSGD: 'SGD', MXNB: 'MXN', JPYC: 'JPY' }

/** Fiat symbol for an asset pegged to (or equal to) a fiat currency, else null. */
export function fiatSymbol(asset: string | null | undefined): string | null {
  if (!asset) return null
  const fiat = PEG[asset] ?? asset.toUpperCase()
  return FIAT_SYMBOL[fiat] ?? null
}

/** Display precision: 2 for fiat/stables, 8 BTC, 6 ETH, 4 otherwise. */
export function displayDecimals(asset: string | null | undefined, decimals: number): number {
  if (fiatSymbol(asset)) return Math.min(2, decimals)
  const a = (asset ?? '').toUpperCase()
  if (a.includes('BTC')) return Math.min(8, decimals)
  if (a.includes('ETH')) return Math.min(6, decimals)
  return Math.min(4, decimals)
}

export interface AmountParts { whole: string; frac: string; exact: boolean; symbol: string | null; code: string | null }

/** Splits a minor-unit amount into display parts without floating point. */
export function amountParts(minor: string | null | undefined, decimals: number | null | undefined, asset?: string | null, full = false): AmountParts | null {
  if (typeof minor !== 'string' || !/^\d+$/.test(minor) || !isKnownDecimals(decimals)) return null
  const v = BigInt(minor)
  const base = 10n ** BigInt(decimals)
  const allFrac = decimals ? (v % base).toString().padStart(decimals, '0') : ''
  const keep = full ? decimals : displayDecimals(asset, decimals)
  const minFrac = fiatSymbol(asset) ? Math.min(2, decimals) : 0
  let frac = allFrac.slice(0, keep)
  if (frac.length > minFrac) frac = frac.replace(/0+$/, '').padEnd(minFrac, '0')
  const exact = allFrac.slice(keep).replace(/0+$/, '') === ''
  const whole = (v / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const symbol = fiatSymbol(asset)
  return { whole, frac, exact, symbol, code: symbol ? null : asset ?? null }
}

/** "Today" / "Yesterday" / "Wed 26 Nov" / "November 2026" group header for a timestamp. */
export function dateGroup(iso: string, now = new Date()): string {
  const d = new Date(iso)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(now) - day(d)) / 86400000)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Yesterday'
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

export const rowTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

export function groupByDate<T>(items: T[], getIso: (t: T) => string): Array<{ label: string; items: T[] }> {
  const out: Array<{ label: string; items: T[] }> = []
  for (const it of items) {
    const label = dateGroup(getIso(it))
    const last = out[out.length - 1]
    if (last && last.label === label) last.items.push(it)
    else out.push({ label, items: [it] })
  }
  return out
}

export const shortAddress = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)
