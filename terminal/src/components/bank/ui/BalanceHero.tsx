import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AmountDisplay } from './AmountDisplay'
import { Icon, type IconName } from './Icon'
import { Skeleton } from './States'
import { telegramSelectionHaptic } from '../../../lib/telegramHaptics'

export const HIDE_KEY = 'bk.hideBalances'
const HIDE_EVENT = 'bk-hide-balances'
const readHidden = () => { try { return localStorage.getItem(HIDE_KEY) === '1' } catch { return false } }
const subscribeHidden = (cb: () => void) => { window.addEventListener(HIDE_EVENT, cb); window.addEventListener('storage', cb); return () => { window.removeEventListener(HIDE_EVENT, cb); window.removeEventListener('storage', cb) } }

/** Balance privacy toggle, persisted and shared by every bank screen. */
export function useHideBalances(): [boolean, (v: boolean) => void] {
  const hidden = useSyncExternalStore(subscribeHidden, readHidden, () => false)
  const set = (v: boolean) => { try { localStorage.setItem(HIDE_KEY, v ? '1' : '0') } catch { /* private mode */ } window.dispatchEvent(new Event(HIDE_EVENT)) }
  return [hidden, set]
}

/** Scales the figure down (never clips or ellipsizes) when it is wider than its column. */
function FitWidth({ children, watch }: { children: ReactNode; watch: unknown }) {
  const outer = useRef<HTMLSpanElement>(null)
  const inner = useRef<HTMLSpanElement>(null)
  const [scale, setScale] = useState(1)
  useLayoutEffect(() => {
    const fit = () => {
      const o = outer.current, i = inner.current
      if (!o || !i) return
      const next = i.offsetWidth > o.clientWidth ? Math.max(0.45, o.clientWidth / i.offsetWidth) : 1
      setScale((p) => (Math.abs(p - next) < 0.005 ? p : next))
    }
    fit()
    if (typeof ResizeObserver === 'undefined' || !outer.current) return
    const ro = new ResizeObserver(fit)
    ro.observe(outer.current)
    return () => ro.disconnect()
  }, [watch])
  return (
    <span ref={outer} className="block w-full min-w-0">
      <span ref={inner} className="inline-block origin-left whitespace-nowrap" style={{ transform: scale < 1 ? `scale(${scale})` : undefined }}>{children}</span>
    </span>
  )
}

/** One raised surface per screen: label, cream hero numeral, one meta line. Tap the number to hide balances (persisted). */
export function BalanceHero({ label, minor, decimals, asset, meta, loading, error }: { label: string; minor?: string | null; decimals?: number | null; asset?: string | null; meta?: ReactNode; loading?: boolean; error?: ReactNode }) {
  const [hidden, setHidden] = useHideBalances()
  const toggle = () => { setHidden(!hidden); telegramSelectionHaptic() }
  return (
    <div className="mx-4 rounded-[var(--bk-r-surface)] bg-[var(--bk-raised)] p-5 shadow-[inset_0_1px_0_var(--bk-line-strong)]">
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{label}</p>
      <div className="mt-2 min-h-[48px] flex items-center">
        {loading ? <Skeleton className="w-[180px] h-[40px]" /> : error ? <span className="bk-num text-[44px] leading-[48px] text-[var(--bk-ink-3)]">--</span> : (
          <button type="button" onClick={toggle} aria-pressed={hidden} aria-label={hidden ? 'Show balance' : 'Hide balance'} className="bk-focus block w-full min-w-0 text-left rounded-md">
            <FitWidth watch={`${minor}|${decimals}|${asset}|${hidden}`}><AmountDisplay size="hero" minor={minor} decimals={decimals} asset={asset} hidden={hidden} /></FitWidth>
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
