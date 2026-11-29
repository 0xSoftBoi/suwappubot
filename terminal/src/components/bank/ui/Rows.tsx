/** Settings-style rows and small controls shared by all bank screens: switch, toggle and check rows, copy and secret rows, meter, timeline, note band. */
import { useState, type ReactNode } from 'react'
import { copyText } from '../share'
import { Button } from './Button'
import { inputClass } from './Controls'
import { Icon } from './Icon'
import { useMainButton, type MainButtonSpec } from './telegram'

function SwitchTrack({ on, disabled = false }: { on: boolean; disabled?: boolean }) {
  return (
    <span aria-hidden className={`relative block shrink-0 w-[44px] h-[26px] rounded-full transition-colors ${disabled ? 'bg-[var(--bk-disabled-bg)]' : on ? 'bg-[var(--bk-accent)]' : 'bg-[var(--bk-line-strong)]'}`}>
      <span className={`absolute top-[3px] left-[3px] w-5 h-5 rounded-full transition-transform duration-[160ms] ${on ? 'translate-x-[18px] bg-[var(--bk-on-accent)]' : 'bg-[var(--bk-ink)]'} ${disabled ? '!bg-[var(--bk-ink-3)]' : ''}`} />
    </span>
  )
}

/** Bare switch for use inside a row that already has its own label. */
export function Switch({ on, onChange, label, disabled = false }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} className="bk-focus shrink-0 w-12 h-11 grid place-items-center">
      <SwitchTrack on={on} disabled={disabled} />
    </button>
  )
}

/** Whole-row toggle used for settings. */
export function ToggleRow({ title, meta, checked, onChange, disabled }: { title: ReactNode; meta?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} className="bk-focus w-full text-left flex items-center gap-3 min-h-[56px] px-4 active:bg-[var(--bk-accent-wash)]">
      <span className="flex-1 min-w-0 py-2.5"><span className="block text-[15px] leading-5 font-medium">{title}</span>{meta && <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{meta}</span>}</span>
      <SwitchTrack on={checked} disabled={disabled} />
    </button>
  )
}

/** Multi-select row with a check mark. */
export function CheckRow({ title, meta, checked, onChange, leading }: { title: ReactNode; meta?: ReactNode; checked: boolean; onChange: (v: boolean) => void; leading?: ReactNode }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} onClick={() => onChange(!checked)} className="bk-focus group w-full text-left flex items-center gap-3 min-h-[56px] px-4 active:bg-[var(--bk-accent-wash)]">
      {leading}
      <span className="flex-1 min-w-0 py-2"><span className="block truncate text-[15px] leading-5 font-medium">{title}</span>{meta && <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{meta}</span>}</span>
      <span aria-hidden className={`shrink-0 w-6 h-6 rounded-[8px] grid place-items-center border ${checked ? 'bg-[var(--bk-accent)] border-[var(--bk-accent)] text-[var(--bk-on-accent)]' : 'border-[var(--bk-line-strong)]'}`}>{checked && <Icon name="check" size={16} />}</span>
    </button>
  )
}

/** A value you may want to copy. Long values wrap in mono; tapping Copy gives a toast. */
export function CopyRow({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="px-4 py-2.5 flex items-start gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{label}</p>
        <p className={`mt-0.5 break-all text-[15px] leading-5 ${mono ? 'bk-mono !text-[13px] leading-[18px]' : 'font-medium'}`}>{value}</p>
      </div>
      <button type="button" aria-label={`Copy ${label}`} onClick={() => void copyText(value)} className="bk-focus bk-press shrink-0 grid place-items-center w-11 h-11 -mr-2 text-[var(--bk-accent)]"><Icon name="copy" size={20} /></button>
    </div>
  )
}

const MASK = '•'.repeat(14)
/** A secret: masked until revealed, copyable either way. */
export function SecretRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [shown, setShown] = useState(false)
  return (
    <div className="px-4 py-2.5">
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{label}</p>
      <div className="flex items-start gap-1">
        <p className="flex-1 min-w-0 mt-1 break-all bk-mono !text-[13px] leading-[18px]" aria-live="polite">{shown ? value : MASK}</p>
        <button type="button" aria-label={shown ? `Hide ${label}` : `Show ${label}`} aria-pressed={shown} onClick={() => setShown(!shown)} className="bk-focus bk-press shrink-0 grid place-items-center w-11 h-11 -my-1.5 text-[var(--bk-ink-2)]"><Icon name={shown ? 'eyeOff' : 'eye'} size={20} /></button>
        <button type="button" aria-label={`Copy ${label}`} onClick={() => void copyText(value)} className="bk-focus bk-press shrink-0 grid place-items-center w-11 h-11 -my-1.5 -mr-2 text-[var(--bk-accent)]"><Icon name="copy" size={20} /></button>
      </div>
      {hint && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] mt-1">{hint}</p>}
    </div>
  )
}

/** Collapsed disclosure row ("Advanced", "Technical details"). */
export function Details({ title = 'Technical details', children, defaultOpen = false }: { title?: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="bk-focus w-full flex items-center justify-between min-h-[48px] px-4 text-[13px] font-semibold text-[var(--bk-ink-2)]">
        <span>{title}</span><Icon name="down" size={16} className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
      </button>
      {open && <div className="px-4 pb-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)] break-words">{children}</div>}
    </div>
  )
}

/** Small label : value line for sheets (label left, value right). */
export function Line({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5 text-[15px] leading-5 border-b border-[var(--bk-line)] last:border-b-0">
      <span className="text-[var(--bk-ink-2)] shrink-0">{label}</span>
      <span className={`text-right min-w-0 break-words ${mono ? 'bk-mono !text-[13px] break-all' : 'font-medium'}`}>{value}</span>
    </div>
  )
}

/** Left-aligned note band. `pending` is the amber wash from the spec. */
export function Band({ children, tone = 'pending' }: { children: ReactNode; tone?: 'pending' | 'fail' | 'plain' }) {
  const cls = tone === 'fail' ? 'bg-[var(--bk-fail-wash)]' : tone === 'plain' ? 'bg-[var(--bk-sunk)] border border-[var(--bk-line)]' : 'bg-[var(--bk-pending-wash)]'
  return <div className={`rounded-[var(--bk-r-control)] px-3.5 py-3 text-[13px] leading-[18px] text-[var(--bk-ink)] ${cls}`}>{children}</div>
}

export function TextInput(p: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input autoComplete="off" {...p} className={`${inputClass} ${p.className ?? ''}`} />
}

export type MeterTone = 'in' | 'accent' | 'pending' | 'fail'
const METER_FILL: Record<MeterTone, string> = { in: 'bg-[var(--bk-in)]', accent: 'bg-[var(--bk-accent)]', pending: 'bg-[var(--bk-pending)]', fail: 'bg-[var(--bk-fail)]' }

/** Horizontal meter: `ratio` is 0..1 of the way along. Used for progress, streaming and loan health alike. */
export function Meter({ ratio, tone = 'in', label }: { ratio: number; tone?: MeterTone; label: string }) {
  const r = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r * 100)} className="h-2 rounded-full bg-[var(--bk-sunk)] border border-[var(--bk-line)] overflow-hidden">
      <div className={`h-full rounded-full transition-[width] duration-[420ms] ${METER_FILL[tone]}`} style={{ width: `${Math.max(r * 100, r > 0 ? 3 : 0)}%` }} />
    </div>
  )
}

export type TimelineStep = { title: string; detail?: ReactNode; state: 'done' | 'current' | 'todo' | 'alert' }

/** Vertical timeline: each step says what happened (or will) and where the money sits. */
export function Timeline({ steps }: { steps: TimelineStep[] }) {
  return (
    <ol className="flex flex-col">
      {steps.map((s, i) => (
        <li key={`${s.title}-${i}`} className="flex gap-3">
          <div className="flex flex-col items-center">
            <span className={`w-6 h-6 rounded-full grid place-items-center shrink-0 ${s.state === 'done' ? 'bg-[var(--bk-in-wash)] text-[var(--bk-in)]' : s.state === 'alert' ? 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]' : s.state === 'current' ? 'border-2 border-[var(--bk-accent)] bg-[var(--bk-accent-wash)]' : 'border border-[var(--bk-line-strong)]'}`}>
              {s.state === 'done' && <Icon name="check" size={14} />}
              {s.state === 'alert' && <Icon name="alert" size={14} />}
              {s.state === 'current' && <span className="w-2 h-2 rounded-full bg-[var(--bk-accent)]" />}
            </span>
            {i < steps.length - 1 && <span className={`w-px flex-1 min-h-4 ${s.state === 'done' ? 'bg-[var(--bk-in)]/40' : 'bg-[var(--bk-line-strong)]'}`} />}
          </div>
          <div className="pb-4 min-w-0 flex-1">
            <p className={`text-[15px] leading-6 font-medium ${s.state === 'todo' ? 'text-[var(--bk-ink-3)]' : ''}`}>{s.title}</p>
            {s.detail && <div className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5 break-words">{s.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  )
}

type PrimarySpec = MainButtonSpec & { variant?: 'primary' | 'destructive-filled' }
/** The primary action of a page or sheet. Telegram's MainButton inside Telegram, otherwise the returned in-page button. */
export function usePrimary(spec: PrimarySpec | null): ReactNode {
  const native = useMainButton(spec ? { ...spec, destructive: spec.destructive ?? spec.variant === 'destructive-filled' } : null)
  if (native || !spec || spec.visible === false) return null
  return <Button block variant={spec.variant ?? 'primary'} disabled={spec.enabled === false} loading={spec.loading} onClick={spec.onClick}>{spec.text}</Button>
}

/** Page-level primary: gutter plus room above the bottom edge when it is the in-page fallback. */
export function PagePrimary({ spec }: { spec: PrimarySpec | null }) {
  const el = usePrimary(spec)
  return el ? <div className="px-4 pt-4">{el}</div> : null
}
