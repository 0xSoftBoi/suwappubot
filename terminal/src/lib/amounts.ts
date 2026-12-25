/**
 * Amounts and timestamps that arrive from the API as strings: never render a
 * scientific-notation amount, never parse a timezone-less timestamp as local.
 */

const MAX_DISPLAY_DECIMALS = 8
const MAX_SIGNIFICANT_FOR_TINY = 6

/** Render a numeric string / number as a plain decimal — never `1e-7`. */
export function formatTokenAmount(
  value: string | number | null | undefined,
  opts: { maxDecimals?: number } = {},
): string {
  if (value === null || value === undefined) return ''
  const raw = typeof value === 'number' ? String(value) : value.trim()
  if (raw === '') return ''
  const num = Number(raw)
  if (!Number.isFinite(num)) return raw
  if (num === 0) return '0'

  const maxDecimals = opts.maxDecimals ?? MAX_DISPLAY_DECIMALS
  const abs = Math.abs(num)
  let text: string
  if (abs >= 1e15) {
    // toFixed switches to exponent form at 1e21; format without grouping instead.
    text = BigInt(Math.trunc(num)).toString()
  } else if (abs >= 1) {
    text = num.toFixed(Math.min(maxDecimals, 6))
  } else if (abs >= 10 ** -maxDecimals) {
    text = num.toFixed(maxDecimals)
  } else {
    // Sub-display-precision amounts (0.00000004 ETH): keep the leading
    // significant digits instead of collapsing to "0".
    text = num.toFixed(Math.min(20, -Math.floor(Math.log10(abs)) + MAX_SIGNIFICANT_FOR_TINY - 1))
  }
  if (text.includes('.')) text = text.replace(/\.?0+$/, '')
  return text === '' || text === '-' ? '0' : text
}

const NAIVE_ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/

/**
 * Parse a server timestamp to epoch ms. Naive ISO strings (no `Z` / offset)
 * are treated as UTC — `new Date()` would treat them as local time, which
 * made every quote look expired for users east of UTC.
 */
export function parseServerTimestamp(iso: string | null | undefined): number {
  if (!iso) return NaN
  const trimmed = iso.trim()
  if (NAIVE_ISO.test(trimmed)) {
    return Date.parse(trimmed.replace(' ', 'T') + 'Z')
  }
  return Date.parse(trimmed)
}
