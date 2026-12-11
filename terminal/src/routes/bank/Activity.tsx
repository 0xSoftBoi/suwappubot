import { useState } from 'react'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { BankShell } from '../../components/bank/BankShell'
import { FEED_GROUPS, FeedList } from '../../components/bank/activity'
import { Avatar, AmountDisplay, Icon, ListRow, Sheet } from '../../components/bank/ui'

/** Full activity from the server feed: type chips, account filter, infinite scroll. */
export function Activity() {
  const accounts = useBankAccounts()
  const [acct, setAcct] = useState<string | undefined>()
  const [group, setGroup] = useState<string | undefined>()
  const [picking, setPicking] = useState(false)
  const current = accounts.data?.find((a) => a.id === acct)
  const types = FEED_GROUPS.find((g) => g.id === group)?.types
  const names = new Map((accounts.data ?? []).map((a) => [a.id, a.label || a.kind] as const))
  return (
    <BankShell title="Activity">
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full">
        <div className="pt-2 flex items-center gap-2 overflow-x-auto pl-4 pr-10 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,#000_calc(100%-40px),transparent)] min-[900px]:flex-wrap min-[900px]:overflow-visible min-[900px]:[mask-image:none] min-[900px]:px-3" role="group" aria-label="Filter activity">
          {(accounts.data?.length ?? 0) > 1 && (
            <button type="button" onClick={() => setPicking(true)} className="bk-press bk-focus shrink-0 inline-flex items-center gap-2 h-11 pl-3.5 pr-3 rounded-[12px] border border-[var(--bk-line-strong)] bg-[var(--bk-sunk)] text-[13px]">
              <span className="font-medium">{current ? current.label || current.kind : 'All accounts'}</span><Icon name="down" size={14} className="text-[var(--bk-ink-3)]" />
            </button>
          )}
          {[{ id: undefined, label: 'All' }, ...FEED_GROUPS].map((g) => {
            const on = g.id === group
            return <button key={g.label} type="button" aria-pressed={on} onClick={() => setGroup(g.id)} className={`bk-press bk-focus shrink-0 h-11 px-3.5 rounded-[12px] text-[13px] font-medium border ${on ? 'bg-[var(--bk-accent-wash)] border-[var(--bk-accent)] text-[var(--bk-ink)]' : 'border-[var(--bk-line-strong)] text-[var(--bk-ink-2)]'}`}>{g.label}</button>
          })}
        </div>
        <FeedList filter={{ accountId: acct, types }} accountNames={names} emptyBody={acct || group ? 'Nothing matches these filters.' : undefined} />
      </div>
      {picking && (
        <Sheet title="Show activity for" onClose={() => setPicking(false)}>
          <div className="-mx-5">
            <ListRow onClick={() => { setAcct(undefined); setPicking(false) }} leading={<Avatar text="All" />} title="All accounts" trailing={!acct ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
            {(accounts.data ?? []).map((a) => (
              <ListRow key={a.id} onClick={() => { setAcct(a.id); setPicking(false) }} leading={<Avatar text={a.label || a.kind} />} title={a.label || a.kind} meta={<AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} />} trailing={acct === a.id ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
            ))}
          </div>
        </Sheet>
      )}
    </BankShell>
  )
}
