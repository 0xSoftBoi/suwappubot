import { Link } from 'react-router-dom'
import type { ReactNode } from 'react'
import { BankShell } from './BankShell'
import { Icon, Sheet } from './ui'
import { TELEGRAM_DEEP_LINK, isWeb } from '../../lib/bankWebCapabilities'

/** Designed web-only state for a Telegram-only area. Rendered INSTEAD of the screen, so no form and no data request happens first. */
export function TelegramOnly({ name, why }: { name: string; why: string }) {
  return (
    <div role="status" className="max-w-md mx-auto px-6 py-14 text-center">
      <div className="mx-auto mb-5 grid h-14 w-14 place-items-center rounded-full bg-[var(--bk-accent-wash)] text-[var(--bk-accent)]"><Icon name="send" size={26} /></div>
      <h2 className="text-[20px] leading-7 font-semibold text-[var(--bk-ink)]">Do this in Telegram</h2>
      <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">{name} is available in the Suwappu Mini App. {why} needs your Telegram account, so it is not offered in a browser.</p>
      <a href={TELEGRAM_DEEP_LINK} target="_blank" rel="noreferrer" className="bk-focus mt-6 inline-flex min-h-[48px] w-full max-w-xs items-center justify-center rounded-[14px] bg-[var(--bk-accent)] px-5 text-[16px] font-semibold text-white">Open in Telegram</a>
      <div><Link to="/bank" className="bk-focus mt-3 inline-flex min-h-[44px] items-center text-[15px] font-medium text-[var(--bk-ink-2)]">Back to Home</Link></div>
    </div>
  )
}

/** Route guard: on web shows the Telegram-only state (children, and their data requests, never mount). In the Mini App it is transparent. */
export function WebGate({ name, why, children, inline = false }: { name: string; why: string; children: ReactNode; inline?: boolean }) {
  if (!isWeb()) return <>{children}</>
  if (inline) return <TelegramOnly name={name} why={why} />
  return <BankShell title={name}><TelegramOnly name={name} why={why} /></BankShell>
}

/** Small marker on nav entries that open the Telegram-only state on web. */
export function InTelegramTag() {
  return <span className="shrink-0 rounded-full border border-[var(--bk-line)] px-2 py-0.5 text-[11px] leading-4 font-medium text-[var(--bk-ink-2)]">In Telegram</span>
}

/** Sheet shown INSTEAD of a form on web for an action the server only accepts from the Mini App. */
export function TelegramOnlySheet({ name, why, onClose }: { name: string; why: string; onClose: () => void }) {
  return <Sheet title="Do this in Telegram" onClose={onClose}><TelegramOnly name={name} why={why} /></Sheet>
}
