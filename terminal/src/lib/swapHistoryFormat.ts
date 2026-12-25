import type { SwapPnlUnknownReason } from '../types/api'

/** Shown wherever a value is not known. Never a zero, never a guess. */
export const UNKNOWN = '—'

export function formatUsd(value: number | null | undefined, signed = false): string {
  if (value == null || !Number.isFinite(value)) return UNKNOWN
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : signed && value > 0 ? '+' : ''
  if (abs > 0 && abs < 0.01) return `${sign}<$0.01`
  return `${sign}$${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatAmount(amount: string | null): string {
  const value = amount === null ? NaN : Number(amount)
  if (!Number.isFinite(value)) return UNKNOWN
  if (value > 0 && value < 0.000001) return '<0.000001'
  return value.toLocaleString(undefined, { maximumSignificantDigits: value >= 1000 ? 9 : 6 })
}

/** Some rows carry a token's contract address where a symbol should be. */
export function formatToken(token: string): string {
  return token.length > 14 ? shorten(token) : token
}

export function shorten(value: string): string {
  return value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value
}

export function formatDateTime(iso: string | null): string {
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return UNKNOWN
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return UNKNOWN
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function pnlTone(value: number | null): string {
  if (value === null || value === 0) return 'text-terminal-text-secondary'
  return value > 0 ? 'text-bull' : 'text-bear'
}

const PNL_UNKNOWN_TEXT: Record<SwapPnlUnknownReason, string> = {
  not_completed: 'Profit is only counted once a swap completes.',
  purchase: 'You bought with a dollar stablecoin. Profit is counted when you sell.',
  no_cost_basis: "These tokens weren't bought through Suwappu, so their cost isn't known.",
  partial_cost_basis:
    "Part of what you sold wasn't bought through Suwappu, so its cost isn't known.",
  unpriced_cost_basis: "There's no reliable dollar price for when you bought these tokens.",
  no_usd_value: "There's no reliable dollar price recorded for this swap.",
  history_too_long: 'Your history is too long to work out profit for each swap.',
}

export function pnlUnknownText(reason: SwapPnlUnknownReason | null): string {
  return (reason && PNL_UNKNOWN_TEXT[reason]) || "Profit isn't known for this swap."
}
