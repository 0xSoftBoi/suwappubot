/** Shared pieces of the "Get paid" screens: stepped flow screen, link QR, escrow wording. */
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { Button, Icon, QRTile, Stepper, hasTelegramChrome, useBackButton, useMainButton } from './ui'
import { SAFE_TOP } from './BankShell'
import { copyText, shareLink } from './share'
import { track } from './track'

/** Decimals for an asset on a chain: the asset registry first, then any account holding it. Null while unknown. */
export function useDecimals() {
  const assets = useBankAssets()
  const accounts = useBankAccounts()
  return (asset?: string, chain?: string): number | null =>
    assets.data?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? accounts.data?.find((a) => a.asset === asset && a.chain === chain)?.decimals ?? null
}

/**
 * Full-screen stepped flow. Telegram BackButton goes back a step (closes on step 1); MainButton is the footer action
 * (an in-page primary outside Telegram). Content scrolls; the footer never moves under the keyboard.
 */
export function FlowScreen({ step, total, stepTitle, heading, onBack, action, secondary, children }: {
  step: number; total?: number; stepTitle?: string; heading: string; onBack: () => void
  action: { label: string; enabled: boolean; loading?: boolean; onClick: () => void } | null; secondary?: { label: string; onClick: () => void }; children: ReactNode
}) {
  useBackButton(onBack)
  const native = useMainButton(action ? { text: action.label, enabled: action.enabled, loading: action.loading, onClick: action.onClick } : null)
  const tg = hasTelegramChrome()
  return createPortal(
    <div className="bk fixed inset-0 z-[58] flex flex-col max-w-xl mx-auto bk-overlay bg-[var(--bk-canvas)]" style={{ paddingTop: SAFE_TOP }} role="dialog" aria-modal="true" aria-label={heading}>
      <div className="shrink-0 pt-2 pb-3">
        <div className="flex items-center px-2 min-h-11">
          {!tg && <button type="button" aria-label="Back" onClick={onBack} className="bk-focus w-11 h-11 grid place-items-center text-[var(--bk-ink-2)]"><Icon name="back" size={22} /></button>}
          {tg && <span className="w-2" />}
        </div>
        {total ? <Stepper step={step} total={total} title={stepTitle} /> : null}
        <h1 className="px-4 mt-4 text-[22px] leading-7 font-medium tracking-[-0.02em]">{heading}</h1>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-6">{children}{secondary && <div className="px-4 mt-4 flex justify-center"><Button variant="text" onClick={secondary.onClick}>{secondary.label}</Button></div>}{native && <div aria-hidden className="h-16" />}</div>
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
export function LinkQR({ url, shareText, qrBehind = false }: { url: string; shareText: string; /** Inside Telegram the job is sharing; the QR waits behind a button. */ qrBehind?: boolean }) {
  const [qr, setQr] = useState(!qrBehind)
  return (
    <div className="flex flex-col items-center">
      {qr && <QRTile value={url} label="QR code for the payment link" size={188} />}
      <p className="mt-4 bk-mono text-[12px] leading-[18px] text-[var(--bk-ink-2)] text-center break-all max-w-[300px]">{url}</p>
      <div className="mt-3 flex gap-2">
        <Button variant="secondary" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(url)} className="!h-11">Copy link</Button>
        <Button variant="secondary" icon={<Icon name="share" size={18} />} onClick={() => { track({ e: 'bank_getpaid_link_shared' }); shareLink(url, shareText) }} className="!h-11">Share</Button>
        {qrBehind && <Button variant="secondary" onClick={() => setQr((v) => !v)} className="!h-11">{qr ? 'Hide QR' : 'Show QR'}</Button>}
      </div>
    </div>
  )
}

/** One plain sentence for an escrow or milestone status: who holds the money and what happens next. */
export const escrowLine = (s: string): string => ({ funded: 'Held until delivery', delivered: 'Delivered, waiting for release', disputed: 'In dispute', released: 'Released to the seller', refunded: 'Refunded to the buyer', completed: 'Completed', partially_released: 'Partly released' } as Record<string, string>)[s] ?? 'In progress'
