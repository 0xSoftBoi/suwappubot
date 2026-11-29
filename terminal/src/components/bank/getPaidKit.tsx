/** Shared pieces of the "Get paid" screens (WP5): account picker, stepped flow screen, link QR, timeline, small helpers. */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import QRCode from 'qrcode'
import { type BankAccount } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { a11yToast } from '@/lib/a11yToast'
import { AmountDisplay, Avatar, Button, Icon, ListRow, Sheet, Stepper, chainName, hasTelegramChrome, useBackButton, useMainButton } from './ui'
import { SAFE_TOP } from './BankShell'

export const copyText = (t: string) => navigator.clipboard.writeText(t).then(() => a11yToast.success('Copied'), () => a11yToast.error("Couldn't copy. Select the text and copy it by hand."))

/** Opens Telegram's share sheet when inside Telegram, the system share sheet elsewhere, else copies. */
export function shareLink(url: string, text: string) {
  const w = (typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined) as unknown as { openTelegramLink?: (u: string) => void } | undefined
  if (w?.openTelegramLink) { w.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`); return }
  if (typeof navigator !== 'undefined' && navigator.share) { navigator.share({ url, text }).catch(() => undefined); return }
  void copyText(url)
}

export const shortDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '')
export const longDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '')
export const accountName = (a: BankAccount) => a.label || (a.kind === 'savings' ? 'Savings' : 'Spending')
export const networkLine = (asset: string, chain: string) => `${asset} on ${chainName(chain)}`

/** Decimals for an asset on a chain: the asset registry first, then any account holding it. Null while unknown. */
export function useDecimals() {
  const assets = useBankAssets()
  const accounts = useBankAccounts()
  return (asset?: string, chain?: string): number | null =>
    assets.data?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? accounts.data?.find((a) => a.asset === asset && a.chain === chain)?.decimals ?? null
}

/** Field-looking button that opens a sheet of accounts with balances. Replaces the native select. */
export function AccountPicker({ label, accounts, value, onChange, title = 'Choose an account' }: { label: string; accounts: BankAccount[]; value: string; onChange: (id: string) => void; title?: string }) {
  const [open, setOpen] = useState(false)
  const a = accounts.find((x) => x.id === value)
  return (
    <div className="px-4">
      <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">{label}</span>
      <button type="button" onClick={() => setOpen(true)} className="bk-focus w-full min-h-14 px-3.5 py-2 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)] flex items-center gap-3 text-left">
        <span className="flex-1 min-w-0">
          <span className={`block truncate text-[15px] leading-5 font-medium ${a ? '' : 'text-[var(--bk-ink-3)]'}`}>{a ? accountName(a) : 'Choose an account'}</span>
          {a && <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{networkLine(a.asset, a.chain)}</span>}
        </span>
        {a && <AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} className="shrink-0" />}
        <Icon name="down" size={16} className="shrink-0 text-[var(--bk-ink-3)]" />
      </button>
      {open && (
        <Sheet title={title} onClose={() => setOpen(false)}>
          <div className="-mx-5 pb-2">
            {accounts.length === 0 && <p className="px-5 py-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">No account fits this. Open an account on the Bank home first.</p>}
            {accounts.map((x) => (
              <ListRow
                key={x.id}
                onClick={() => { onChange(x.id); setOpen(false) }}
                leading={<Avatar icon={x.id === value ? 'check' : 'bank'} />}
                title={accountName(x)}
                meta={networkLine(x.asset, x.chain)}
                trailing={<AmountDisplay minor={x.balanceMinor} decimals={x.decimals} asset={x.asset} />}
              />
            ))}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/**
 * Full-screen stepped flow. Telegram BackButton goes back a step (closes on step 1); MainButton is the footer action
 * (an in-page primary outside Telegram). Content scrolls; the footer never moves under the keyboard.
 */
export function FlowScreen({ step, total, stepTitle, heading, onBack, action, children }: {
  step: number; total?: number; stepTitle?: string; heading: string; onBack: () => void
  action: { label: string; enabled: boolean; loading?: boolean; onClick: () => void } | null; children: ReactNode
}) {
  useBackButton(onBack)
  const native = useMainButton(action ? { text: action.label, enabled: action.enabled, loading: action.loading, onClick: action.onClick } : null)
  const tg = hasTelegramChrome()
  return createPortal(
    <div className="bk fixed inset-0 z-[58] flex flex-col max-w-xl mx-auto bg-[var(--bk-canvas)]" style={{ paddingTop: SAFE_TOP }} role="dialog" aria-modal="true" aria-label={heading}>
      <div className="shrink-0 pt-2 pb-3">
        <div className="flex items-center px-2 min-h-11">
          {!tg && <button type="button" aria-label="Back" onClick={onBack} className="bk-focus w-11 h-11 grid place-items-center text-[var(--bk-ink-2)]"><Icon name="back" size={22} /></button>}
          {tg && <span className="w-2" />}
        </div>
        {total ? <Stepper step={step} total={total} title={stepTitle} /> : null}
        <h1 className="px-4 mt-4 text-[22px] leading-7 font-medium tracking-[-0.02em]">{heading}</h1>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-6">{children}{native && <div aria-hidden className="h-16" />}</div>
      {action && !native && (
        <div className="shrink-0 px-4 pt-3 border-t border-[var(--bk-line)] bg-[var(--bk-canvas)]" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
          <Button block disabled={!action.enabled} loading={action.loading} onClick={action.onClick}>{action.label}</Button>
        </div>
      )}
    </div>,
    document.body,
  )
}

/** A payment link as a scannable cream tile plus the link and Copy / Share. */
export function LinkQR({ url, shareText }: { url: string; shareText: string }) {
  const [svg, setSvg] = useState('')
  useEffect(() => {
    let live = true
    QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0A0B0F', light: '#FAF3E6' } }).then((s) => live && setSvg(s)).catch(() => live && setSvg(''))
    return () => { live = false }
  }, [url])
  return (
    <div className="flex flex-col items-center">
      <div className="rounded-[var(--bk-r-surface)] bg-[var(--bk-cream)] p-4">
        <div role="img" aria-label="QR code for the payment link" className="w-[188px] h-[188px] [&>svg]:w-full [&>svg]:h-full" dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
      <p className="mt-4 bk-mono text-[12px] leading-[18px] text-[var(--bk-ink-2)] text-center break-all max-w-[300px]">{url}</p>
      <div className="mt-3 flex gap-2">
        <Button variant="secondary" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(url)} className="!h-11">Copy link</Button>
        <Button variant="secondary" icon={<Icon name="share" size={18} />} onClick={() => shareLink(url, shareText)} className="!h-11">Share</Button>
      </div>
    </div>
  )
}

/** Thin progress bar; `tone` leaf for money received, accent for streaming. */
export function Progress({ pct, tone = 'in', label }: { pct: number; tone?: 'in' | 'accent'; label: string }) {
  const p = Math.max(0, Math.min(100, pct))
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p)} className="h-1.5 rounded-full bg-[var(--bk-line-strong)] overflow-hidden">
      <div className={`h-full rounded-full ${tone === 'in' ? 'bg-[var(--bk-in)]' : 'bg-[var(--bk-accent)]'}`} style={{ width: `${p}%` }} />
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

/** One plain sentence for an escrow or milestone status: who holds the money and what happens next. */
export const escrowLine = (s: string): string => ({ funded: 'Held until delivery', delivered: 'Delivered, waiting for release', disputed: 'In dispute', released: 'Released to the seller', refunded: 'Refunded to the buyer', completed: 'Completed', partially_released: 'Partly released' } as Record<string, string>)[s] ?? 'In progress'
