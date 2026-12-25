import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../contexts/AuthContext'
import {
  isSwapPending,
  useSwapHistory,
  useSwapHistoryFilters,
  useSwapSummary,
} from '../../hooks/useSwapHistory'
import {
  activeFilterCount,
  DEFAULT_FILTERS,
  isDateRangeInvalid,
  toQuery,
} from '../../lib/swapHistoryFilters'
import { formatToken, formatUsd, pnlTone, UNKNOWN } from '../../lib/swapHistoryFormat'
import type { SwapHistoryItem, SwapHistorySummary } from '../../types/api'
import { TerminalButton, TerminalEmptyState, TerminalSkeletonRows } from '../foundation'
import { SwapHistoryFilterBar } from './SwapHistoryFilterBar'
import { SwapHistoryRow } from './SwapHistoryRow'

const CHUNK_SIZE = 25
/** Below this many rows the browser copes fine without windowing. */
const WINDOW_FROM = 100

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`
}

function errorDetail(error: unknown): string {
  return (error as { detail?: string } | null)?.detail ?? 'Something went wrong on our side.'
}

function Stat({ label, detail, children }: { label: string; detail?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted">
        {label}
      </dt>
      <dd className="tnum break-words text-[13px] font-semibold text-terminal-text">
        {children}
        {detail && (
          <span className="block text-[11px] font-normal text-terminal-text-secondary">
            {detail}
          </span>
        )}
      </dd>
    </div>
  )
}

function Summary({ summary }: { summary: SwapHistorySummary }) {
  const { topPair, topChain, realizedPnlUsd: pnl } = summary
  const pnlDetail =
    pnl === null
      ? summary.pnlUnknownCount > 0
        ? 'Cost not known for these sales'
        : 'No sales yet'
      : summary.pnlUnknownCount > 0
        ? `From ${plural(summary.pnlCount, 'sale')}. Unknown for ${summary.pnlUnknownCount.toLocaleString()}.`
        : `From ${plural(summary.pnlCount, 'sale')}`
  return (
    <div className="border-b border-terminal-border px-3 py-2.5">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3 lg:grid-cols-5">
        <Stat
          label="Swaps"
          detail={
            summary.completedCount !== summary.swapCount
              ? `${summary.completedCount.toLocaleString()} completed`
              : undefined
          }
        >
          {summary.swapCount.toLocaleString()}
        </Stat>
        <Stat
          label="Volume"
          detail={
            summary.volumeUnknownCount > 0
              ? `Leaves out ${plural(summary.volumeUnknownCount, 'swap')} with no known price`
              : undefined
          }
        >
          {formatUsd(summary.volumeUsd)}
        </Stat>
        <Stat label="Realized PnL" detail={pnlDetail}>
          <span className={pnlTone(pnl)}>
            {pnl !== null && pnl !== 0 && (
              <span aria-hidden="true">{pnl > 0 ? '▲ ' : '▼ '}</span>
            )}
            {formatUsd(pnl, true)}
          </span>
        </Stat>
        <Stat label="Top pair" detail={topPair ? plural(topPair.count, 'swap') : undefined}>
          {topPair
            ? `${formatToken(topPair.fromToken)} → ${formatToken(topPair.toToken)}`
            : UNKNOWN}
        </Stat>
        <Stat label="Top chain" detail={topChain ? plural(topChain.count, 'swap') : undefined}>
          {topChain ? topChain.name : UNKNOWN}
        </Stat>
      </dl>
      {summary.truncated && (
        <p className="mt-2 text-[11px] text-terminal-text-secondary">
          Totals cover your most recent {plural(5000, 'swap')} that match.
        </p>
      )}
      {summary.unverifiedCount > 0 && (
        <p className="mt-2 text-[11px] text-terminal-text-secondary">
          We couldn’t confirm {plural(summary.unverifiedCount, 'swap')}, so{' '}
          {summary.unverifiedCount === 1 ? 'it isn’t' : 'they aren’t'} counted in volume or PnL.
        </p>
      )}
    </div>
  )
}

/**
 * Mounts its rows only while they are near the viewport and otherwise holds their
 * measured height, so a long history keeps a small DOM. Rows can be any height,
 * expanded or not.
 */
function RowChunk({
  scroller,
  windowed,
  children,
}: {
  scroller: HTMLElement | null
  windowed: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [hiddenHeight, setHiddenHeight] = useState<number | null>(null)

  useEffect(() => {
    const element = ref.current
    if (!element || !scroller || !windowed || typeof IntersectionObserver === 'undefined') {
      setHiddenHeight(null)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setHiddenHeight(null)
        // Unmounting the focused row would throw keyboard users back to the top.
        else if (!element.contains(document.activeElement)) {
          setHiddenHeight(entry.boundingClientRect.height)
        }
      },
      { root: scroller, rootMargin: '800px 0px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [scroller, windowed])

  return (
    <div
      ref={ref}
      role="presentation"
      style={hiddenHeight === null ? undefined : { height: hiddenHeight }}
    >
      {hiddenHeight === null ? children : null}
    </div>
  )
}

export function TradeHistory() {
  const { isAuthenticated } = useAuth()
  const { filters, setFilters } = useSwapHistoryFilters()
  const datesInvalid = isDateRangeInvalid(filters)
  const query = toQuery(filters)
  const history = useSwapHistory(query, filters.sort, !datesInvalid)
  const summary = useSwapSummary(query, !datesInvalid)
  const { swaps, total, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } =
    history

  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const sentinel = useRef<HTMLDivElement>(null)

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const toggle = useCallback((id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  // The list polls while a swap is pending. When one settles, the totals moved too.
  const queryClient = useQueryClient()
  const pendingIds = swaps
    .filter((swap) => isSwapPending(swap.status))
    .map((swap) => swap.id)
    .join()
  const previousPendingIds = useRef(pendingIds)
  useEffect(() => {
    if (previousPendingIds.current === pendingIds) return
    previousPendingIds.current = pendingIds
    void queryClient.invalidateQueries({ queryKey: ['swap-history', 'summary'] })
  }, [pendingIds, queryClient])

  // Re-armed after every page: an observer only reports changes, so a sentinel
  // that is still on screen would otherwise never ask for the next page.
  useEffect(() => {
    const element = sentinel.current
    if (!element || !scroller || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void fetchNextPage()
      },
      { root: scroller, rootMargin: '400px 0px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [scroller, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, swaps.length])

  const chunks = useMemo(() => {
    const result: SwapHistoryItem[][] = []
    for (let i = 0; i < swaps.length; i += CHUNK_SIZE) result.push(swaps.slice(i, i + CHUNK_SIZE))
    return result
  }, [swaps])

  if (!isAuthenticated) {
    return (
      <TerminalEmptyState
        className="h-full"
        kicker="History"
        title="Sign in to see your swaps"
        description="Every swap you make through Suwappu is listed here with its status, value and realized PnL."
      />
    )
  }

  const filtering = activeFilterCount(filters) > 0
  const clearFilters = () => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort })

  if (history.isSuccess && !history.isPlaceholderData && total === 0 && !filtering) {
    return (
      <TerminalEmptyState
        className="h-full"
        kicker="History"
        title="No swaps yet"
        description="Once you swap, each trade is listed here with its status, value and realized PnL."
      />
    )
  }

  let list: ReactNode
  if (datesInvalid) {
    list = null
  } else if (history.isPending) {
    list = (
      <div className="p-3">
        <TerminalSkeletonRows rows={5} columns={3} label="Loading your swaps" />
      </div>
    )
  } else if (!history.data) {
    list = (
      <div role="alert">
        <TerminalEmptyState
          title="Couldn’t load your swaps"
          description={errorDetail(history.error)}
          action={
            <TerminalButton
              type="button"
              variant="secondary"
              onClick={() => void history.refetch()}
              disabled={history.isFetching}
            >
              Try again
            </TerminalButton>
          }
        />
      </div>
    )
  } else if (total === 0) {
    list = (
      <TerminalEmptyState
        title="No swaps match these filters"
        description="Try a wider date range, or clear the filters to see everything."
        action={
          <TerminalButton type="button" variant="secondary" onClick={clearFilters}>
            Clear filters
          </TerminalButton>
        }
      />
    )
  } else {
    list = (
      <>
        <div
          role="list"
          aria-label="Your swaps"
          aria-busy={history.isPlaceholderData}
          className={history.isPlaceholderData ? 'opacity-60' : undefined}
        >
          {chunks.map((chunk, chunkIndex) => (
            <RowChunk
              key={chunkIndex}
              scroller={scroller}
              windowed={swaps.length > WINDOW_FROM}
            >
              {chunk.map((swap, index) => (
                <SwapHistoryRow
                  key={swap.id}
                  swap={swap}
                  position={chunkIndex * CHUNK_SIZE + index + 1}
                  total={total}
                  expanded={expanded.has(swap.id)}
                  onToggle={toggle}
                />
              ))}
            </RowChunk>
          ))}
        </div>
        {hasNextPage && (
          <div ref={sentinel} className="flex flex-col items-center gap-1.5 p-3">
            {isFetchNextPageError && (
              <p role="alert" className="text-[12px] text-bear">
                Couldn’t load more swaps.
              </p>
            )}
            <TerminalButton
              type="button"
              variant="secondary"
              className="min-h-11"
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? 'Loading…' : isFetchNextPageError ? 'Try again' : 'Load more'}
            </TerminalButton>
          </div>
        )}
      </>
    )
  }

  return (
    <div ref={setScroller} className="h-full overflow-y-auto">
      {summary.data && !datesInvalid ? (
        <div className={summary.isPlaceholderData ? 'opacity-60' : undefined}>
          <Summary summary={summary.data} />
        </div>
      ) : (
        summary.isError &&
        history.data && (
          <div className="flex items-center gap-3 border-b border-terminal-border px-3 py-2.5 text-[12px] text-terminal-text-secondary">
            Couldn’t load your totals.
            <TerminalButton
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void summary.refetch()}
            >
              Try again
            </TerminalButton>
          </div>
        )
      )}
      <SwapHistoryFilterBar
        filters={filters}
        chains={summary.data?.chains ?? []}
        onChange={setFilters}
        onClear={clearFilters}
      />
      <p role="status" className="sr-only">
        {history.isSuccess && !history.isPlaceholderData && !datesInvalid
          ? `${plural(total, 'swap')} ${filtering ? 'match' : 'in your history'}`
          : ''}
      </p>
      {list}
    </div>
  )
}
