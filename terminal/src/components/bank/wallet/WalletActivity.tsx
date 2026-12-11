import { useInfiniteQuery } from '@tanstack/react-query'
import { bankWalletTx, formatMinor, type WalletTx } from '../../../lib/bankApi'
import { Button, EmptyState, ErrorState, Skeleton, StatusPill } from '../ui'
import { Notice, WalletPage } from './WalletKit'
import { shortAddr } from './walletUtil'

function TxRow({ t }: { t: WalletTx }) {
  return (
    <li className="py-3 border-b border-[var(--bk-line)] last:border-b-0" data-testid="wallet-tx" data-status={t.status}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><p className="text-[15px] leading-5 font-medium">Sent to <span className="bk-mono">{shortAddr(t.to)}</span></p><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">{t.chain} · {new Date(t.createdAt).toLocaleString()}</p></div>
        <div className="text-right shrink-0"><p className="bk-num text-[15px] leading-5 font-semibold">−{formatMinor(t.amountMinor, t.decimals, { maxFrac: t.decimals })} {t.asset}</p><StatusPill status={t.status} label={t.status === "confirmed" ? "Confirmed" : t.status === "failed" ? "Failed" : "Pending"} /></div>
      </div>
      <p className="mt-1 text-[12px] leading-4"><a className="bk-focus text-[var(--bk-accent)] underline" href={t.explorerUrl} target="_blank" rel="noreferrer noopener">View on the explorer{t.blockNumber ? ` · block ${t.blockNumber}` : ''}</a></p>
    </li>
  )
}

export function WalletActivity() {
  const q = useInfiniteQuery({
    queryKey: ['wallet', 'activity'], initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => bankWalletTx.activity(pageParam), getNextPageParam: (l) => l.nextCursor,
    refetchInterval: (s) => (s.state.data?.pages.some((p) => p.items.some((t) => t.status === 'pending')) ? 5000 : false),
  })
  const items = q.data?.pages.flatMap((p) => p.items) ?? []
  return (
    <WalletPage title="Wallet activity">
      <Notice tone="info">Sent from Suwappu Bank with this wallet. This is not your wallet's full history, and money you receive isn't listed.</Notice>
      {q.isLoading && <div className="mt-4 space-y-3"><Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" /></div>}
      {q.isError && <ErrorState what="Couldn't load wallet activity." error={q.error} onRetry={() => void q.refetch()} />}
      {q.data && items.length === 0 && <EmptyState icon="activity" title="Nothing sent yet" body="Transactions you send from your wallet here will show up with their status." />}
      <ul className="mt-2">{items.map((t) => <TxRow key={t.id} t={t} />)}</ul>
      {q.hasNextPage && <div className="mt-3"><Button variant="secondary" block loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Load more</Button></div>}
    </WalletPage>
  )
}
