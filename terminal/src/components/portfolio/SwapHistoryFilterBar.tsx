import { useEffect, useId, useRef, useState } from 'react'
import { TerminalButton } from '../foundation'
import {
  activeFilterCount,
  isCalendarDay,
  isDateRangeInvalid,
  RANGE_OPTIONS,
  SORT_OPTIONS,
  STATUS_OPTIONS,
  type SwapHistoryFilters,
} from '../../lib/swapHistoryFilters'

const SEARCH_DELAY_MS = 300

interface FilterBarProps {
  filters: SwapHistoryFilters
  chains: { id: string; name: string }[]
  onChange: (patch: Partial<SwapHistoryFilters>) => void
  onClear: () => void
}

function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <label className="grid min-w-0 gap-0.5">
      <span className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted">
        {label}
      </span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="terminal-input min-h-9 w-full text-[13px] md:w-auto"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  )
}

/** Keeps half-typed dates to itself: "0002-12-01" is a year still being typed. */
function DateField({
  label,
  value,
  invalid,
  describedBy,
  onChange,
}: {
  label: string
  value: string
  invalid: boolean
  describedBy?: string
  onChange: (value: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <label className="grid min-w-0 gap-0.5">
      <span className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted">
        {label}
      </span>
      <input
        type="date"
        value={draft}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          if (!next || isCalendarDay(next)) onChange(next)
        }}
        className="terminal-input min-h-9 w-full text-[13px]"
      />
    </label>
  )
}

function TokenSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const sent = useRef(value)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  // Follow outside changes (Clear filters, back button), not the echo of our own.
  useEffect(() => {
    if (value === sent.current) return
    sent.current = value
    setDraft(value)
  }, [value])

  useEffect(() => {
    const next = draft.trim()
    if (next === sent.current) return
    const timer = setTimeout(() => {
      sent.current = next
      onChangeRef.current(next)
    }, SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [draft])

  return (
    <label className="col-span-2 grid min-w-0 gap-0.5 md:w-40">
      <span className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted">
        Token
      </span>
      <input
        type="search"
        value={draft}
        maxLength={64}
        placeholder="ETH, USDC…"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        className="terminal-input min-h-9 w-full text-[13px]"
      />
    </label>
  )
}

export function SwapHistoryFilterBar({ filters, chains, onChange, onClear }: FilterBarProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const active = activeFilterCount(filters)
  const invalidDates = isDateRangeInvalid(filters)

  const chainOptions = [
    { value: '', label: 'All chains' },
    ...chains.map((chain) => ({ value: chain.id, label: chain.name })),
  ]
  // A shared link can name a chain this user has never swapped on.
  if (filters.chain && !chains.some((chain) => chain.id === filters.chain)) {
    chainOptions.push({ value: filters.chain, label: filters.chain })
  }

  return (
    <div className="border-b border-terminal-border px-3 py-2">
      <div className="flex items-center justify-between gap-2 md:hidden">
        <TerminalButton
          type="button"
          variant="secondary"
          className="min-h-11"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
        >
          {active > 0 ? `Filter and sort (${active})` : 'Filter and sort'}
        </TerminalButton>
        {active > 0 && (
          <TerminalButton type="button" variant="ghost" className="min-h-11" onClick={onClear}>
            Clear filters
          </TerminalButton>
        )}
      </div>

      <div
        id={id}
        role="group"
        aria-label="Filter and sort swaps"
        className={`${open ? 'mt-2 grid' : 'hidden'} grid-cols-2 items-end gap-2 md:mt-0 md:flex md:flex-wrap`}
      >
        <TokenSearch value={filters.token} onChange={(token) => onChange({ token })} />
        <SelectField
          label="Chain"
          value={filters.chain}
          options={chainOptions}
          onChange={(chain) => onChange({ chain })}
        />
        <SelectField
          label="Status"
          value={filters.status}
          options={[{ value: '' as const, label: 'All statuses' }, ...STATUS_OPTIONS]}
          onChange={(status) => onChange({ status })}
        />
        <SelectField
          label="Dates"
          value={filters.range}
          options={RANGE_OPTIONS}
          onChange={(range) => onChange({ range })}
        />
        <SelectField
          label="Sort"
          value={filters.sort}
          options={SORT_OPTIONS}
          onChange={(sort) => onChange({ sort })}
        />
        {filters.range === 'custom' && (
          <>
            <DateField
              label="From"
              value={filters.from}
              invalid={invalidDates}
              describedBy={invalidDates ? `${id}-dates` : undefined}
              onChange={(from) => onChange({ from })}
            />
            <DateField
              label="To"
              value={filters.to}
              invalid={invalidDates}
              describedBy={invalidDates ? `${id}-dates` : undefined}
              onChange={(to) => onChange({ to })}
            />
          </>
        )}
        {active > 0 && (
          <TerminalButton
            type="button"
            variant="ghost"
            className="hidden min-h-9 md:block"
            onClick={onClear}
          >
            Clear filters
          </TerminalButton>
        )}
      </div>
      {invalidDates && (
        <p id={`${id}-dates`} role="alert" className="mt-1.5 text-[12px] text-bear">
          The start date is after the end date.
        </p>
      )}
    </div>
  )
}
