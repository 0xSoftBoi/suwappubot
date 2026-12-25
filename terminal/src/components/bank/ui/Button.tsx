import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { telegramTapHaptic } from '../../../lib/telegramHaptics'

type Variant = 'primary' | 'secondary' | 'text' | 'destructive' | 'destructive-filled'
const V: Record<Variant, string> = {
  primary: 'h-[52px] px-5 bg-[var(--bk-accent)] text-[var(--bk-on-accent)] active:bg-[var(--bk-accent-press)] hover:bg-[var(--bk-accent-press)] font-semibold',
  secondary: 'h-[52px] px-5 hover:bg-[var(--bk-sunk)] bg-[var(--bk-raised)] text-[var(--bk-ink)] border border-[var(--bk-line-strong)] font-semibold',
  text: 'min-h-[44px] px-2 text-[var(--bk-accent)] font-semibold',
  destructive: 'min-h-[44px] px-2 text-[var(--bk-fail)] font-semibold',
  'destructive-filled': 'h-[52px] px-5 bg-[var(--bk-fail)] text-[var(--bk-canvas)] font-semibold',
}
const FILLED = new Set<Variant>(['primary', 'secondary', 'destructive-filled'])

/** Bank button. Disabled never uses opacity: it switches to the disabled surface so it cannot read as a broken accent. */
export function Button({ variant = 'primary', loading = false, block = false, icon, children, className = '', onClick, disabled, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean; block?: boolean; icon?: ReactNode }) {
  const off = disabled || loading
  const offCls = off && FILLED.has(variant) ? '!bg-[var(--bk-disabled-bg)] !text-[var(--bk-disabled-ink)] !border-transparent' : off ? '!text-[var(--bk-disabled-ink)]' : ''
  return (
    <button
      type="button"
      {...p}
      disabled={off}
      aria-busy={loading || undefined}
      onClick={(e) => { telegramTapHaptic(); onClick?.(e) }}
      className={`bk-press bk-focus inline-flex items-center justify-center gap-2 rounded-[var(--bk-r-control)] text-[15px] whitespace-nowrap ${block ? 'w-full' : ''} ${V[variant]} ${offCls} ${className}`}
    >
      {icon}
      <span>{children}</span>
      {loading && <span aria-hidden className="w-4 h-4 rounded-full border-2 border-current border-r-transparent animate-spin" />}
    </button>
  )
}
