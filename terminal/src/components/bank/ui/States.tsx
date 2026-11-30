import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon'
import { BankApiError, isNotAvailable } from '../../../lib/bankApi'

export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden className={`bk-skel block ${className}`} />
}

export function SkeletonRow() {
  return (
    <div aria-hidden className="flex items-center gap-3 h-[60px] px-4">
      <Skeleton className="w-10 h-10 !rounded-[12px]" />
      <span className="flex-1 space-y-2"><Skeleton className="h-3.5 w-2/5" /><Skeleton className="h-3 w-1/4" /></span>
      <Skeleton className="h-3.5 w-16" />
    </div>
  )
}

export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return <div role="status" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <SkeletonRow key={i} />)}</div>
}

/** Left-aligned, sits where the list would be. One sentence, one action. */
export function EmptyState({ icon = 'inbox', title, body, action }: { icon?: IconName; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="px-4 py-6 flex gap-3">
      <Icon name={icon} size={20} className="shrink-0 mt-0.5 text-[var(--bk-ink-3)]" />
      <div className="min-w-0 max-w-[34ch]">
        <p className="text-[15px] leading-5 font-semibold text-[var(--bk-ink)]">{title}</p>
        {body && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">{body}</p>}
        {action && <div className="mt-1 -ml-2">{action}</div>}
      </div>
    </div>
  )
}

/** Maps any bank error to a person-readable cause. The raw message never renders. */
export function errorCause(error: unknown): string {
  if (error instanceof BankApiError) {
    if (error.code === 'MINIAPP_ONLY') return 'This is only available inside Telegram. Open it there to continue.'
    if (error.code === 'RATE_LIMITED') return 'Too many requests. Wait a few seconds and try again.'
    if (error.code === 'SOURCE_UNAVAILABLE') return "Part of this couldn't be loaded just now. Nothing is lost. Try again."
    if (error.code === 'INTERNAL') return 'We hit a problem on our side. Your money is safe. Try again in a moment.'
  }
  const down = error instanceof BankApiError && error.status === 503 && !/NOT_[A-Z]|[A-Z]_UNAVAILABLE|CONFIGURED/.test(error.code)
  if (isNotAvailable(error) && !down) return "This isn't switched on for your account yet."
  if (error instanceof BankApiError) {
    if (error.status === 401 || error.status === 403) return 'This needs Telegram. Open it from the Suwappu bot.'
    if (error.status === 404) return "We couldn't find it. It may have been removed."
    if (error.status === 429) return 'Too many requests. Wait a moment and try again.'
    if (error.status >= 500) return 'Suwappu Bank is not responding. Your money is safe.'
  }
  return 'Check your connection. Your money is safe.'
}

/** Designed state for data a browser session may not read (keys, secrets, card details): only the Mini App shows it. */
export function OpenInTelegram({ what = 'This' }: { what?: string }) {
  return (
    <div role="status" className="px-4 py-4">
      <p className="text-[15px] leading-5 font-medium text-[var(--bk-ink)]">Open this in Telegram</p>
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{what} is only shown inside the Suwappu Mini App, never in a browser, to keep your keys and secrets safe.</p>
      <a href={`https://t.me/${import.meta.env.VITE_TELEGRAM_BOT_USERNAME || 'suwappubot'}`} target="_blank" rel="noreferrer" className="bk-focus mt-2 inline-flex min-h-[44px] items-center text-[15px] font-semibold text-[var(--bk-accent)]">Open Telegram</a>
    </div>
  )
}

export function ErrorState({ what, error, onRetry }: { what: string; error: unknown; onRetry?: () => void }) {
  if (import.meta.env.DEV && error) console.warn('[bank]', what, error)
  if (error instanceof BankApiError && error.code === 'MINIAPP_ONLY') return <OpenInTelegram />
  return (
    <div role="alert" className="px-4 py-4 flex gap-3">
      <Icon name="alert" size={16} className="shrink-0 mt-[3px] text-[var(--bk-fail)]" />
      <div className="min-w-0">
        <p className="text-[15px] leading-5 font-medium text-[var(--bk-ink)]">{what}</p>
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{errorCause(error)}</p>
        {error instanceof BankApiError && error.correlationId && <p className="text-[11px] leading-4 text-[var(--bk-ink-3)] mt-0.5 break-all">Reference {error.correlationId}</p>}
        {onRetry && <button type="button" onClick={onRetry} className="bk-focus min-h-[44px] -ml-2 px-2 text-[15px] font-semibold text-[var(--bk-accent)]">Try again</button>}
      </div>
    </div>
  )
}
