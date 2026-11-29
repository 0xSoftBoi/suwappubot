import { useState, type ReactNode } from 'react'
import { AmountDisplay } from './AmountDisplay'
import { Icon, type IconName } from './Icon'
import { Skeleton } from './States'
import { telegramSelectionHaptic } from '../../../lib/telegramHaptics'

const HIDE_KEY = 'bk.hideBalances'

/** One raised surface per screen: label, cream hero numeral, one meta line. Tap the number to hide balances (persisted). */
export function BalanceHero({ label, minor, decimals, asset, meta, loading, error }: { label: string; minor?: string | null; decimals?: number | null; asset?: string | null; meta?: ReactNode; loading?: boolean; error?: ReactNode }) {
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(HIDE_KEY) === '1' } catch { return false } })
  const toggle = () => { const n = !hidden; setHidden(n); telegramSelectionHaptic(); try { localStorage.setItem(HIDE_KEY, n ? '1' : '0') } catch { /* private mode */ } }
  return (
    <div className="mx-4 rounded-[var(--bk-r-surface)] bg-[var(--bk-raised)] p-5 shadow-[inset_0_1px_0_var(--bk-line-strong)]">
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{label}</p>
      <div className="mt-2 min-h-[48px] flex items-center">
        {loading ? <Skeleton className="w-[180px] h-[40px]" /> : error ? <span className="bk-num text-[44px] leading-[48px] text-[var(--bk-ink-3)]">--</span> : (
          <button type="button" onClick={toggle} aria-pressed={hidden} aria-label={hidden ? 'Show balance' : 'Hide balance'} className="bk-focus text-left -mx-1 px-1 rounded-md">
            <AmountDisplay size="hero" minor={minor} decimals={decimals} asset={asset} hidden={hidden} />
          </button>
        )}
      </div>
      <div className="mt-1.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)] min-h-[18px]">{loading ? <Skeleton className="w-28 h-3 mt-1" /> : error ?? meta}</div>
    </div>
  )
}

export interface Action { label: string; icon: IconName; onClick: () => void; disabled?: boolean }

/** The fixed four home actions. Round-square 56px, label below. */
export function ActionRow({ actions }: { actions: Action[] }) {
  return (
    <div className="grid grid-cols-4 gap-2 px-4">
      {actions.map((a) => (
        <button key={a.label} type="button" onClick={a.onClick} disabled={a.disabled} className="bk-press bk-focus flex flex-col items-center gap-1.5 py-1 disabled:text-[var(--bk-ink-3)] text-[var(--bk-ink)]">
          <span className={`w-14 h-14 rounded-[16px] grid place-items-center border ${a.disabled ? 'border-[var(--bk-line)] bg-transparent' : 'bg-[var(--bk-raised)] border-[var(--bk-line-strong)]'}`}><Icon name={a.icon} /></span>
          <span className="text-[13px] leading-4 font-medium">{a.label}</span>
        </button>
      ))}
    </div>
  )
}
