import { useState } from 'react'
import type { BankTransfer } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets, useBankTransfers } from '../../hooks/bank/useBankCore'
import { BankShell } from '../../components/bank/BankShell'
import { TransferDetail, TransferRow, decimalsFor } from '../../components/bank/activity'
import { Avatar, Button, DateHeader, EmptyState, ErrorState, Icon, ListRow, SkeletonList, Sheet, AmountDisplay, groupByDate } from '../../components/bank/ui'

const PAGE = 25

/** Full activity, grouped by date, optionally filtered to one account. */
export function Activity() {
  const accounts = useBankAccounts()
  const assets = useBankAssets()
  const [acct, setAcct] = useState<string | undefined>()
  const [limit, setLimit] = useState(PAGE)
  const [picking, setPicking] = useState(false)
  const [open, setOpen] = useState<BankTransfer | null>(null)
  const q = useBankTransfers(acct, limit)
  const mine = new Set((accounts.data ?? []).map((a) => a.id))
  const current = accounts.data?.find((a) => a.id === acct)
  const list = q.data ?? []
  return (
    <BankShell title="Activity">
      <div className="pb-24 max-w-xl mx-auto w-full">
        {(accounts.data?.length ?? 0) > 1 && (
          <div className="px-4 pt-2">
            <button type="button" onClick={() => setPicking(true)} className="bk-press bk-focus inline-flex items-center gap-2 h-11 pl-3.5 pr-3 rounded-full border border-[var(--bk-line-strong)] bg-[var(--bk-sunk)] text-[13px]">
              <span className="text-[var(--bk-ink-2)]">Showing</span><span className="font-medium">{current ? current.label || current.kind : 'All accounts'}</span><Icon name="down" size={14} className="text-[var(--bk-ink-3)]" />
            </button>
          </div>
        )}
        {q.isLoading && <SkeletonList rows={6} />}
        {q.isError && <ErrorState what="Couldn't load your activity." error={q.error} onRetry={() => void q.refetch()} />}
        {q.data && list.length === 0 && <EmptyState icon="activity" title="No activity yet" body="Money you send, receive or spend will show up here, newest first." />}
        {groupByDate(list, (t) => t.createdAt).map((g) => (
          <div key={g.label}>
            <DateHeader>{g.label}</DateHeader>
            {g.items.map((t) => <TransferRow key={t.id} t={t} mine={mine} decimals={decimalsFor(t.asset, t.chain, accounts.data, assets.data)} onOpen={() => setOpen(t)} />)}
          </div>
        ))}
        {list.length >= limit && limit < 200 && <div className="px-4 pt-4"><Button block variant="secondary" loading={q.isFetching} onClick={() => setLimit((l) => l + PAGE)}>Show more</Button></div>}
      </div>
      {open && <TransferDetail t={open} mine={mine} decimals={decimalsFor(open.asset, open.chain, accounts.data, assets.data)} accounts={accounts.data} onClose={() => setOpen(null)} />}
      {picking && (
        <Sheet title="Show activity for" onClose={() => setPicking(false)}>
          <div className="-mx-5">
            <ListRow onClick={() => { setAcct(undefined); setLimit(PAGE); setPicking(false) }} leading={<Avatar text="All" />} title="All accounts" trailing={!acct ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
            {(accounts.data ?? []).map((a) => (
              <ListRow key={a.id} onClick={() => { setAcct(a.id); setLimit(PAGE); setPicking(false) }} leading={<Avatar text={a.label || a.kind} />} title={a.label || a.kind} meta={<AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} />} trailing={acct === a.id ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
            ))}
          </div>
        </Sheet>
      )}
    </BankShell>
  )
}
