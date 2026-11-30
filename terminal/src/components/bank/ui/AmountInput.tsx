import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { amountParts, fiatSymbol } from './money'
import { telegramSelectionHaptic } from '../../../lib/telegramHaptics'
import { isDecimalInput, parsePastedAmount } from '../../../lib/bankValidate'
import { useTypingPointer } from './layout'
import { triggerPrimary } from './telegram'

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'del'] as const

/** In-app keypad so the OS keyboard never covers Telegram's MainButton. */
export function Keypad({ onKey, decimalsAllowed = true, compact = false }: { onKey: (k: string) => void; decimalsAllowed?: boolean; compact?: boolean }) {
  const timer = useRef<number | null>(null)
  return (
    <div className="grid grid-cols-3 gap-2 px-4" role="group" aria-label="Keypad">
      {KEYS.map((k) => (
        <button
          key={k}
          type="button"
          disabled={k === '.' && !decimalsAllowed}
          aria-label={k === 'del' ? 'Delete' : k === '.' ? 'Decimal point' : k}
          onClick={() => { telegramSelectionHaptic(); onKey(k) }}
          onPointerDown={() => { if (k === 'del') timer.current = window.setTimeout(() => onKey('clear'), 550) }}
          onPointerUp={() => { if (timer.current) window.clearTimeout(timer.current) }}
          onPointerLeave={() => { if (timer.current) window.clearTimeout(timer.current) }}
          className={`bk-press bk-focus ${compact ? 'h-12' : 'h-14'} rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] text-[24px] font-medium bk-num text-[var(--bk-ink)] grid place-items-center disabled:text-[var(--bk-ink-3)] active:bg-[var(--bk-raised)]`}
        >
          {k === 'del' ? <Icon name="backspace" /> : k}
        </button>
      ))}
    </div>
  )
}

export function applyKey(value: string, k: string, decimals: number): string {
  if (k === 'clear') return ''
  if (k === 'del') return value.slice(0, -1)
  if (k === '.' && (value.includes('.') || decimals === 0)) return value
  let next = value === '0' && k !== '.' ? k : value + k
  if (next === '.') next = '0.'
  if (!isDecimalInput(next)) return value
  const frac = next.split('.')[1]
  if (frac && frac.length > decimals) return value
  return next
}

/** Amount-first entry: account chip, big value, helper line, keypad. Pass `availableMinor` to get the over-balance state. */
export function AmountInput({ value, onChange, asset, decimals, account, availableMinor, helper, error, compact = false }: {
  value: string; onChange: (v: string) => void; asset: string; decimals: number
  account?: { label: string; onPick: () => void }; availableMinor?: string | null; helper?: React.ReactNode; error?: string | null
  /** 48px keys and tighter gaps, for sheets and short viewports. */
  compact?: boolean
}) {
  const sym = fiatSymbol(asset)
  const typing = useTypingPointer()
  const field = useRef<HTMLInputElement>(null)
  const [pasteErr, setPasteErr] = useState(false)
  useEffect(() => { setPasteErr(false) }, [value])
  useEffect(() => { const a = document.activeElement; if (typing && (!a || a === document.body)) field.current?.focus({ preventScroll: true }) }, [typing])
  // Desktop typing goes through applyKey, the same function the keypad uses: exact digit strings, never a float.
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === 'Enter') { if (triggerPrimary()) e.preventDefault(); return }
    const k = /^\d$/.test(e.key) ? e.key : e.key === '.' || e.key === ',' ? '.' : e.key === 'Backspace' ? 'del' : e.key === 'Delete' ? 'clear' : null
    if (k) { e.preventDefault(); onChange(applyKey(value, k, decimals)) } else if (e.key.length === 1) e.preventDefault()
  }
  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault()
    const t = e.clipboardData.getData('text').trim()
    // Never guess: "1,234" is ambiguous, so it is rejected instead of silently becoming 1.234.
    const norm = parsePastedAmount(t)
    let v = ''
    if (norm !== null) for (const ch of norm) v = applyKey(v, ch, decimals)
    if (norm === null || v !== norm) { setPasteErr(true); return }
    setPasteErr(false); onChange(v)
  }
  const over = availableMinor != null && value !== '' && toMinor(value, decimals) > BigInt(availableMinor)
  const maxOnly = availableMinor != null && over ? <button type="button" className="ml-2 text-[var(--bk-accent)] font-semibold" onClick={() => onChange(trimMax(availableMinor, decimals, decimals))}>Use max</button> : null
  const avail = availableMinor != null ? amountParts(availableMinor, decimals, asset) : null
  const msg = error ?? (pasteErr ? 'Type the amount' : null) ?? (over ? <>{`More than is available${account ? ` in ${account.label}` : ''}`}{maxOnly}</> : null)
  return (
    <div className={`flex flex-col ${compact ? 'gap-3' : 'gap-4'}`}>
      {account && (
        <button type="button" onClick={account.onPick} className="bk-focus self-start mx-4 max-w-[calc(100%-2rem)] inline-flex items-center gap-2 h-9 pl-3 pr-2 rounded-[12px] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)] text-[13px] font-medium">
          <span className="shrink-0 text-[var(--bk-ink-2)]">From</span><span className="min-w-0 truncate">{account.label}</span>
          {avail && <span className="shrink-0 bk-num text-[var(--bk-ink-2)]">{avail.symbol}{avail.whole}{avail.frac && '.' + avail.frac}</span>}
          <Icon name="chevron" size={16} className="rotate-90 text-[var(--bk-ink-3)]" />
        </button>
      )}
      <div className={`px-4 relative ${typing ? 'cursor-text rounded-[12px] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-[var(--bk-accent)]' : ''}`} aria-live="polite">
        {typing && <input ref={field} readOnly aria-label={`Amount in ${asset}. Type digits, Enter to continue.`} value={value} onKeyDown={onKeyDown} onPaste={onPaste} className="absolute left-4 right-4 top-0 z-[1] h-10 cursor-text opacity-0" />}
        <p className={`bk-num text-[36px] leading-[40px] font-medium tracking-[-0.02em] ${over || error ? 'text-[var(--bk-fail)]' : value ? 'text-[var(--bk-ink)]' : 'text-[var(--bk-ink-3)]'}`}>
          {sym}{value || '0'}{!sym && <span className="text-[var(--bk-ink-2)] text-[22px] ml-2">{asset}</span>}
        </p>
        <p className={`mt-1 min-h-[18px] text-[13px] leading-[18px] ${msg ? 'text-[var(--bk-fail)]' : 'text-[var(--bk-ink-2)]'}`}>
          {msg ?? helper ?? (avail ? <><span>Available {avail.symbol}{avail.whole}{avail.frac && '.' + avail.frac}</span> <button type="button" className="ml-2 text-[var(--bk-accent)] font-semibold min-h-[24px]" onClick={() => onChange(trimMax(availableMinor!, decimals, decimals))}>Use max</button></> : null)}
        </p>
      </div>
      <div className="bk-keypad"><Keypad compact={compact} decimalsAllowed={decimals > 0} onKey={(k) => onChange(applyKey(value, k, decimals))} /></div>
    </div>
  )
}

export function toMinor(v: string, decimals: number): bigint {
  const [w, f = ''] = v.split('.')
  return BigInt((w || '0') + f.padEnd(decimals, '0').slice(0, decimals))
}
function trimMax(minor: string, decimals: number, keep: number): string {
  const s = minor.padStart(decimals + 1, '0')
  const w = s.slice(0, s.length - decimals).replace(/^0+(?=\d)/, '')
  const f = s.slice(s.length - decimals).slice(0, keep).replace(/0+$/, '')
  return f ? `${w}.${f}` : w
}
