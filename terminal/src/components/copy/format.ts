export function truncateAddress(address: string): string {
  if (address.length <= 12) return address
  return `${address.slice(0, 6)}...${address.slice(-4)}`
}

/** Signed USD, or an em dash when the server has no result to report. */
export function formatPnl(value: number | null | undefined): string {
  if (value == null) return '—'
  const prefix = value >= 0 ? '+' : '-'
  return `${prefix}$${Math.abs(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function pnlClass(value: number | null | undefined): string {
  if (value == null) return 'text-terminal-text-muted'
  return value >= 0 ? 'text-bull' : 'text-bear'
}

export function formatUsd(value: number | null | undefined): string {
  if (value == null) return '—'
  return `$${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
}

export function formatRate(value: number | null | undefined): string {
  return value == null ? '—' : `${value.toFixed(1)}%`
}

// The API sends UTC timestamps without a zone; without the "Z" a browser would
// read them as local time.
function parseUtc(timestamp: string): number {
  return new Date(/(Z|[+-]\d\d:?\d\d)$/.test(timestamp) ? timestamp : `${timestamp}Z`).getTime()
}

export function timeAgo(timestamp: string): string {
  const then = parseUtc(timestamp)
  if (Number.isNaN(then)) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function copyErrorMessage(error: unknown): string {
  const fallback = 'That did not go through. Please try again.'
  const detail =
    error && typeof error === 'object' && 'detail' in error
      ? (error as { detail?: unknown }).detail
      : undefined
  if (typeof detail === 'string' && detail) return detail
  // Validation errors arrive as a list of { msg }.
  const first = Array.isArray(detail) ? (detail[0] as { msg?: unknown } | undefined)?.msg : undefined
  if (typeof first === 'string') return first.replace(/^Value error, /, '')
  return error instanceof Error && error.message ? error.message : fallback
}
