import type { SwapHistoryQuery, SwapHistorySort, SwapHistoryStatus } from '../types/api'

/**
 * Swap history filters <-> URL query. Every key carries the `hist_` prefix so the
 * panel shares the address bar with other features without touching their params.
 */

export type SwapHistoryRange = 'today' | '7d' | '30d' | 'all' | 'custom'

export interface SwapHistoryFilters {
  chain: string
  status: SwapHistoryStatus | ''
  range: SwapHistoryRange
  /** Local calendar days, YYYY-MM-DD, both inclusive. Used when range is custom. */
  from: string
  to: string
  token: string
  sort: SwapHistorySort
}

export const DEFAULT_FILTERS: SwapHistoryFilters = {
  chain: '',
  status: '',
  range: 'all',
  from: '',
  to: '',
  token: '',
  sort: 'newest',
}

export const STATUS_OPTIONS: { value: SwapHistoryStatus; label: string }[] = [
  { value: 'completed', label: 'Completed' },
  { value: 'pending', label: 'Pending' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'unverified', label: 'Unconfirmed' },
]

export const RANGE_OPTIONS: { value: SwapHistoryRange; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'custom', label: 'Custom dates' },
]

export const SORT_OPTIONS: { value: SwapHistorySort; label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'largest', label: 'Largest first' },
  { value: 'best_pnl', label: 'Best PnL first' },
]

const KEYS = Object.keys(DEFAULT_FILTERS) as (keyof SwapHistoryFilters)[]
const paramName = (key: keyof SwapHistoryFilters) => `hist_${key}`

function oneOf<T extends string>(value: string, options: { value: T }[], fallback: T | ''): T | '' {
  return options.find((option) => option.value === value)?.value ?? fallback
}

/** Local midnight at the start of a YYYY-MM-DD day, or null if it isn't a real one. */
function dayStart(day: string, addDays = 0): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return null
  const [year, month, date] = match.slice(1).map(Number)
  // Date rolls 31 February over into March rather than refusing it.
  if (year < 1000 || new Date(year, month - 1, date).getDate() !== date) return null
  return new Date(year, month - 1, date + addDays)
}

export function isCalendarDay(day: string): boolean {
  return dayStart(day) !== null
}

/** Anything unrecognised in the URL falls back to its default. */
export function readFilters(params: URLSearchParams): SwapHistoryFilters {
  const get = (key: keyof SwapHistoryFilters) => params.get(paramName(key))?.trim() ?? ''
  const day = (key: 'from' | 'to') => (isCalendarDay(get(key)) ? get(key) : '')
  return {
    chain: get('chain').slice(0, 50).toLowerCase(),
    status: oneOf(get('status'), STATUS_OPTIONS, ''),
    range: oneOf(get('range'), RANGE_OPTIONS, 'all') || 'all',
    from: day('from'),
    to: day('to'),
    token: get('token').slice(0, 64),
    sort: oneOf(get('sort'), SORT_OPTIONS, 'newest') || 'newest',
  }
}

/** A copy of `params` holding `filters`; every other param is left as it was. */
export function writeFilters(params: URLSearchParams, filters: SwapHistoryFilters): URLSearchParams {
  const next = new URLSearchParams(params)
  for (const key of KEYS) {
    const unused = filters.range !== 'custom' && (key === 'from' || key === 'to')
    if (unused || !filters[key] || filters[key] === DEFAULT_FILTERS[key]) next.delete(paramName(key))
    else next.set(paramName(key), filters[key])
  }
  return next
}

export function hasFilterParams(params: URLSearchParams): boolean {
  return KEYS.some((key) => params.has(paramName(key)))
}

/** Filters that can hide swaps. Sorting never does, so it doesn't count. */
export function activeFilterCount(filters: SwapHistoryFilters): number {
  const dates =
    filters.range === 'custom' ? Boolean(filters.from || filters.to) : filters.range !== 'all'
  return [filters.chain, filters.status, filters.token, dates].filter(Boolean).length
}

export function isDateRangeInvalid(filters: SwapHistoryFilters): boolean {
  return (
    filters.range === 'custom' && !!filters.from && !!filters.to && filters.from > filters.to
  )
}

/**
 * What to ask the server for. Presets start at local midnight, so "Last 7 days" is
 * today plus the six days before it and the query stays the same all day.
 */
export function toQuery(filters: SwapHistoryFilters, now = new Date()): SwapHistoryQuery {
  const daysAgo = (days: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).toISOString()
  const dates: Pick<SwapHistoryQuery, 'from' | 'before'> =
    filters.range === 'today'
      ? { from: daysAgo(0) }
      : filters.range === '7d'
        ? { from: daysAgo(6) }
        : filters.range === '30d'
          ? { from: daysAgo(29) }
          : filters.range === 'custom'
            ? {
                from: dayStart(filters.from)?.toISOString(),
                before: dayStart(filters.to, 1)?.toISOString(),
              }
            : {}
  return {
    chain: filters.chain || undefined,
    status: filters.status || undefined,
    token: filters.token || undefined,
    ...dates,
  }
}
