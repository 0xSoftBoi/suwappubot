/** Small building blocks shared by the WP6 screens (payroll, business, agents, privacy, developers). Presentation only. */
import { useState, type ReactNode } from 'react'
import { formatMinor, type BankAccount } from '../../lib/bankApi'
import { a11yToast } from '@/lib/a11yToast'
import { Avatar, Button, Icon, ListRow, Sheet, inputClass, useMainButton, chainName } from '../../components/bank/ui'
import type { MainButtonSpec } from '../../components/bank/ui'

export const copyText = (t: string) => navigator.clipboard.writeText(t).then(() => a11yToast.success('Copied'), () => a11yToast.error("Couldn't copy. Select the text and copy it by hand."))

/** "28 Nov", with the year only when it is not this year. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}

export function inDays(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - Date.now()
  if (Number.isNaN(ms)) return ''
  if (ms <= 0) return 'expired'
  const h = Math.round(ms / 3_600_000)
  return h < 48 ? `in ${Math.max(1, h)} h` : `in ${Math.round(h / 24)} days`
}

export const accountName = (a: Pick<BankAccount, 'label' | 'kind'>) => a.label || (a.kind === 'savings' ? 'Savings' : 'Spending')
export const accountMeta = (a: Pick<BankAccount, 'asset' | 'chain'>) => `${a.asset} on ${chainName(a.chain)}`

/** The primary action of a page or sheet. Telegram's MainButton inside Telegram, otherwise the returned in-page button. */
export function usePrimary(spec: (MainButtonSpec & { variant?: 'primary' | 'destructive-filled' }) | null): ReactNode {
  const native = useMainButton(spec ? { ...spec, destructive: spec.destructive ?? spec.variant === 'destructive-filled' } : null)
  if (native || !spec || spec.visible === false) return null
  return <Button block variant={spec.variant ?? 'primary'} disabled={spec.enabled === false} loading={spec.loading} onClick={spec.onClick}>{spec.text}</Button>
}

/** Page-level primary: gutter plus room above the bottom edge when it is the in-page fallback. */
export function PagePrimary({ spec }: { spec: (MainButtonSpec & { variant?: 'primary' | 'destructive-filled' }) | null }) {
  const el = usePrimary(spec)
  return el ? <div className="px-4 pt-4">{el}</div> : null
}

export function TextInput(p: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input autoComplete="off" {...p} className={`${inputClass} ${p.className ?? ''}`} />
}

/** Left-aligned note band. `tone` pending is the amber wash from the spec. */
export function Band({ children, tone = 'pending' }: { children: ReactNode; tone?: 'pending' | 'fail' | 'plain' }) {
  const cls = tone === 'fail' ? 'bg-[var(--bk-fail-wash)]' : tone === 'plain' ? 'bg-[var(--bk-sunk)] border border-[var(--bk-line)]' : 'bg-[var(--bk-pending-wash)]'
  return <div className={`rounded-[var(--bk-r-control)] px-3.5 py-3 text-[13px] leading-[18px] text-[var(--bk-ink)] ${cls}`}>{children}</div>
}

/** Field-like button that opens a picker sheet of accounts with their balances. Replaces the native select. */
export function AccountPicker({ accounts, value, onChange, exclude, placeholder = 'Choose an account', title = 'Choose an account', hideBalance = false }: { accounts: BankAccount[]; value: string; onChange: (id: string) => void; exclude?: string; placeholder?: string; title?: string; hideBalance?: boolean }) {
  const [open, setOpen] = useState(false)
  const list = accounts.filter((a) => a.id !== exclude)
  const cur = accounts.find((a) => a.id === value)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={`${inputClass} bk-press flex items-center justify-between gap-3 text-left`} aria-haspopup="dialog">
        {cur ? (
          <span className="min-w-0 flex-1 flex items-baseline gap-2"><span className="truncate font-medium">{accountName(cur)}</span><span className="shrink-0 text-[13px] text-[var(--bk-ink-2)] bk-num">{accountMeta(cur)}</span></span>
        ) : <span className="text-[var(--bk-ink-3)]">{placeholder}</span>}
        <Icon name="down" size={16} className="shrink-0 text-[var(--bk-ink-3)]" />
      </button>
      {open && (
        <Sheet title={title} onClose={() => setOpen(false)}>
          <div className="-mx-5 pb-2">
            {list.length === 0 && <p className="px-5 py-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">No account fits here yet.</p>}
            {list.map((a) => (
              <ListRow key={a.id} onClick={() => { onChange(a.id); setOpen(false) }} leading={<Avatar text={accountName(a)} />} title={accountName(a)}
                meta={`${accountMeta(a)}${hideBalance ? '' : ` · ${formatMinor(a.balanceMinor, a.decimals, { maxFrac: 2, minFrac: 2 })} available`}`}
                trailing={a.id === value ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
            ))}
          </div>
        </Sheet>
      )}
    </>
  )
}

/** Tap-to-toggle row used for settings and checklists. */
export function ToggleRow({ title, meta, checked, onChange, disabled }: { title: ReactNode; meta?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} className="bk-focus w-full text-left flex items-center gap-3 min-h-[56px] px-4 active:bg-[var(--bk-accent-wash)]">
      <span className="flex-1 min-w-0 py-2.5"><span className="block text-[15px] leading-5 font-medium">{title}</span>{meta && <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{meta}</span>}</span>
      <span aria-hidden className={`shrink-0 w-11 h-6 rounded-full p-0.5 transition-colors ${checked ? 'bg-[var(--bk-accent)]' : 'bg-[var(--bk-line-strong)]'}`}><span className={`block w-5 h-5 rounded-full bg-[var(--bk-canvas)] transition-transform ${checked ? 'translate-x-5' : ''}`} /></span>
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

/** Collapsed "technical details" row. The only place engineering names may appear. */
export function Details({ title = 'Technical details', children }: { title?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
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

export const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)
