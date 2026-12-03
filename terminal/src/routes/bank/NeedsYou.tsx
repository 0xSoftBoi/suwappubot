import { useNavigate } from 'react-router-dom'
import { useInbox } from '../../hooks/bank/useBankData'
import { BankShell } from '../../components/bank/BankShell'
import { InboxRow, PartialRow, UpdatedLine } from '../../components/bank/overview'
import { Avatar, EmptyState, ErrorState, ListRow, SkeletonList } from '../../components/bank/ui'

/** Everything waiting on the user, from the server inbox (critical first). */
export function NeedsYou() {
  const nav = useNavigate()
  const q = useInbox()
  const b = q.data
  return (
    <BankShell title="Needs you">
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full pt-2">
        {q.isLoading && <SkeletonList rows={4} />}
        {q.isError && !b && <ErrorState what="Couldn't load this list." error={q.error} onRetry={() => void q.refetch()} />}
        {b?.pendingApprovals?.map((a) => <ListRow key={a.id} leading={<Avatar icon="alert" />} title={a.kind === 'login' ? 'Approve a browser sign-in' : a.summary.title} meta={`From ${a.summary.requestedFrom.ua || 'a browser'}`} chevron onClick={() => nav(a.kind === 'login' ? `/bank/approve/login/${a.id}` : `/bank/approve/${a.id}`)} />)}
        {b && b.items.length === 0 && !b.pendingApprovals?.length && !b.partial && <EmptyState icon="check" title="You're all caught up" body="Nothing needs your attention right now." />}
        {b?.items.map((i) => <InboxRow key={i.id} i={i} onOpen={nav} />)}
        {b?.partial && <PartialRow what="Some items couldn't be loaded" onRetry={() => void q.refetch()} busy={q.isFetching} />}
        {b?.truncated && <p className="px-4 pt-3 text-[13px] text-[var(--bk-ink-2)]">Showing the 100 most urgent items.</p>}
        <UpdatedLine asOf={undefined} dataUpdatedAt={q.dataUpdatedAt} fetching={q.isFetching} onlyOld />
      </div>
    </BankShell>
  )
}
