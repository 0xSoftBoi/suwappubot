import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { a11yToast } from '@/lib/a11yToast'
import type { FeedItem, FeedItemType, LedgerEntry } from '../../lib/bankApi'
import { useFeed, type FeedFilter } from '../../hooks/bank/useBankData'
import { exactMoneyText } from './format'
import { AmountDisplay, Button, DateHeader, EmptyState, ErrorState, ReviewRow, DetailPanel, StatusPill, moneyState, useDesktop, SkeletonList, TransactionRow, amountParts, chainName, groupByDate, rowTime, shortAddress, statusLabel, type IconName } from './ui'
import { PartialRow, UpdatedLine } from './overview'
import { track } from './track'

const KIND_LABEL: Record<FeedItemType, string> = {
  transfer: 'Transfer', fx: 'Converted', earn_deposit: 'Savings', earn_withdrawal: 'Savings', earn_yield: 'Yield', credit_draw: 'Borrowed', credit_repayment: 'Repaid',
  card_authorization: 'Card', card_settlement: 'Card', card_refund: 'Card refund', invoice_received: 'Invoice', invoice_paid: 'Invoice', escrow_fund: 'Escrow', escrow_release: 'Escrow',
  escrow_refund: 'Escrow', stream_settlement: 'Stream', payroll_payout: 'Payroll', ramp_deposit: 'Bank deposit', ramp_cashout: 'Cash out', claim_link_sent: 'Claim link', claim_link_claimed: 'Claim link',
}
const KIND_ICON: Partial<Record<FeedItemType, IconName>> = {
  fx: 'convert', earn_deposit: 'earn', earn_withdrawal: 'earn', earn_yield: 'earn', credit_draw: 'borrow', credit_repayment: 'borrow',
  card_authorization: 'card', card_settlement: 'card', card_refund: 'card', invoice_received: 'invoice', invoice_paid: 'invoice',
  escrow_fund: 'lock', escrow_release: 'lock', escrow_refund: 'lock', stream_settlement: 'activity', payroll_payout: 'people', ramp_deposit: 'bank', ramp_cashout: 'cashOut',
  claim_link_sent: 'link', claim_link_claimed: 'link',
}

/** Filter groups for the Activity screen. `types` is the server's comma list. */
export const FEED_GROUPS: Array<{ id: string; label: string; types: FeedItemType[] }> = [
  { id: 'payments', label: 'Payments', types: ['transfer', 'claim_link_sent', 'claim_link_claimed', 'invoice_received', 'invoice_paid'] },
  { id: 'card', label: 'Card', types: ['card_authorization', 'card_settlement', 'card_refund'] },
  { id: 'savings', label: 'Savings', types: ['earn_deposit', 'earn_withdrawal', 'earn_yield'] },
  { id: 'credit', label: 'Credit', types: ['credit_draw', 'credit_repayment'] },
  { id: 'convert', label: 'Converted', types: ['fx'] },
  { id: 'bank', label: 'Bank', types: ['ramp_deposit', 'ramp_cashout'] },
  { id: 'business', label: 'Business', types: ['escrow_fund', 'escrow_release', 'escrow_refund', 'stream_settlement', 'payroll_payout'] },
]

const rowDir = (d: FeedItem['direction']) => (d === 'internal' ? undefined : d)

export function FeedRow({ item, onOpen }: { item: FeedItem; onOpen: () => void }) {
  const st = item.status === 'confirmed' ? null : statusLabel(item.status)
  const meta = [KIND_LABEL[item.type] ?? 'Activity', st && item.status !== 'pending' ? st : null, rowTime(item.occurredAt)].filter(Boolean).join(' · ')
  return (
    <TransactionRow
      title={item.title} meta={meta} minor={item.amountMinor} full={!!item.subCent} decimals={item.decimals} asset={item.asset}
      direction={rowDir(item.direction)} status={item.status} icon={KIND_ICON[item.type]} avatar={item.counterparty.name} onClick={onOpen}
    />
  )
}

const when = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

/** Detail sheet: server title, amount at full precision on demand, fee, memo, tx hash with explorer link. */
export function FeedDetail({ item, accountName, onClose }: { item: FeedItem; accountName?: string; onClose: () => void }) {
  const [exact, setExact] = useState(false)
  const cp = item.counterparty
  const copy = async (s: string) => { try { await navigator.clipboard.writeText(s); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the text and copy it manually.') } }
  const card = item.type === 'card_authorization' || item.type === 'card_settlement' || item.type === 'card_refund'
  const hold = item.type === 'card_authorization' && item.status === 'pending'
  const gasShort = item.failureReason?.code === 'INSUFFICIENT_GAS'
  const state = hold ? 'Pending. The merchant has not taken it yet' : item.status === 'pending' ? 'On its way' : item.status === 'failed' ? "Didn't go through" : item.status === 'reversed' ? 'Reversed. The money was returned.' : 'Complete'
  const fee = item.status !== 'failed' && item.feeMinor && item.feeMinor !== '0' ? exactMoneyText(item.feeMinor, item.decimals, item.asset) : null
  const nav = useNavigate()
  return (
    <DetailPanel title={item.title} onClose={onClose}>
      <div className="pb-3 flex flex-col items-start gap-1">
        <AmountDisplay size="lg" minor={item.amountMinor} decimals={item.decimals} asset={item.asset} full={exact || !!item.subCent} direction={undefined} state={item.status === 'failed' || item.status === 'reversed' ? 'failed' : item.status === 'pending' ? 'pending' : 'done'} />
        <Button variant="text" onClick={() => setExact((x) => !x)} className="!-ml-2 !min-h-[36px]">{exact ? 'Show rounded amount' : 'Show exact amount'}</Button>
      </div>
      <ReviewRow label="Status" value={state} />
      {hold && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pb-2">The final amount can change when the merchant completes the payment.</p>}
      {item.status === 'pending' && !hold && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pb-2">This is still going through. You can close this; it keeps going and updates here.</p>}
      {item.status === 'failed' && (
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pb-2">
          {item.failureReason?.message ? (gasShort ? 'Not enough ETH in this wallet to pay the network fee.' : item.failureReason.message) : "This didn't go through. We don't have a reason for this one."}
          {' '}Nothing was sent. If anything looks wrong contact support with the reference below.
        </p>
      )}
      {item.fx && (
        <>
          <ReviewRow label="You gave" value={<span className="bk-num">{exactMoneyText(item.amountMinor, item.decimals, item.asset)}</span>} />
          <ReviewRow label="You got" value={<span className="bk-num">{exactMoneyText(item.fx.toAmountMinor, item.fx.toDecimals, item.fx.toAsset)}{item.fx.final ? '' : ' (quoted)'}</span>} />
          <ReviewRow label="Rate" value={<span className="bk-num">1 {item.asset} = {item.fx.rate} {item.fx.toAsset}</span>} />
        </>
      )}
      <ReviewRow label="Date" value={when(item.occurredAt)} />
      {cp.kind !== 'unknown' && cp.kind !== 'self' && <ReviewRow label={item.direction === 'in' ? 'From' : 'To'} value={<span>{cp.name}{cp.handle && cp.name !== `@${cp.handle}` ? <span className="block text-[13px] font-normal text-[var(--bk-ink-2)]">@{cp.handle}</span> : null}</span>} />}
      {cp.address && <ReviewRow label="Address" value={<span className="bk-mono text-[13px] break-all">{cp.address}</span>} />}
      {accountName && <ReviewRow label="Account" value={accountName} />}
      {!card && <ReviewRow label="Network" value={chainName(item.chain)} />}
      {fee && <ReviewRow label="Fee" value={<span className="bk-num">{fee}</span>} />}
      {item.memo && <ReviewRow label="Note" value={item.memo} />}
      {item.txHash && (
        <ReviewRow label="Transaction" value={
          <span className="flex flex-col items-end">
            <button type="button" onClick={() => void copy(item.txHash as string)} className="bk-focus bk-mono text-[13px] min-h-[24px]">{shortAddress(item.txHash)}</button>
            {item.explorerUrl && /^https:\/\//.test(item.explorerUrl) && <a href={item.explorerUrl} target="_blank" rel="noopener noreferrer" className="bk-focus text-[13px] min-h-[24px] text-[var(--bk-accent)] font-semibold">View on explorer</a>}
          </span>
        } />
      )}
      {item.status === 'failed' && item.direction === 'out' && cp.kind === 'user' && <div className="pt-3"><Button block variant="secondary" onClick={() => nav('/bank/send')}>Try again</Button></div>}
      <p className="text-[11px] leading-4 text-[var(--bk-ink-3)] pt-3 break-all">Reference {item.id}</p>
    </DetailPanel>
  )
}


const rowDate = (iso: string) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))

/** Desktop activity table. The description cell is the keyboard target; the whole row is clickable for the mouse. */
function FeedTable({ items, accountNames, selected, onOpen }: { items: FeedItem[]; accountNames?: Map<string, string>; selected?: string; onOpen: (t: FeedItem) => void }) {
  const th = 'py-2.5 px-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]'
  return (
    <table className="mt-2 w-full border-collapse text-left">
      <caption className="sr-only">Activity, newest first</caption>
      <thead>
        <tr><th scope="col" className={`${th} w-[132px]`}>Date</th><th scope="col" className={th}>Description</th>{accountNames && <th scope="col" className={`${th} @max-[640px]:hidden`}>Account</th>}<th scope="col" className={`${th} w-[110px] @max-[640px]:hidden`}>Status</th><th scope="col" className={`${th} text-right`}>Amount</th></tr>
      </thead>
      <tbody>
        {items.map((t) => (
          <tr key={t.id} onClick={() => onOpen(t)} className={`cursor-pointer border-t border-[var(--bk-line)] transition-colors hover:bg-[var(--bk-raised)] ${selected === t.id ? 'bg-[var(--bk-accent-wash)]' : ''}`}>
            <td className="py-3 px-3 align-top text-[13px] leading-5 text-[var(--bk-ink-2)] whitespace-nowrap">{rowDate(t.occurredAt)}</td>
            <td className="py-3 px-3 align-top min-w-0 [overflow-wrap:anywhere]">
              <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(t) }} className="bk-focus -mx-1 px-1 rounded-[6px] text-left text-[15px] leading-5 font-medium">{t.title}</button>
              <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{KIND_LABEL[t.type] ?? 'Activity'}{t.memo ? ` · ${t.memo}` : ''}</span>
            </td>
            {accountNames && <td className="py-3 px-3 align-top text-[13px] leading-5 text-[var(--bk-ink-2)] @max-[640px]:hidden">{t.accountId ? accountNames.get(t.accountId) ?? '' : ''}</td>}
            <td className="py-3 px-3 align-top @max-[640px]:hidden"><StatusPill status={t.status} /></td>
            <td className="py-3 px-3 align-top"><div className="flex justify-end"><AmountDisplay minor={t.amountMinor} decimals={t.decimals} asset={t.asset} full={!!t.subCent} direction={rowDir(t.direction)} state={moneyState(t.status)} /></div></td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Calls `onVisible` when the sentinel scrolls into view (the bank shell's own scroller clips it correctly). */
function useSentinel(onVisible: () => void, armed: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const cb = useRef(onVisible)
  cb.current = onVisible
  useEffect(() => {
    const el = ref.current
    if (!el || !armed || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) cb.current() }, { rootMargin: '240px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [armed])
  return ref
}

/**
 * Server feed with date groups, infinite scroll on the opaque cursor, partial/error/empty states and the detail sheet.
 * `preview` shows only the first page with no scrolling (home).
 */
export function FeedList({ filter, accountNames, preview = 0, emptyBody }: { filter?: FeedFilter; accountNames?: Map<string, string>; preview?: number; emptyBody?: string }) {
  const q = useFeed(filter ?? {}, preview || 30)
  const [open, setOpen] = useState<FeedItem | null>(null)
  const pages = q.data?.pages ?? []
  const all = pages.flatMap((p) => p.items)
  const seen = new Set<string>()
  const items = all.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true))).slice(0, preview || undefined)
  const partial = pages.some((p) => p.partial)
  const armed = !preview && !!q.hasNextPage && !q.isFetchingNextPage && !q.isFetchNextPageError
  const sentinel = useSentinel(() => void q.fetchNextPage(), armed)
  const asOf = pages[0]?.asOf
  const table = useDesktop() && !preview
  const openItem = (t: FeedItem) => { track({ e: 'bank_activity_item_opened', p: { type: t.type, status: t.status } }); setOpen(t) }
  return (
    <>
      {q.isLoading && <SkeletonList rows={preview || 6} />}
      {q.isError && items.length === 0 && <ErrorState what="Couldn't load your activity." error={q.error} onRetry={() => void q.refetch()} />}
      {q.isSuccess && items.length === 0 && !partial && <EmptyState icon="activity" title="Nothing here yet" body={emptyBody ?? 'Money you send, receive or spend will show up here, newest first.'} />}
      {!preview && <UpdatedLine asOf={asOf} dataUpdatedAt={q.dataUpdatedAt} fetching={q.isFetching && !q.isFetchingNextPage} onlyOld />}
      {q.isError && items.length > 0 && !q.isFetchNextPageError && <PartialRow what="Couldn't refresh your activity. What's shown may be out of date." onRetry={() => void q.refetch()} busy={q.isFetching} />}
      {table && items.length > 0 && <FeedTable items={items} accountNames={accountNames} selected={open?.id} onOpen={openItem} />}
      {!table && groupByDate(items, (t) => t.occurredAt).map((g) => (
        <div key={g.label}>
          <DateHeader>{g.label}</DateHeader>
          {g.items.map((t) => <FeedRow key={t.id} item={t} onOpen={() => openItem(t)} />)}
        </div>
      ))}
      {partial && <PartialRow what="Some activity couldn't be loaded" onRetry={() => void q.refetch()} busy={q.isFetching} />}
      {!preview && q.hasNextPage && (
        <div ref={sentinel} className="px-4 pt-4 pb-2">
          {q.isFetchNextPageError
            ? <PartialRow what="Couldn't load older activity" onRetry={() => void q.fetchNextPage()} busy={q.isFetchingNextPage} />
            : <Button block variant="secondary" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} className="min-[900px]:!w-auto min-[900px]:mx-auto min-[900px]:flex">Show older</Button>}
        </div>
      )}
      {open && <FeedDetail item={open} accountName={open.accountId ? accountNames?.get(open.accountId) : undefined} onClose={() => setOpen(null)} />}
    </>
  )
}

/** Statement entry row (ledger leg). Kept for the exact per-account ledger; titles come from the feed. */
export function LedgerRow({ e, decimals, title0, onOpen }: { e: LedgerEntry; decimals: number | null; title0?: string; onOpen?: () => void }) {
  const credit = e.direction === 'credit'
  const title = e.phase === 'fee' ? 'Fee' : title0 ?? (credit ? 'Money in' : 'Money out')
  return <TransactionRow title={title} meta={rowTime(e.createdAt)} minor={e.amountMinor} decimals={decimals} asset={e.asset} direction={credit ? 'in' : 'out'} avatar={credit ? 'In' : 'Out'} icon={credit ? 'receive' : 'send'} onClick={onOpen} />
}

export function balanceText(minor: string, decimals: number | null, asset: string): string {
  const p = amountParts(minor, decimals, asset)
  return p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : '--'
}
