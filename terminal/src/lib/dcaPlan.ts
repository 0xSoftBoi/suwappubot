// Amounts and dates for recurring buys. Amounts stay decimal text and are
// multiplied as integers, so the total shown is exactly what the plan can spend.

const AMOUNT = /^(\d{1,7})(?:\.(\d{1,18}))?$/

export function isPlanAmount(value: string): boolean {
  return AMOUNT.test(value.trim()) && Number(value) > 0
}

/** amount × count as decimal text, or null when the amount is not valid. */
export function planTotal(amount: string, count: number): string | null {
  const match = AMOUNT.exec(amount.trim())
  if (!match || !Number.isInteger(count) || count < 1) return null
  const fraction = match[2] ?? ''
  const digits = (BigInt(match[1] + fraction) * BigInt(count))
    .toString()
    .padStart(fraction.length + 1, '0')
  if (!fraction) return digits
  const whole = digits.slice(0, -fraction.length)
  const rest = digits.slice(-fraction.length).replace(/0+$/, '')
  return rest ? `${whole}.${rest}` : whole
}

/** Expected time of buy number `index` (0 is the first, which runs at once). */
export function planDate(start: number, intervalHours: number, index: number): Date {
  return new Date(start + index * intervalHours * 3_600_000)
}

export function formatPlanDate(value: Date | string | null | undefined): string {
  if (!value) return '—'
  const date = typeof value === 'string' ? new Date(value) : value
  if (Number.isNaN(date.getTime())) return '—'
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** Decimal text with thousands separators; "—" when unknown. */
export function formatPlanAmount(value: string | null | undefined, symbol: string): string {
  if (value == null) return '—'
  const [whole, fraction] = value.split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${grouped}${fraction ? `.${fraction}` : ''} ${symbol}`
}

export function describeInterval(hours: number): string {
  if (hours === 1) return 'Every hour'
  if (hours === 24) return 'Every day'
  if (hours === 168) return 'Every week'
  return hours % 24 === 0 ? `Every ${hours / 24} days` : `Every ${hours} hours`
}

export function planErrorText(error: unknown, fallback: string): string {
  const detail = (error as { detail?: unknown } | null)?.detail
  return typeof detail === 'string' && detail ? detail : fallback
}

/** Names one create request, so a retry can never start a second plan. */
export function newPlanKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
