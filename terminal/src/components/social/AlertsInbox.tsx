import { useEffect, useRef, useState } from 'react'
import { useAlertsInbox } from '../../hooks/useSocialAlerts'
import { alertsError, type SocialAlert } from '../../lib/socialAlerts'
import { trackSocial } from '../../lib/socialAnalytics'
import type { SocialCard } from '../../lib/socialApi'
import { TerminalSkeletonText } from '../foundation'
import { AlertsLoadError } from './AlertsLoadError'
import { chainLabel, describeCard, formatUsd, timeAgo } from './format'
import { SocialSheet } from './SocialSheet'

export function AlertsInbox({
  compact,
  now,
  onOpenTrade,
  onOpenSettings,
  onClose,
}: {
  compact: boolean
  now: number
  onOpenTrade: (eventId: string) => void
  onOpenSettings: () => void
  onClose: () => void
}) {
  const inbox = useAlertsInbox()
  const { query, alerts, unread, readAll } = inbox
  const [notice, setNotice] = useState<string | null>(null)
  const list = useRef<HTMLUListElement>(null)

  // The button that loaded more may be gone, so go on from the first new alert.
  const continueAt = useRef<number | null>(null)
  const count = alerts?.length ?? 0
  useEffect(() => {
    if (continueAt.current === null || count <= continueAt.current) return
    const item = list.current?.children[continueAt.current] as HTMLElement | undefined
    continueAt.current = null
    item?.focus()
  }, [count])

  const open = (alert: SocialAlert) => {
    if (!alert.eventId) return
    trackSocial({ name: 'notification_open', feed: 'notification', eventId: alert.eventId })
    void inbox.readOne(alert)
    onOpenTrade(alert.eventId)
  }

  // The count covers the newest 99 only, so a list with older ones can know better.
  const canMark =
    !readAll.isPending && (unread > 0 || !!alerts?.some((alert) => alert.available && !alert.readAt))
  const markAll = () => {
    const newest = alerts?.[0]
    if (!newest || !canMark) return
    setNotice(null)
    readAll.mutate(newest.cursor, { onSuccess: () => setNotice('Marked as read.') })
  }

  return (
    <SocialSheet title="Alerts" compact={compact} onClose={onClose}>
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-terminal-border px-4">
        <p role="status" className="text-xs text-terminal-text-secondary">
          {notice}
        </p>
        {count > 0 && (
          <button
            type="button"
            onClick={markAll}
            aria-disabled={!canMark || undefined}
            className={`min-h-11 shrink-0 text-xs font-medium ${
              canMark ? 'text-sakura-400' : 'cursor-default text-terminal-text-secondary'
            }`}
          >
            Mark all as read
          </button>
        )}
      </div>
      {readAll.isError && (
        <p role="alert" className="px-4 pt-3 text-xs text-bear">
          {alertsError(readAll.error, "Couldn't mark them as read. Try again.")}
        </p>
      )}
      <div role="status" className="flex justify-center">
        {inbox.hasNewer && (
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => {
              setNotice(null)
              void inbox.showNewest()
            }}
            className="terminal-button-secondary my-2 min-h-11 text-xs"
          >
            Show new alerts
          </button>
        )}
      </div>

      {!alerts && !query.isError && (
        <div className="px-4 py-4">
          <TerminalSkeletonText lines={5} label="Loading alerts" />
        </div>
      )}
      {!alerts && query.isError && (
        <div className="px-4 py-4">
          <AlertsLoadError
            error={query.error}
            fallback="Couldn't load your alerts."
            onRetry={() => void query.refetch()}
          />
        </div>
      )}
      {alerts?.length === 0 && (
        <div className="px-4 py-8 text-center">
          <p className="text-sm font-semibold text-terminal-text">No alerts yet</p>
          <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">
            Follow a trader or a token from any trade. When something happens it shows up here.
          </p>
        </div>
      )}
      <ul ref={list} className="divide-y divide-terminal-border/60">
        {alerts?.map((alert) => (
          <li key={alert.id} tabIndex={-1} data-alert={alert.id} className="outline-none">
            <AlertRow alert={alert} now={now} onOpen={() => open(alert)} />
          </li>
        ))}
      </ul>
      {query.hasNextPage && (
        <div className="flex min-h-14 items-center justify-center gap-2 px-4 text-xs">
          {query.isFetchNextPageError && (
            <span role="alert" className="text-terminal-text-secondary">
              {alertsError(query.error, "Couldn't load older alerts.")}
            </span>
          )}
          <button
            type="button"
            aria-disabled={query.isFetching || undefined}
            onClick={() => {
              if (query.isFetching) return
              continueAt.current = count
              void query.fetchNextPage()
            }}
            className="min-h-11 px-2 font-medium text-sakura-400"
          >
            {query.isFetchingNextPage
              ? 'Loading older alerts'
              : query.isFetchNextPageError
                ? 'Try again'
                : 'Show older alerts'}
          </button>
        </div>
      )}
      <div className="border-t border-terminal-border px-4 py-1">
        <button
          type="button"
          onClick={onOpenSettings}
          className="min-h-11 text-xs font-medium text-sakura-400"
        >
          Alert settings
        </button>
      </div>
    </SocialSheet>
  )
}

function headline(card: SocialCard): string {
  const market = card.trade ?? card.momentum
  return market ? `${describeCard(card)} on ${chainLabel(market.chain)}` : describeCard(card)
}

function AlertRow({ alert, now, onOpen }: { alert: SocialAlert; now: number; onOpen: () => void }) {
  const { card } = alert
  const when = (
    <time dateTime={alert.createdAt} className="shrink-0 text-[11px] text-terminal-text-secondary">
      {timeAgo(alert.createdAt, now)}
    </time>
  )
  if (!alert.available || !card) {
    return (
      <div className="flex gap-3 px-4 py-3">
        <span className="w-2 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] text-terminal-text-secondary">
            {alert.unavailableReason ?? 'This trade is no longer shared'}
          </p>
          <p className="mt-0.5 text-xs text-terminal-text-secondary">{alert.why.text}</p>
        </div>
        {when}
      </div>
    )
  }
  const isUnread = !alert.readAt
  const amount = card.trade?.amountUsd ?? null
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-14 w-full gap-3 px-4 py-3 text-left hover:bg-terminal-bg-tertiary"
    >
      <span
        aria-hidden="true"
        className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${isUnread ? 'bg-sakura-500' : ''}`}
      />
      <span className="min-w-0 flex-1">
        <span
          className={`block break-words text-[13px] text-terminal-text ${isUnread ? 'font-semibold' : ''}`}
        >
          {isUnread && <span className="sr-only">Unread. </span>}
          {headline(card)}
        </span>
        <span className="mt-0.5 block break-words text-xs text-terminal-text-secondary">
          {alert.why.text}
          {amount !== null && <span className="tnum">{`, ${formatUsd(amount)}`}</span>}
        </span>
      </span>
      {when}
    </button>
  )
}
