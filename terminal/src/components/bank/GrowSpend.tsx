/** Shared pieces for Earn, Borrow and Cards (WP4): amount sheet, account picker, switch, gauge, token list. */
import { useState, type ReactNode } from 'react'
import type { BankAccount } from '../../lib/bankApi'
import { Avatar, AmountDisplay, AmountInput, Button, ErrorState, Icon, ListRow, Sheet, SkeletonList, amountParts, chainName, useMainButton } from './ui'

/** Plain text money at display precision. `trim` drops a trailing .00 ("$200"). */
export function moneyText(minor: string | null | undefined, decimals: number | null | undefined, asset?: string | null, trim = false): string {
  const p = amountParts(minor, decimals, asset)
  if (!p) return '--'
  const frac = trim && /^0*$/.test(p.frac) ? '' : p.frac
  return `${p.symbol ?? ''}${p.whole}${frac ? '.' + frac : ''}${p.code ? ' ' + p.code : ''}`
}

export const accountName = (a: BankAccount) => a.label || (a.kind === 'savings' ? 'Savings' : 'Spending')
export const accountMeta = (a: BankAccount) => `${a.asset} on ${chainName(a.chain)}`

/**
 * Amount entry step of a money flow: big value, keypad, "Review" as Telegram's MainButton (in-sheet button outside Telegram).
 * The review sheet itself is a MoneyAction mounted by the caller.
 */
export function AmountSheet({ title, asset, decimals, value, onChange, availableMinor, context, allLabel, onAll, reviewLabel = 'Review', canReview, onReview, onClose }: {
  title: string; asset: string; decimals: number | null; value: string; onChange: (v: string) => void
  availableMinor?: string | null; context?: ReactNode; allLabel?: string; onAll?: () => void
  reviewLabel?: string; canReview: boolean; onReview: () => void; onClose: () => void
}) {
  const native = useMainButton({ text: reviewLabel, onClick: onReview, enabled: canReview })
  return (
    <Sheet title={title} onClose={onClose} footer={native ? undefined : <Button block disabled={!canReview} onClick={onReview}>{reviewLabel}</Button>}>
      <div className="-mx-5">
        {context && <div className="px-4 pb-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{context}</div>}
        {decimals === null ? (
          <p className="px-4 py-6 text-[15px] leading-5 text-[var(--bk-ink-2)]">We can&apos;t show amounts for this asset yet. Try again in a moment.</p>
        ) : (
          <AmountInput
            value={value} onChange={onChange} asset={asset} decimals={decimals} availableMinor={availableMinor}
            helper={onAll && allLabel ? <button type="button" onClick={onAll} className="bk-focus min-h-[44px] -my-3.5 text-left text-[var(--bk-accent)] font-semibold">{allLabel}</button> : undefined}
          />
        )}
      </div>
    </Sheet>
  )
}

/** Account chosen from a sheet that shows balances. Replaces the native select. */
export function AccountField({ label, accounts, value, onChange, hidden = false, placeholder = 'Choose an account' }: {
  label: string; accounts: BankAccount[]; value: string; onChange: (id: string) => void; hidden?: boolean; placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const cur = accounts.find((a) => a.id === value)
  return (
    <div>
      <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">{label}</span>
      <button type="button" onClick={() => setOpen(true)} className="bk-focus w-full min-h-12 px-3.5 py-2 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)] flex items-center gap-3 text-left">
        <span className="flex-1 min-w-0">
          {cur ? (
            <>
              <span className="block truncate text-[15px] leading-5 font-medium">{accountName(cur)}</span>
              <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{accountMeta(cur)} · <AmountDisplay minor={cur.balanceMinor} decimals={cur.decimals} asset={cur.asset} hidden={hidden} className="!text-[13px] !leading-[18px] !text-[var(--bk-ink-2)]" /></span>
            </>
          ) : <span className="text-[15px] text-[var(--bk-ink-3)]">{placeholder}</span>}
        </span>
        <Icon name="down" size={16} className="shrink-0 text-[var(--bk-ink-3)]" />
      </button>
      {open && (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <div className="-mx-5">
            {accounts.length === 0 && <p className="px-4 py-4 text-[15px] text-[var(--bk-ink-2)]">No account fits here yet.</p>}
            {accounts.map((a) => (
              <ListRow key={a.id} onClick={() => { onChange(a.id); setOpen(false) }} leading={<Avatar text={accountName(a)} />} title={accountName(a)} meta={accountMeta(a)}
                trailing={<><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hidden} />{a.id === value && <Icon name="check" size={16} className="text-[var(--bk-accent)]" />}</>} />
            ))}
          </div>
        </Sheet>
      )}
    </div>
  )
}

export function Switch({ on, onChange, label, disabled = false }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} className="bk-focus shrink-0 w-12 h-11 grid place-items-center">
      <span className={`relative block w-[44px] h-[26px] rounded-full transition-colors ${disabled ? 'bg-[var(--bk-disabled-bg)]' : on ? 'bg-[var(--bk-accent)]' : 'bg-[var(--bk-line-strong)]'}`}>
        <span className={`absolute top-[3px] left-[3px] w-5 h-5 rounded-full transition-transform duration-[160ms] ${on ? 'translate-x-[18px] bg-[var(--bk-on-accent)]' : 'bg-[var(--bk-ink)]'} ${disabled ? '!bg-[var(--bk-ink-3)]' : ''}`} />
      </span>
    </button>
  )
}

export type Level = 'ok' | 'warn' | 'critical'
const LEVEL_COLOR: Record<Level, string> = { ok: 'var(--bk-in)', warn: 'var(--bk-pending)', critical: 'var(--bk-fail)' }

/** Horizontal meter. `ratio` is 0..1 of the way to the limit. */
export function Gauge({ ratio, level, label }: { ratio: number; level: Level; label: string }) {
  const r = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r * 100)} className="h-2 rounded-full bg-[var(--bk-sunk)] border border-[var(--bk-line)] overflow-hidden">
      <div className="h-full rounded-full transition-[width] duration-[420ms]" style={{ width: `${Math.max(r * 100, r > 0 ? 3 : 0)}%`, background: LEVEL_COLOR[level] }} />
    </div>
  )
}

export interface Token { id: string; title: string; meta?: string }

/**
 * Comma-separated list edited as rows with a remove button and an add field. `value` is the same comma string the rules
 * builder already parses, so saving behaves exactly as before.
 */
export function TokenField({ label, hint, value, onChange, describe, placeholder, normalize = (s) => s, presets, inputMode }: {
  label: string; hint?: string; value: string; onChange: (csv: string) => void; describe?: (t: string) => Token
  placeholder?: string; normalize?: (s: string) => string; presets?: Array<{ label: string; codes: string[] }>; inputMode?: 'text' | 'numeric'
}) {
  const [draft, setDraft] = useState('')
  const tokens = value.split(',').map((x) => x.trim()).filter(Boolean)
  const set = (next: string[]) => onChange(next.join(', '))
  const add = () => {
    const incoming = draft.split(',').map((x) => normalize(x.trim())).filter(Boolean)
    if (!incoming.length) return
    set([...tokens, ...incoming.filter((x) => !tokens.includes(x))])
    setDraft('')
  }
  const on = (p: { codes: string[] }) => p.codes.every((c) => tokens.includes(c))
  return (
    <div>
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)] mb-1">{label}</p>
      {presets && (
        <div className="flex flex-wrap gap-x-2 -mt-1">
          {presets.map((p) => (
            <button key={p.label} type="button" aria-pressed={on(p)} onClick={() => set(on(p) ? tokens.filter((t) => !p.codes.includes(t)) : [...tokens, ...p.codes.filter((c) => !tokens.includes(c))])} className="bk-focus min-h-[44px] flex items-center">
              <span className={`h-8 px-3 rounded-[10px] inline-flex items-center text-[13px] font-medium border ${on(p) ? 'bg-[var(--bk-accent-wash)] border-[var(--bk-accent)] text-[var(--bk-ink)]' : 'border-[var(--bk-line-strong)] text-[var(--bk-ink-2)]'}`}>{p.label}</span>
            </button>
          ))}
        </div>
      )}
      <div className="-mx-5">
        {tokens.map((t) => {
          const d = describe?.(t) ?? { id: t, title: t }
          return (
            <div key={t} className="flex items-center min-h-[48px] pl-5 pr-2 border-b border-[var(--bk-line)]">
              <span className="flex-1 min-w-0"><span className="block truncate text-[15px] leading-5">{d.title}</span>{d.meta && <span className="block truncate text-[12px] leading-4 text-[var(--bk-ink-2)]">{d.meta}</span>}</span>
              <button type="button" aria-label={`Remove ${d.title}`} onClick={() => set(tokens.filter((x) => x !== t))} className="bk-focus w-11 h-11 grid place-items-center text-[var(--bk-ink-2)]"><Icon name="cross" size={18} /></button>
            </div>
          )
        })}
      </div>
      <div className="flex gap-2 mt-2">
        <input
          value={draft} inputMode={inputMode} placeholder={placeholder} aria-label={label}
          onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
          onFocus={(e) => { const el = e.currentTarget; window.setTimeout(() => el.scrollIntoView({ block: 'center', behavior: 'smooth' }), 250) }}
          className="bk-focus flex-1 min-w-0 h-12 px-3.5 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)] text-[15px] text-[var(--bk-ink)] placeholder:text-[var(--bk-ink-3)] outline-none focus:border-[var(--bk-accent)]"
        />
        <Button variant="secondary" className="!h-12" disabled={!draft.trim()} onClick={add}>Add</Button>
      </div>
      {hint && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] mt-1.5">{hint}</p>}
    </div>
  )
}

export const plainDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
export const plainDateTime = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** Loading skeleton, designed error (what happened + retry), designed empty, then data. Raw errors never render. */
export function QState<T>({ query, what, rows = 3, isEmpty, empty, children }: {
  query: { isLoading: boolean; isError: boolean; error: unknown; data: T | undefined; refetch: () => unknown }
  what: string; rows?: number; isEmpty?: (d: T) => boolean; empty?: ReactNode; children: (d: T) => ReactNode
}) {
  if (query.isLoading) return <SkeletonList rows={rows} />
  if (query.isError) return <ErrorState what={what} error={query.error} onRetry={() => void query.refetch()} />
  if (query.data === undefined) return null
  if (isEmpty?.(query.data)) return <>{empty}</>
  return <>{children(query.data)}</>
}
