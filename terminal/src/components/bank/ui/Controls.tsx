import { useEffect, useState, type ReactNode } from 'react'
import { Icon } from './Icon'
import { telegramSelectionHaptic } from '../../../lib/telegramHaptics'

/** 2-4 sibling views. Active segment is a raised surface with ink text, not an accent fill. */
export function Segmented<T extends string>({ options, value, onChange, label }: { options: Array<{ id: T; label: string }>; value: T; onChange: (v: T) => void; label: string }) {
  const i = Math.max(0, options.findIndex((o) => o.id === value))
  return (
    <div role="tablist" aria-label={label} className="relative grid h-9 p-0.5 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line)]" style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}>
      <span aria-hidden className="absolute top-0.5 bottom-0.5 rounded-[10px] bg-[var(--bk-raised)] shadow-[inset_0_1px_0_var(--bk-line-strong)] transition-transform duration-[160ms] ease-[cubic-bezier(.2,0,0,1)]" style={{ left: 2, width: `calc((100% - 4px) / ${options.length})`, transform: `translateX(${i * 100}%)` }} />
      {options.map((o) => (
        <button key={o.id} role="tab" type="button" aria-selected={o.id === value} onClick={() => { if (o.id !== value) { telegramSelectionHaptic(); onChange(o.id) } }} className={`bk-focus relative z-[1] text-[13px] font-semibold rounded-[10px] ${o.id === value ? 'text-[var(--bk-ink)]' : 'text-[var(--bk-ink-2)]'}`}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** 5+ sections: text tabs with an accent underline, horizontally scrollable. Never pills. */
export function TabBar<T extends string>({ tabs, value, onChange, label }: { tabs: Array<{ id: T; label: string }>; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-5 pl-4 pr-8 overflow-x-auto border-b border-[var(--bk-line)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,#000_calc(100%_-_24px),transparent)]">
      {tabs.map((t) => (
        <button key={t.id} role="tab" type="button" aria-selected={t.id === value} onClick={() => { if (t.id !== value) { telegramSelectionHaptic(); onChange(t.id) } }} className={`bk-focus relative shrink-0 h-11 text-[15px] font-medium whitespace-nowrap ${t.id === value ? 'text-[var(--bk-ink)]' : 'text-[var(--bk-ink-2)]'}`}>
          {t.label}
          {t.id === value && <span aria-hidden className="absolute left-0 right-0 -bottom-px h-0.5 rounded-full bg-[var(--bk-accent)]" />}
        </button>
      ))}
    </div>
  )
}

export function Stepper({ step, total, title }: { step: number; total: number; title?: string }) {
  return (
    <div className="px-4">
      <div className="flex items-baseline justify-between text-[12px] leading-4 text-[var(--bk-ink-2)]"><span>Step {step} of {total}</span>{title && <span>{title}</span>}</div>
      <div className="mt-2 h-0.5 rounded-full bg-[var(--bk-line-strong)] overflow-hidden" role="progressbar" aria-valuemin={1} aria-valuemax={total} aria-valuenow={step}>
        <div className="h-full bg-[var(--bk-accent)] transition-[width] duration-[280ms]" style={{ width: `${(step / total) * 100}%` }} />
      </div>
    </div>
  )
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: ReactNode }) {
  return (
    <label className="block px-4">
      <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">{label}</span>
      {children}
      {(error || hint) && <span className={`block text-[12px] leading-4 mt-1.5 ${error ? 'text-[var(--bk-fail)]' : 'text-[var(--bk-ink-2)]'}`}>{error ?? hint}</span>}
    </label>
  )
}

export const inputClass = 'bk-focus w-full h-12 px-3.5 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)] text-[15px] text-[var(--bk-ink)] placeholder:text-[var(--bk-ink-3)] outline-none focus:border-[var(--bk-accent)] focus:shadow-[0_0_0_3px_var(--bk-accent-wash)]'

/** Top-anchored, one at a time, 2.4s. Non-money confirmations only. */
export function Toast({ message, onDone }: { message: string | null; onDone: () => void }) {
  const [shown, setShown] = useState(message)
  useEffect(() => { setShown(message); if (!message) return; const t = window.setTimeout(onDone, 2400); return () => window.clearTimeout(t) }, [message, onDone])
  if (!shown) return null
  return (
    <div role="status" aria-live="polite" className="bk fixed left-1/2 -translate-x-1/2 z-[70] !bg-transparent" style={{ top: 'max(12px, env(safe-area-inset-top))' }}>
      <div className="bk-scrim flex items-center gap-2 h-10 px-4 rounded-full bg-[var(--bk-raised)] shadow-[0_8px_24px_rgba(0,0,0,0.45),inset_0_1px_0_var(--bk-line-strong)] text-[13px] font-medium">
        <Icon name="check" size={16} className="text-[var(--bk-in)]" />{shown}
      </div>
    </div>
  )
}
