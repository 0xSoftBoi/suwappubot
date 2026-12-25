import { useNavigate } from 'react-router-dom'
import type { BankInbox, BankSummary, HeldItem, InboxItem, InboxType, OnchainStatus, ReconcileReport, SummaryAccount } from '../../lib/bankApi'
import { formatMinor, isMinor } from '../../lib/bankApi'
import { useDataAgeMinutes, agoText } from '../../hooks/bank/useBankQuery'
import { useInbox } from '../../hooks/bank/useBankData'
import { moneyText, shortDate } from './format'
import { humanizeKey } from './humanError'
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

// ---------------------------------------------------------------- on-chain sync (never shows a state the server did not assert)

export interface SyncInfo { state: OnchainStatus; checkedAt: string | null }

/** Per-account on-chain status from /summary. Missing data is "unknown", never "in sync". A ledger-internal drift also counts as drift. */
export function syncOf(s: BankSummary, id: string): SyncInfo {
  const r = s.freshness.reconcile.find((x) => x.accountId === id)
  if (!r) return { state: 'unknown', checkedAt: null }
  if (r.status === 'drift') return { state: 'drift', checkedAt: r.lastCheckedAt }
  if (!r.onchain) return { state: 'unknown', checkedAt: null }
  return { state: r.onchain.status, checkedAt: r.onchain.checkedAt }
}

const SYNC_SHORT: Record<OnchainStatus, string> = { in_sync: 'Matches the network', settling: 'Settling', drift: 'May not match the network', unknown: "Can't verify right now" }
export const syncShort = (i: SyncInfo) => SYNC_SHORT[i.state]
const checked = (i: SyncInfo) => (i.checkedAt ? `checked ${agoText(i.checkedAt)}` : 'not checked yet')

/** Plain amount for a signed minor string ("1.00 USDC"), bigint only. */
const absAmount = (minor: string | null | undefined, decimals: number | null, asset: string) => {
  if (typeof minor !== 'string') return null
  const m = minor.startsWith('-') ? minor.slice(1) : minor
  return isMinor(m) ? moneyText(m, decimals, asset) : null
}

/** Account detail: the on-chain status in words. In sync is a quiet line; everything else is a visible note. */
export function SyncNote({ info, report, asset, decimals, flight }: { info: SyncInfo; report?: ReconcileReport; asset: string; decimals: number | null; flight?: { inMinor?: string; outMinor?: string } }) {
  const gap = absAmount(report?.deltaMinor, decimals, asset)
  if (info.state === 'in_sync') {
    return <p className="px-5 pt-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)] flex items-center gap-1.5"><Icon name="check" size={14} className="shrink-0" />Matches the network · {checked(info)}</p>
  }
  const settling = info.state === 'settling'
  const inflight = report?.inFlightTransfers ?? 0
  // Server-stated in-flight amounts for this caller (summary onchain.inFlight*Minor); shown only when non-zero.
  const nz = (m?: string) => (isMinor(m) && BigInt(m) > 0n ? moneyText(m, decimals, asset) : null)
  const fin = nz(flight?.inMinor)
  const fout = nz(flight?.outMinor)
  return (
    <div role="status" className="mx-4 mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3.5 py-3 flex items-start gap-3">
      <Icon name={info.state === 'drift' ? 'alert' : 'clock'} size={18} className="shrink-0 mt-0.5 text-[var(--bk-pending)]" />
      <div className="min-w-0">
        <p className="text-[15px] leading-5 font-medium text-[var(--bk-ink)]">{settling ? 'Settling' : info.state === 'drift' ? 'Balance may not match the network' : "Can't verify right now"}</p>
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">
          {settling && <>{gap && gap !== moneyText('0', decimals, asset) ? `${gap} is still in flight` : 'A transfer is still finishing'}{inflight > 0 ? ` (${inflight} transfer${inflight === 1 ? '' : 's'})` : ''}. Your balance already counts it.</>}
          {info.state === 'drift' && <>We're checking this. Your money is safe.{gap ? ` The difference is ${gap}.` : ''}</>}
          {info.state === 'unknown' && "We couldn't read this account on the network, so we won't call it matched."}
        </p>
        {settling && (fin || fout) && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{[fin && `${fin} coming in`, fout && `${fout} going out`].filter(Boolean).join(' · ')}.</p>}
        <p className="text-[12px] leading-4 text-[var(--bk-ink-3)] mt-1">Last {checked(info)}</p>
      </div>
    </div>
  )
}

const SOURCE: Record<string, string> = { 'prices.ts:usd': 'live market price', assumed_peg: 'assumed 1:1 peg' }
const whenText = (iso: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' }).format(new Date(iso))
const rateText = (reporting: SummaryAccount['reporting'], asset: string) => {
  if (!reporting) return 'No price available'
  return reporting.assumedPeg ? `${asset} valued 1:1 with the US dollar (assumed, no live price)` : `1 ${asset} = $${reporting.rate}`
}
const EXCLUDED_REASON: Record<string, string> = { no_rate: 'No price available', unsupported_asset: "We can't price this asset yet" }
const excludedWhy = (r: string) => EXCLUDED_REASON[r] ?? (r && !/_/.test(r) ? r : 'No price available')
const KIND_HELD: Record<HeldItem['kind'], string> = { escrow: 'Escrow', claim_link: 'Unclaimed link', pool: 'Payout pool' }

/** One account block in the sheet: ledger balance, on-chain status + checked-at, rate + source + as-of. */
function SheetAccount({ a, sync }: { a: SummaryAccount; sync: SyncInfo }) {
  const r = a.reporting
  return (
    <div className="py-3 border-b border-[var(--bk-line)] last:border-b-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] leading-5 font-medium truncate">{a.displayName || a.name}</p>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{a.asset} on {chainName(a.chain)}</p>
        </div>
        {r ? <AmountDisplay minor={r.valueMinor} decimals={2} asset="USD" full /> : <span className="text-[15px] text-[var(--bk-ink-3)]">Not counted</span>}
      </div>
      <dl className="mt-1.5 text-[12px] leading-4 text-[var(--bk-ink-2)] space-y-0.5">
        <div className="flex justify-between gap-3"><dt>{a.valueBasis === 'current_value' ? 'Ledger balance (value read live)' : 'Ledger balance'}</dt><dd className="bk-num text-right"><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} full className="!text-[12px] !font-normal !text-[var(--bk-ink-2)]" /></dd></div>
        <div className="flex justify-between gap-3"><dt>On the network</dt><dd className="text-right">{syncShort(sync)} · {checked(sync)}</dd></div>
        <div className="flex justify-between gap-3"><dt>Price</dt><dd className="text-right">{rateText(r, a.asset)}</dd></div>
        {r && <div className="flex justify-between gap-3"><dt>Source</dt><dd className="text-right">{SOURCE[r.rateSource] ?? r.rateSource} · as of {whenText(r.rateAsOf)}</dd></div>}
      </dl>
    </div>
  )
}

/** "Show exact amount / how this is calculated": the spendable total, then each account, then Held (never in the total), then what is left out. */
export function HowCalculatedSheet({ s, onClose }: { s: BankSummary; onClose: () => void }) {
  const spendable = s.accounts.filter((a) => a.bucket !== 'held')
  const held = s.held
  return (
    <Sheet title="How this is calculated" onClose={onClose}>
      <div className="pb-2">
        <AmountDisplay size="lg" minor={s.total.totalMinor} decimals={2} asset="USD" full />
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">Only money you can spend. Each account is valued in US dollars at the price below and rounded down to the cent. Held money is not in this total.</p>
      </div>
      {spendable.map((a) => <SheetAccount key={a.id} a={a} sync={syncOf(s, a.id)} />)}
      {s.accountsTruncated && <p className="text-[13px] text-[var(--bk-ink-2)] pt-2">Only your first {s.accounts.length} accounts are listed here.</p>}
      {held && held.items.length > 0 && (
        <div className="pt-3">
          <div className="flex items-baseline justify-between"><p className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Held, not in the total</p><AmountDisplay minor={held.totalMinor} decimals={2} asset="USD" full className="!text-[13px]" /></div>
          {held.items.map((h) => <HeldRow key={h.accountId} h={h} s={s} compact />)}
        </div>
      )}
      {s.total.excluded.length > 0 && (
        <div className="pt-3">
          <p className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Not included</p>
          {s.total.excluded.map((x) => {
            const acct = s.accounts.find((a) => a.id === x.accountId)
            return <ReviewRow key={x.accountId} label={x.asset} value={<span><AmountDisplay minor={x.balanceMinor} decimals={acct?.decimals ?? null} asset={x.asset} full /><span className="block text-[12px] font-normal text-[var(--bk-ink-2)]">{excludedWhy(x.reason)}</span></span>} />
          })}
        </div>
      )}
      {s.freshness.ratesAsOf && <p className="text-[12px] leading-4 text-[var(--bk-ink-3)] pt-3">Prices as of {whenText(s.freshness.ratesAsOf)}. Balances as of {whenText(s.freshness.asOf)}.</p>}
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

// ---------------------------------------------------------------- holds (per-account breakdown)

const HOLD_KIND: Record<string, string> = {
  'pending-transfer': 'Pending transfer', card: 'Card authorization', card_shortfall: 'Card shortfall', escrow: 'Escrow', 'agent-pay': 'Agent payment',
  stream: 'Payment stream', collateral: 'Loan collateral', receivable_collection: 'Invoice collection',
}
/** Why money is held: one row per server hold with its release condition. Falls back to nothing when the server sent no breakdown. */
export function HoldBreakdown({ holds, decimals, asset }: { holds?: SummaryAccount['holds']; decimals: number | null; asset: string }) {
  if (!holds || holds.length === 0) return null
  return (
    <div className="pt-3">
      <p className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Why it is held</p>
      {holds.map((h, i) => (
        <div key={`${h.kind}-${i}`} className="flex items-start justify-between gap-3 py-2.5 border-b border-[var(--bk-line)] last:border-b-0">
          <div className="min-w-0">
            <p className="text-[15px] leading-5 font-medium">{HOLD_KIND[h.kind] ?? humanizeKey(h.kind)}</p>
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{h.releaseCondition}</p>
          </div>
          <AmountDisplay minor={h.amountMinor} decimals={decimals} asset={asset} full />
        </div>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- held money

function HeldRow({ h, s, compact = false, hidden = false }: { h: HeldItem; s: BankSummary; compact?: boolean; hidden?: boolean }) {
  const acct = s.accounts.find((a) => a.id === h.accountId)
  const dec = acct?.decimals ?? null
  return (
    <div className={`flex items-start justify-between gap-3 ${compact ? 'py-2.5' : 'px-4 py-3'} border-b border-[var(--bk-line)] last:border-b-0`}>
      <div className="min-w-0">
        <p className="text-[15px] leading-5 font-medium">{KIND_HELD[h.kind] ?? 'Held'}</p>
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{h.releaseCondition}</p>
      </div>
      <div className="shrink-0 text-right">
        {h.reporting ? <AmountDisplay minor={h.reporting.valueMinor} decimals={2} asset="USD" hidden={hidden} /> : <span className="text-[13px] text-[var(--bk-ink-3)]">No price</span>}
        <p className="text-[12px] leading-4 text-[var(--bk-ink-2)]"><AmountDisplay minor={h.balanceMinor} decimals={dec} asset={h.asset} hidden={hidden} className="!text-[12px] !font-normal !text-[var(--bk-ink-2)]" />{h.reporting?.assumedPeg ? ' · valued 1:1' : ''}</p>
      </div>
    </div>
  )
}

/** Home: money that is in escrow / unclaimed links. Own subtotal, each item says when (and whether) it comes back. Never folded into the total. */
export function HeldSection({ s, hidden }: { s: BankSummary; hidden?: boolean }) {
  const h = s.held
  if (!h || h.items.length === 0) return null
  return (
    <Section title="Held, not in your total" action={<span className="bk-num text-[13px] font-semibold text-[var(--bk-ink-2)]">{hidden ? '$••••' : usd(h.totalMinor)}</span>}>
      {h.items.map((i) => <HeldRow key={i.accountId} h={i} s={s} hidden={hidden} />)}
      {h.excluded.length > 0 && <p className="px-4 pt-2 text-[12px] leading-4 text-[var(--bk-ink-3)]">{h.excluded.length} held {h.excluded.length === 1 ? 'amount has' : 'amounts have'} no price and {h.excluded.length === 1 ? "isn't" : "aren't"} in this subtotal.</p>}
    </Section>
  )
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
      meta={<>{due && <span className={due.late ? 'text-[var(--bk-fail)]' : ''}>{due.text}{i.subtitle ? ' · ' : ''}</span>}{i.subtitle}</>}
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

export const inboxCount = (b: BankInbox | undefined) => (b?.items.length ?? 0) + (b?.pendingApprovals?.length ?? 0)

/**
 * Home "Needs you". `critical` renders only when the top item is urgent (above Accounts); `rest` renders otherwise (below Accounts).
 * One row plus a count, so the work queue never pushes the accounts off the first screen.
 */
export function NeedsYou({ limit = 1, mode = 'rest' }: { limit?: number; mode?: 'critical' | 'rest' }) {
  const nav = useNavigate()
  const q = useInbox()
  const b = q.data
  const items = b?.items ?? []
  const pending = b?.pendingApprovals ?? []
  // A pending approval (browser sign-in or a money move waiting on you) is the most urgent thing there is: first, above Accounts.
  const urgent = pending.length > 0 || items[0]?.severity === 'critical'
  if (mode === 'critical' && !urgent) return null
  if (mode === 'rest' && urgent) return null
  if (q.isLoading) return mode === 'rest' ? <Section title="Needs you"><SkeletonList rows={1} /></Section> : null
  if (q.isError && !b) return mode === 'rest' ? <Section title="Needs you"><ErrorState what="Couldn't check what needs you." error={q.error} onRetry={() => void q.refetch()} /></Section> : null
  if (items.length === 0 && pending.length === 0 && !b?.partial) return null
  const total = items.length + pending.length
  const room = Math.max(0, limit - pending.length)
  return (
    <Section title="Needs you" action={total > pending.length + room ? <Button variant="text" onClick={() => nav('/bank/needs-you')}>{`See all ${total}`}</Button> : undefined}>
      {pending.map((a) => <ListRow key={a.id} leading={<Avatar icon="alert" />} title={a.kind === 'login' ? 'Approve a browser sign-in' : a.summary.title} meta={`From ${a.summary.requestedFrom.ua || 'a browser'}`} chevron onClick={() => nav(a.kind === 'login' ? `/bank/approve/login/${a.id}` : `/bank/approve/${a.id}`)} />)}
      {items.slice(0, room).map((i) => <InboxRow key={i.id} i={i} onOpen={nav} />)}
      {b?.partial && <PartialRow what="Some items couldn't be loaded" onRetry={() => void q.refetch()} busy={q.isFetching} />}
    </Section>
  )
}
