import { useCopyTrades } from '../../hooks/useCopyTrading'
import type { CopyTrade } from '../../types/api'
import { useAuth } from '../../contexts/AuthContext'
import { WalletConnect } from '../auth/WalletConnect'
import { formatPnl, formatUsd, pnlClass, timeAgo, truncateAddress } from './format'

const STATUS_LABELS: Record<NonNullable<CopyTrade['status']>, string> = {
  pending: 'Waiting',
  auto_pending: 'Queued',
  notified: 'Signal only',
  executing: 'Copying',
  copied: 'Sent',
  completed: 'Copied',
  paper: 'Paper',
  outcome_unknown: 'Unconfirmed',
  skipped: 'Skipped',
  failed: 'Not copied',
}

function statusClass(status: CopyTrade['status']): string {
  if (status === 'completed') return 'bg-bull-dim text-bull'
  if (status === 'failed') return 'bg-bear-dim text-bear'
  return 'bg-terminal-bg-tertiary text-terminal-text-secondary'
}

function detailFor(trade: CopyTrade): string | null {
  if (trade.status === 'failed') return trade.reason || 'The copy did not go through'
  if (trade.status === 'outcome_unknown') return 'Check your wallet history before trading this yourself'
  if (trade.status === 'paper') return 'Simulated, no real trade'
  return null
}

export function CopyFeed() {
  const { isAuthenticated } = useAuth()
  const { data: trades, isLoading, isError, refetch } = useCopyTrades(50)

  if (!isAuthenticated) {
    return (
      <div className="mx-auto flex max-w-sm flex-col gap-3 px-4 py-8 text-center">
        <div>
          <div className="text-sm font-semibold text-terminal-text">Sign in to see copy activity</div>
          <p className="mt-1 text-xs text-terminal-text-muted">Your copy history is private to your account.</p>
        </div>
        <WalletConnect showGoogle />
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-terminal-text-muted text-sm">
        Loading copy trades...
      </div>
    )
  }

  if (isError && !trades) {
    return (
      <div className="flex items-center justify-center py-12 text-sm">
        <button type="button" onClick={() => void refetch()} className="min-h-11 px-3 text-sakura-400 hover:text-sakura-300">
          Couldn’t load your copies. Try again
        </button>
      </div>
    )
  }

  if (!trades?.length) {
    return (
      <div className="flex items-center justify-center py-12 text-terminal-text-muted text-sm">
        No copy trades yet
      </div>
    )
  }

  return (
    <>
      <ul className="divide-y divide-terminal-border/50">
        {trades.map(trade => {
          const detail = detailFor(trade)
          return (
            <li key={trade.id} className="flex items-start gap-3 px-3 py-2.5">
              <span
                className={`mt-0.5 w-[76px] shrink-0 rounded px-1.5 py-0.5 text-center text-[10px] font-semibold ${statusClass(trade.status)}`}
              >
                {trade.status ? (STATUS_LABELS[trade.status] ?? trade.status) : '—'}
              </span>
              <div className="min-w-0 flex-1">
                <div className="break-words text-xs font-semibold text-terminal-text">
                  <span className="capitalize">{trade.action}</span> {trade.tokenPair}
                </div>
                <div className="mt-0.5 break-words text-[11px] text-terminal-text-muted">
                  {formatUsd(trade.amount)} from {trade.traderName || truncateAddress(trade.traderAddress)}
                </div>
                {detail && <div className="mt-0.5 text-[11px] leading-snug text-terminal-text-secondary">{detail}</div>}
              </div>
              <div className="shrink-0 text-right">
                <div className={`tnum font-mono text-xs ${pnlClass(trade.pnl)}`} aria-label={`Result ${trade.pnl == null ? 'not known' : formatPnl(trade.pnl)}`}>
                  {formatPnl(trade.pnl)}
                </div>
                <div className="mt-0.5 text-[10px] text-terminal-text-muted">{timeAgo(trade.timestamp)}</div>
              </div>
            </li>
          )
        })}
      </ul>
      <p className="px-3 py-3 text-[11px] leading-relaxed text-terminal-text-muted">
        Results are estimates from the prices quoted for each copy. They show only on a sale of tokens you bought by
        copying.
      </p>
    </>
  )
}
