import { useEffect, useState } from 'react'
import { approvalStore, useActiveApproval, useApprovalClaimed, type ActiveApproval, type ApprovalSummary } from '../../lib/bankApproval'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import { formatMinor } from '../../lib/bankApi'
import { Button, ReviewRow, Sheet, chainName } from './ui'
import { WalletApprovalActions, WalletApprovalBody } from './wallet/WalletApproval'

/** Seconds left until an ISO time (0 when past). Re-renders each second. */
export function useCountdown(iso: string | undefined): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const end = iso ? Date.parse(iso) : NaN
  return Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / 1000)) : 0
}

export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

/** Where this approval opens in Telegram: the bot, which answers with a button to the Mini App approval screen. */
export const approvalLink = (id: string) => `${TELEGRAM_BOT_URL}?start=approve_${encodeURIComponent(id)}`

/** Server-built deep link, accepted only when it is a https://t.me link. */
const tmeLink = (u?: string) => (u && /^https:\/\/t\.me\//.test(u) ? u : undefined)

/** Hero amount of what is being approved (server's amount, exact digits). */
export function SummaryHero({ s }: { s: ApprovalSummary }) {
  if (!s.amount) return null
  const txt = formatMinor(s.amount.minor, s.amount.decimals, { maxFrac: s.amount.decimals, minFrac: 2 })
  return (
    <p className="pb-3">
      <span className="bk-display text-[40px] leading-[44px] tabular-nums break-all">{txt}</span>
      <span className="ml-2 text-[15px] font-semibold text-[var(--bk-ink-2)]">{s.amount.asset}</span>
    </p>
  )
}

/** Who gets it and which account pays, straight from the server summary. Addresses are shown in full, monospace, wrapping. */
export function SummaryParties({ s }: { s: ApprovalSummary }) {
  if (!s.to && !s.fromAccount) return null
  const isAddr = s.to?.kind === 'address'
  return (
    <div className="rounded-[var(--bk-r-control)] bg-[var(--bk-surface-2,rgba(127,127,127,.08))] px-3 py-2.5 mb-2" data-testid="approval-parties">
      {s.fromAccount && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Paying from <span className="font-medium text-[var(--bk-ink)]">{s.fromAccount}</span></p>}
      {s.to && (
        <div className={s.fromAccount ? 'mt-1.5' : ''}>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">To{s.to.chain ? ` (${chainName(s.to.chain)})` : ''}</p>
          <p className={`text-[15px] leading-[22px] font-medium text-[var(--bk-ink)] ${isAddr ? 'font-mono break-all text-[14px]' : 'break-words'}`}>{s.to.display}</p>
          {s.to.telegram && !isAddr && !s.to.display.includes(s.to.telegram) && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{s.to.telegram}</p>}
        </div>
      )}
    </div>
  )
}

export function SummaryLines({ s }: { s: ApprovalSummary }) {
  // The parties block already shows who is paid and from which account; do not repeat those two rows.
  const dup = (label: string) => (!!s.to && label === 'To') || (!!s.fromAccount && label === 'From account')
  return <div>{s.lines.filter((l) => !dup(l.label)).map((l, i) => <ReviewRow key={`${l.label}-${i}`} label={l.label} value={l.value} />)}</div>
}

/** Body of the "Approve in Telegram" state. It shows the SERVER's summary: that, not the review screen, is what will be approved. */
export function ApprovalBody({ ap }: { ap: ActiveApproval }) {
  const left = useCountdown(ap.expiresAt)
  const text = ap.phase === 'sending' ? 'Approved. Sending now…' : ap.phase === 'cancelling' ? 'Cancelling…' : 'Waiting for your approval in Telegram'
  return (
    <div>
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{ap.summary.title}</p>
      <div className="mt-1"><SummaryHero s={ap.summary} /></div>
      <SummaryParties s={ap.summary} />
      <SummaryLines s={ap.summary} />
      {ap.method === 'wallet' ? <WalletApprovalBody ap={ap} left={left} /> : (<>
      <div className="mt-3 flex items-center gap-2.5 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3 py-2.5 text-[var(--bk-pending)]" role="status" aria-live="polite">
        <span aria-hidden className="w-4 h-4 shrink-0 rounded-full border-2 border-current border-r-transparent animate-spin" />
        <p className="text-[14px] leading-5 font-medium">{text}</p>
        {ap.phase === 'waiting' && <p className="ml-auto text-[13px] leading-[18px] tabular-nums shrink-0">{left > 0 ? `Expires in ${mmss(left)}` : 'Expired'}</p>}
      </div>
      <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Open Telegram, check this matches, and approve. Nothing is sent until you do.</p>
      </>)}
    </div>
  )
}

export function ApprovalActions({ ap }: { ap: ActiveApproval }) {
  if (ap.method === 'wallet') return <WalletApprovalActions ap={ap} />
  const busy = ap.phase !== 'waiting'
  return (
    <div className="flex flex-col gap-1">
      <a href={tmeLink(ap.deepLink) ?? approvalLink(ap.id)} target="_blank" rel="noreferrer" className="bk-press bk-focus flex h-[52px] w-full items-center justify-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] text-[15px] font-semibold text-[var(--bk-on-accent)] hover:bg-[var(--bk-accent-press)]">Open Telegram</a>
      <Button variant="text" disabled={busy} onClick={() => approvalStore.patch({ cancelRequested: true })} className="self-center">Cancel request</Button>
    </div>
  )
}

/** Fallback for actions that have no review dialog of their own (card freeze, toggles, ...): the same panel as a dialog. */
export function ApprovalHost() {
  const ap = useActiveApproval()
  const claimed = useApprovalClaimed()
  if (!ap || claimed) return null
  return <Sheet title={ap.method === 'wallet' ? 'Approve in your wallet' : 'Approve in Telegram'} dismissible={false} stickyFooter onClose={() => {}} footer={<ApprovalActions ap={ap} />}><ApprovalBody ap={ap} /></Sheet>
}
