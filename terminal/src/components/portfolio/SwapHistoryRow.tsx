import { memo, type ReactNode } from 'react'
import toast from 'react-hot-toast'
import { isSwapPending } from '../../hooks/useSwapHistory'
import {
  formatAmount,
  formatDateTime,
  formatDuration,
  formatToken,
  formatUsd,
  pnlTone,
  pnlUnknownText,
  shorten,
  UNKNOWN,
} from '../../lib/swapHistoryFormat'
import { venueLabel } from '../../lib/venueLabels'
import type { SwapHistoryItem } from '../../types/api'

const STATUS: Record<string, { label: string; className: string }> = {
  completed: { label: 'Completed', className: 'text-terminal-text-muted' },
  failed: { label: 'Failed', className: 'text-bear' },
  cancelled: { label: 'Cancelled', className: 'text-terminal-text-secondary' },
  unknown: { label: 'Unconfirmed', className: 'text-yellow-400' },
}

function StatusText({ status }: { status: string }) {
  const { label, className } = STATUS[status] ?? { label: 'Pending', className: 'text-yellow-400' }
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      {isSwapPending(status) && (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse"
        />
      )}
      {label}
    </span>
  )
}

function Detail({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`min-w-0 ${wide ? 'sm:col-span-2' : ''}`}>
      <dt className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted">
        {label}
      </dt>
      <dd className="mt-0.5 break-words text-[12px] text-terminal-text">{children}</dd>
    </div>
  )
}

function HashDetail({ label, hash, url }: { label: string; hash: string; url?: string | null }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(hash)
      toast.success('Copied')
    } catch {
      toast.error("Couldn't copy")
    }
  }
  return (
    <Detail label={label}>
      <span className="flex flex-wrap items-center gap-x-3 font-mono">
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="py-1 underline decoration-dotted underline-offset-2 hover:text-terminal-accent"
          >
            {shorten(hash)}
            <span aria-hidden="true"> ↗</span>
            <span className="sr-only"> (opens the block explorer in a new tab)</span>
          </a>
        ) : (
          <span className="py-1">{shorten(hash)}</span>
        )}
        <button
          type="button"
          onClick={copy}
          className="py-1 font-sans text-[11px] text-terminal-text-secondary hover:text-terminal-text"
        >
          Copy<span className="sr-only"> {label}</span>
        </button>
      </span>
    </Detail>
  )
}

function SwapDetails({ swap }: { swap: SwapHistoryItem }) {
  const completed = swap.status === 'completed'
  const receivedLabel = !completed
    ? 'Quoted to receive'
    : swap.toAmountIsQuote
      ? 'Received (as quoted)'
      : 'Received'
  return (
    <div className="space-y-3 bg-terminal-bg-secondary px-3 pb-3 pt-2">
      {swap.failureReason && (
        <p className="text-[12px] leading-[1.5] text-terminal-text">{swap.failureReason}</p>
      )}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <Detail label={completed ? 'Paid' : 'Amount to swap'}>
          <span className="tnum font-mono">
            {swap.fromAmount ?? UNKNOWN} {formatToken(swap.fromToken)}
          </span>
          <div className="text-terminal-text-secondary">{formatUsd(swap.fromAmountUsd)}</div>
        </Detail>
        <Detail label={receivedLabel}>
          <span className="tnum font-mono">
            {swap.toAmount ?? UNKNOWN} {formatToken(swap.toToken)}
          </span>
          <div className="text-terminal-text-secondary">{formatUsd(swap.toAmountUsd)}</div>
        </Detail>
        <Detail label="Realized PnL" wide>
          {swap.realizedPnlUsd === null ? (
            <>
              {UNKNOWN}
              <div className="text-terminal-text-secondary">
                {pnlUnknownText(swap.pnlUnknownReason)}
              </div>
            </>
          ) : (
            <>
              <span className={`tnum font-mono ${pnlTone(swap.realizedPnlUsd)}`}>
                {formatUsd(swap.realizedPnlUsd, true)}
                {swap.realizedPnlPercent !== null &&
                  ` (${swap.realizedPnlPercent > 0 ? '+' : ''}${swap.realizedPnlPercent.toFixed(1)}%)`}
              </span>
              <div className="text-terminal-text-secondary">
                Against your average cost, before network fees.
              </div>
            </>
          )}
        </Detail>
        <Detail label="Started">{formatDateTime(swap.createdAt)}</Detail>
        <Detail label="Finished">
          {formatDateTime(swap.completedAt)}
          {swap.durationSeconds !== null && (
            <span className="text-terminal-text-secondary">
              {' '}
              · took {formatDuration(swap.durationSeconds)}
            </span>
          )}
        </Detail>
        <Detail label="Route">{venueLabel(swap.provider)}</Detail>
        <Detail label="Chain">
          {swap.fromChain === swap.toChain
            ? swap.fromChainName
            : `${swap.fromChainName} → ${swap.toChainName}`}
        </Detail>
        {swap.txHash ? (
          <HashDetail label="Transaction" hash={swap.txHash} url={swap.txUrl} />
        ) : (
          <Detail label="Transaction">{UNKNOWN}</Detail>
        )}
        {swap.bridgeTxHash && (
          <HashDetail label="Bridge transaction" hash={swap.bridgeTxHash} />
        )}
        {swap.destinationTxHash && (
          <HashDetail
            label={`Arrival on ${swap.toChainName}`}
            hash={swap.destinationTxHash}
            url={swap.destinationTxUrl}
          />
        )}
      </dl>
    </div>
  )
}

export const SwapHistoryRow = memo(function SwapHistoryRow({
  swap,
  position,
  total,
  expanded,
  onToggle,
}: {
  swap: SwapHistoryItem
  position: number
  total: number
  expanded: boolean
  onToggle: (id: string) => void
}) {
  const detailsId = `swap-details-${swap.id}`
  return (
    <div
      role="listitem"
      aria-posinset={position}
      aria-setsize={total}
      className="border-b border-terminal-border"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => onToggle(swap.id)}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-terminal-bg-tertiary"
      >
        <span className="min-w-0 flex-1">
          <span className="tnum block break-words font-mono text-[13px] text-terminal-text">
            {formatAmount(swap.fromAmount)} {formatToken(swap.fromToken)} →{' '}
            {formatAmount(swap.toAmount)} {formatToken(swap.toToken)}
          </span>
          <span className="block text-[11px] text-terminal-text-muted">
            <StatusText status={swap.status} /> ·{' '}
            {swap.fromChain === swap.toChain
              ? swap.fromChainName
              : `${swap.fromChainName} → ${swap.toChainName}`}{' '}
            · {formatDateTime(swap.createdAt)}
          </span>
        </span>
        <span className="tnum shrink-0 text-right font-mono text-[12px]">
          <span className="block text-terminal-text">
            <span className="sr-only">Value </span>
            {formatUsd(swap.valueUsd)}
          </span>
          <span
            className={`block text-[11px] ${pnlTone(swap.realizedPnlUsd)}`}
            title={
              swap.realizedPnlUsd === null ? pnlUnknownText(swap.pnlUnknownReason) : undefined
            }
          >
            <span className="font-sans text-terminal-text-muted">PnL </span>
            {formatUsd(swap.realizedPnlUsd, true)}
          </span>
        </span>
        <span
          aria-hidden="true"
          className={`shrink-0 text-terminal-text-muted transition-transform ${expanded ? 'rotate-90' : ''}`}
        >
          ›
        </span>
      </button>
      {expanded && (
        <div id={detailsId}>
          <SwapDetails swap={swap} />
        </div>
      )}
    </div>
  )
})
