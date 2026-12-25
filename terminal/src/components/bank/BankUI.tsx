/**
 * Legacy adapter layer. Old names (BankPage, Card, Chip, Btn, ...) are kept so screens not yet moved to `ui/` still compile,
 * but each one now renders through the new primitives and tokens. New code should import from './ui' directly.
 */
import type { ReactNode, ButtonHTMLAttributes, InputHTMLAttributes } from 'react'
import { useNavigate } from 'react-router-dom'
import { BankShell } from './BankShell'
import { BankApiError } from '../../lib/bankApi'
import { humanError } from './humanError'
import { Button, EmptyState, OpenInTelegram, Icon, Segmented, SkeletonList, StatusPill, TabBar, inputClass, Sheet as UiSheet, statusLabel, moneyState } from './ui'

/** `flush` drops the gutter so `ui` primitives (ListRow, Section) can run edge to edge. */
export function BankPage({ title, back = '/bank', children, flush = false }: { title: string; back?: string | -1; children: ReactNode; flush?: boolean }) {
  const navigate = useNavigate()
  return (
    <BankShell title={title} onBack={() => (back === -1 ? navigate(-1) : navigate(back))}>
      <div className={`${flush ? 'pt-2' : 'px-4 pt-3 space-y-5'} pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full`}>{children}</div>
    </BankShell>
  )
}

/** A block on canvas separated by a hairline. Not a bordered box. */
export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`min-w-0 py-3 border-t border-[var(--bk-line)] first:border-t-0 ${className}`}>{children}</div>
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-center justify-between min-h-[36px]">
      <h2 className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{children}</h2>
      {right}
    </div>
  )
}

export function Row({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5 text-[15px] leading-5">
      <span className="text-[var(--bk-ink-2)] shrink-0">{label}</span>
      <span className={`text-right min-w-0 break-words ${mono ? 'bk-mono text-[13px] break-all' : 'font-medium'}`}>{value}</span>
    </div>
  )
}

/** Status flag. Renders nothing for done states; unknown statuses read "Processing", never the raw enum. */
export function Chip({ status, tone }: { status: string; tone?: 'good' | 'warn' | 'bad' | 'neutral' }) {
  if (tone === 'good' || (!tone && moneyState(status) === 'done')) return null
  if (tone === 'neutral' && !statusLabel(status)) return null
  return <StatusPill status={status} />
}

export function Btn({ variant = 'primary', className = '', children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' }) {
  const v = variant === 'primary' ? 'primary' : variant === 'danger' ? 'destructive' : 'secondary'
  return <Button variant={v} className={`!whitespace-normal ${v === 'destructive' ? '' : '!min-h-[44px] !h-auto py-2.5'} ${className}`} {...p}>{children}</Button>
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">{label}</span>
      {children}
      {hint && <span className="block text-[12px] leading-4 text-[var(--bk-ink-2)] mt-1.5">{hint}</span>}
    </label>
  )
}

export function Input(p: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={`${inputClass} ${p.className ?? ''}`} />
}
export function Loading({ rows = 3 }: { rows?: number }) {
  return <div className="-mx-4"><SkeletonList rows={rows} /></div>
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return <div className="-mx-4"><EmptyState title={title} body={hint} action={action} /></div>
}

/** Inline, left-aligned. The raw error never renders; see humanError. */
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (import.meta.env.DEV && error) console.warn('[bank]', error)
  if (error instanceof BankApiError && error.code === 'MINIAPP_ONLY') return <OpenInTelegram />
  return (
    <div role="alert" className="flex gap-3 py-2">
      <Icon name="alert" size={16} className="shrink-0 mt-[3px] text-[var(--bk-fail)]" />
      <div className="min-w-0">
        <p className="text-[15px] leading-5 text-[var(--bk-ink)] break-words">{humanError(error)}</p>
        {error instanceof BankApiError && error.correlationId && <p className="text-[11px] leading-4 text-[var(--bk-ink-3)] break-all">Reference {error.correlationId}</p>}
        {onRetry && <button type="button" onClick={onRetry} className="bk-focus min-h-[44px] -ml-2 px-2 text-[15px] font-semibold text-[var(--bk-accent)]">Try again</button>}
      </div>
    </div>
  )
}

/** Renders loading / error / empty / data for any react-query result. */
export function QueryState<T>({ query, isEmpty, empty, rows, children }: {
  query: { isLoading: boolean; isError: boolean; error: unknown; data: T | undefined; refetch: () => unknown }
  isEmpty?: (d: T) => boolean
  empty?: ReactNode
  rows?: number
  children: (d: T) => ReactNode
}) {
  if (query.isLoading) return <Loading rows={rows} />
  if (query.isError) return <ErrorBox error={query.error} onRetry={() => void query.refetch()} />
  if (query.data === undefined) return null
  if (isEmpty?.(query.data)) return <>{empty}</>
  return <>{children(query.data)}</>
}

/** Kept for compatibility; the home no longer uses tiles. */
export function QuickLink({ label, icon, onClick }: { label: string; icon: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="bk-press bk-focus flex flex-col items-center justify-center gap-1 min-h-[64px] rounded-[var(--bk-r-control)] bg-[var(--bk-raised)]">
      <span aria-hidden className="text-lg leading-none">{icon}</span>
      <span className="text-[12px] font-semibold">{label}</span>
    </button>
  )
}

/** 2-4 tabs render as a Segmented control, more as a TabBar. Never pills. */
export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: Array<{ id: T; label: string }>; value: T; onChange: (t: T) => void }) {
  if (tabs.length <= 4) return <Segmented label="Sections" options={tabs} value={value} onChange={onChange} />
  return <div className="-mx-4"><TabBar label="Sections" tabs={tabs} value={value} onChange={onChange} /></div>
}

export const Sheet = UiSheet
