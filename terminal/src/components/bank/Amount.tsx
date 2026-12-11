import { formatMinor, isKnownDecimals } from '../../lib/bankApi'
import { Input } from './BankUI'
import { useState } from 'react'
import { isDecimalInput, parsePastedAmount } from '../../lib/bankValidate'
import { amountParts } from './ui'

/** Inline money text at display precision (2 decimals for dollars and other fiat-pegged assets). `full` shows every decimal. Inherits the surrounding type size. */
export function Money({ minor, decimals, symbol, full = false, className = '' }: { minor: string | null | undefined; decimals: number | null | undefined; symbol?: string; full?: boolean; className?: string }) {
  const p = amountParts(minor, decimals, symbol, full)
  const text = p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : symbol ? formatMinor(minor, decimals) : '--'
  return <span className={`bk-num whitespace-nowrap ${className}`}>{text}</span>
}

/** Legacy text amount field. New flows use ui/AmountInput (keypad). */
export function AmountInput({ value, onChange, symbol, decimals, ariaLabel }: { value: string; onChange: (v: string) => void; symbol?: string; decimals: number | null | undefined; ariaLabel?: string }) {
  const [pasteErr, setPasteErr] = useState(false)
  return (
    <div className="relative">
      <Input
        inputMode="decimal"
        autoComplete="off"
        placeholder="0.00"
        value={value}
        aria-label={ariaLabel}
        onChange={(e) => {
          const raw = e.target.value
          // One typed character: a comma is the decimal key. More than one (a paste): never guess, "1,234" is ambiguous.
          const v = raw.length - value.length > 1 ? parsePastedAmount(raw) : raw.replace(',', '.')
          if (v === null) { setPasteErr(true); return }
          setPasteErr(false)
          if (v === '' || isDecimalInput(v)) onChange(v)
        }}
        className="bk-num pr-16"
      />
      {symbol && <span aria-hidden className="absolute right-3 top-1/2 -translate-y-1/2 text-[13px] font-semibold text-[var(--bk-ink-2)]">{symbol}</span>}
      {pasteErr && <p role="alert" className="text-[12px] leading-4 text-[var(--bk-fail)] mt-1.5">Type the amount</p>}
      {isKnownDecimals(decimals) && value.includes('.') && value.split('.')[1].length > decimals && (
        <p className="text-[12px] leading-4 text-[var(--bk-fail)] mt-1.5">{symbol ?? 'This asset'} supports at most {decimals} decimals.</p>
      )}
    </div>
  )
}
