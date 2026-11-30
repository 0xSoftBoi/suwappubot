import { useNavigate } from 'react-router-dom'
import type { BankInbox, BankSummary, InboxItem, InboxType, SummaryAccount } from '../../lib/bankApi'
import { formatMinor, isMinor } from '../../lib/bankApi'
import { useDataAgeMinutes, agoText } from '../../hooks/bank/useBankQuery'
import { useInbox } from '../../hooks/bank/useBankData'
import { shortDate } from './format'
import { AmountDisplay, Avatar, Button, ErrorState, Icon, ListRow, ReviewRow, Section, Sheet, SkeletonList, StatusPill, chainName, type IconName } from './ui'

/** Anything cached longer than this must show its age (and warn). */
export const OLD_MINUTES = 5

/** USD minor (2 decimals) -> "$12.34". Bigint only. */
export const usd = (minor: string | null | undefined): string => (isMinor(minor) ? `$${formatMinor(minor, 2, { minFrac: 2, maxFrac: 2 })}` : '--')

/** Quiet "Updated 2 min ago" under the hero. Turns amber once the number is older than 5 minutes. */
export function UpdatedLine({ asOf, dataUpdatedAt, fetching, onlyOld = false }: { asOf: string | null | undefined; dataUpdatedAt?: number; fetching?: boolean; onlyOld?: boolean }) {
  // The server timestamp is when the numbers were computed; the client cache time only matters if it is older.
  const age = useDataAgeMinutes(asOf ? Date.parse(asOf) : dataUpdatedAt)
  if (age === null) return null
  const old = age >= OLD_MINUTES
  if (onlyOld && !old) return null
  return (
    <span className={`block ${onlyOld ? 'px-4 pt-2 text-[13px] leading-[18px] ' : ''}${old ? 'text-[var(--bk-pending)]' : 'text-[var(--bk-ink-3)]'}`} aria-live="polite">
      {fetching ? 'Refreshing… ' : ''}Updated {agoText(asOf ?? new Date(dataUpdatedAt ?? Date.now()).toISOString())}
    </span>
  )
}

/** Visible banner: the server says the numbers may be out of date. */
export function StaleBanner({ reason, onRetry, busy }: { reason?: string | null; onRetry?: () => void; busy?: boolean }) {
  return (
    <div role="status" className="mx-4 mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3.5 py-3 flex items-start gap-3">
      <Icon name="clock" size={18} className="shrink-0 mt-0.5 text-[var(--bk-pending)]" />
      <div className="min-w-0 flex-1">
        <p className="text-[15px] leading-5 font-medium text-[var(--bk-ink)]">These numbers may be out of date</p>
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{reason?.trim() || 'Some prices or balances could not be refreshed. Your money is safe.'}</p>
        {onRetry && <button type="button" onClick={onRetry} disabled={busy} className="bk-focus min-h-[44px] -ml-2 px-2 text-[15px] font-semibold text-[var(--bk-accent)]">{busy ? 'Refreshing…' : 'Refresh'}</button>}
      </div>
    </div>
  )
}

/** Account-level reconcile mark: only drift is flagged. */
export const driftIds = (s: BankSummary): Set<string> => new Set(s.freshness.reconcile.filter((r) => r.status === 'drift').map((r) => r.accountId))

const SOURCE: Record<string, string> = { 'prices.ts:usd': 'live market price', assumed_peg: 'assumed 1:1 peg' }
const rateText = (a: SummaryAccount) => {
  const r = a.reporting
  if (!r) return 'No price available'
  return r.assumedPeg ? 'Valued 1:1 with the US dollar' : `1 ${a.asset} = $${r.rate}`
}

/** "Show exact amount / how this is calculated": each account's value with rate, source and as-of time. */
export function HowCalculatedSheet({ s, onClose }: { s: BankSummary; onClose: () => void }) {
  const when = (iso: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' }).format(new Date(iso))
  return (
    <Sheet title="How this is calculated" onClose={onClose}>
      <div className="pb-2">
        <AmountDisplay size="lg" minor={s.total.totalMinor} decimals={2} asset="USD" full />
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">Each account is valued in US dollars at the price below. The total adds up only the accounts that have a price.</p>
      </div>
      {s.accounts.map((a) => (
        <div key={a.id} className="py-3 border-b border-[var(--bk-line)] last:border-b-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[15px] leading-5 font-medium truncate">{a.name}</p>
              <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{a.asset} on {chainName(a.chain)}</p>
            </div>
            <div className="text-right shrink-0">
              {a.reporting ? <AmountDisplay minor={a.reporting.valueMinor} decimals={2} asset="USD" full /> : <span className="text-[15px] text-[var(--bk-ink-3)]">Not counted</span>}
              <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]"><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} full className="!text-[13px] !font-normal !text-[var(--bk-ink-2)]" /></p>
            </div>
          </div>
          <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] mt-1.5">
            {rateText(a)}
            {a.reporting && <> · {SOURCE[a.reporting.rateSource] ?? a.reporting.rateSource} · {when(a.reporting.rateAsOf)}</>}
          </p>
        </div>
      ))}
      {s.accountsTruncated && <p className="text-[13px] text-[var(--bk-ink-2)] pt-2">Only your first {s.accounts.length} accounts are listed here.</p>}
      {s.total.excluded.length > 0 && (
        <div className="pt-3">
          <p className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Not included</p>
          {s.total.excluded.map((x) => {
            const acct = s.accounts.find((a) => a.id === x.accountId)
            return <ReviewRow key={x.accountId} label={x.asset} value={<span><AmountDisplay minor={x.balanceMinor} decimals={acct?.decimals ?? null} asset={x.asset} full /><span className="block text-[12px] font-normal text-[var(--bk-ink-2)]">{x.reason || 'No price available'}</span></span>} />
          })}
        </div>
      )}
      {s.freshness.ratesAsOf && <p className="text-[12px] leading-4 text-[var(--bk-ink-3)] pt-3">Prices as of {when(s.freshness.ratesAsOf)}. Balances as of {when(s.freshness.asOf)}.</p>}
    </Sheet>
  )
}

/** Plain secondary line for anything the total leaves out. */
export function excludedLine(s: BankSummary): string | null {
  if (s.total.excluded.length === 0) return null
  const parts = s.total.excluded.map((x) => {
    const a = s.accounts.find((y) => y.id === x.accountId)
    return `${formatMinor(x.balanceMinor, a?.decimals ?? null, { minFrac: 2, maxFrac: 2 })} ${x.asset}`
  })
  return `Not included: ${parts.slice(0, 2).join(', ')}${parts.length > 2 ? ` and ${parts.length - 2} more` : ''} — no price available`
}

// ---------------------------------------------------------------- inbox

const ICON: Record<InboxType, IconName> = {
  approval: 'business', invoice_due: 'invoice', invoice_overdue_receivable: 'invoice', claim_incoming: 'receive', claim_expiring: 'clock',
  credit_health: 'alert', card_refund: 'card', transfer_stuck: 'clock', payroll_funding: 'people', ops_alert: 'clock',
}

const SEV: Record<InboxItem['severity'], { status: string; label: string } | null> = { critical: { status: 'critical', label: 'Urgent' }, warn: { status: 'warn', label: 'Soon' }, info: null }

function dueMeta(i: InboxItem): { text: string; late: boolean } | null {
  if (!i.dueAt) return null
  const t = Date.parse(i.dueAt)
  if (!Number.isFinite(t)) return null
  return { text: `${t < Date.now() ? 'Was due' : 'Due'} ${shortDate(i.dueAt)}`, late: t < Date.now() }
}

export function InboxRow({ i, onOpen }: { i: InboxItem; onOpen: (href: string) => void }) {
  const due = dueMeta(i)
  const sev = SEV[i.severity]
  const hasAmount = isMinor(i.amountMinor) && typeof i.decimals === 'number' && !!i.asset
  return (
    <ListRow
      onClick={() => onOpen(i.href)}
      chevron={!hasAmount && !sev}
      leading={<Avatar icon={ICON[i.type] ?? 'inbox'} />}
      title={i.title}
      meta={<>{i.subtitle}{due && <span className={due.late ? 'text-[var(--bk-fail)]' : ''}>{i.subtitle ? ' · ' : ''}{due.text}</span>}</>}
      trailing={hasAmount || sev ? <>{hasAmount && <AmountDisplay minor={i.amountMinor} decimals={i.decimals} asset={i.asset} />}{sev && <StatusPill status={sev.status} label={sev.label} />}</> : undefined}
    />
  )
}

/** Quiet row when the server could not load part of the inbox. */
export function PartialRow({ what, onRetry, busy }: { what: string; onRetry: () => void; busy?: boolean }) {
  return (
    <div className="px-4 min-h-[44px] flex items-center justify-between gap-3 text-[13px] text-[var(--bk-ink-2)]">
      <span>{what}</span>
      <button type="button" onClick={onRetry} disabled={busy} className="bk-focus min-h-[44px] px-2 -mr-2 font-semibold text-[var(--bk-accent)]">{busy ? 'Retrying…' : 'Retry'}</button>
    </div>
  )
}

export const inboxCount = (b: BankInbox | undefined) => b?.items.length ?? 0

/** Home "Needs you": top three from /inbox. Renders nothing when there is nothing to do and nothing failed. */
export function NeedsYou({ limit = 3 }: { limit?: number }) {
  const nav = useNavigate()
  const q = useInbox()
  const b = q.data
  const items = b?.items ?? []
  if (q.isLoading) return <Section title="Needs you"><SkeletonList rows={2} /></Section>
  if (q.isError && !b) return <Section title="Needs you"><ErrorState what="Couldn't check what needs you." error={q.error} onRetry={() => void q.refetch()} /></Section>
  if (items.length === 0 && !b?.partial) return null
  return (
    <Section title="Needs you" action={items.length > limit ? <Button variant="text" onClick={() => nav('/bank/needs-you')}>{`See all ${items.length}`}</Button> : undefined}>
      {items.slice(0, limit).map((i) => <InboxRow key={i.id} i={i} onOpen={nav} />)}
      {b?.partial && <PartialRow what="Some items couldn't be loaded" onRetry={() => void q.refetch()} busy={q.isFetching} />}
    </Section>
  )
}
