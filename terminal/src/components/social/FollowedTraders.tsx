import { useRef, useState } from 'react'
import { useDropTrader, useFollowedTraders, useFollowMode } from '../../hooks/useSocialAlerts'
import {
  alertsError,
  paperCopyAmount,
  type AlertFlags,
  type FollowMode,
  type TraderAlerts,
} from '../../lib/socialAlerts'
import type { SocialFeedStore } from '../../lib/socialFeedStore'
import { TerminalSkeletonText } from '../foundation'
import { AlertsLoadError } from './AlertsLoadError'
import { CopyTradingNote, Outcome, PAPER_NOTE, PaperPaused } from './FollowChoice'

const SHOWN_AT_FIRST = 20

/** Everyone followed on the feed, with what each follow does and a way out. */
export function FollowedTraders({
  store,
  flags,
  onOpenCopyTrading,
}: {
  store: SocialFeedStore
  flags: AlertFlags
  onOpenCopyTrading: () => void
}) {
  const { data, error, isError, refetch } = useFollowedTraders()
  const drop = useDropTrader()
  const [showAll, setShowAll] = useState(false)
  const [leaving, setLeaving] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const unfollow = async ({ traderId, name }: TraderAlerts) => {
    if (leaving) return
    setLeaving(traderId)
    setFailure(null)
    setNotice(null)
    try {
      const result = await store.setFollow(traderId, false)
      drop(traderId)
      setNotice(
        result.copying
          ? `Unfollowed ${name}. You're still copying them, so their trades stay in Following.`
          : `Unfollowed ${name}.`,
      )
      // The row with the button is gone, so keep keyboard users in the list.
      heading.current?.focus({ preventScroll: true })
    } catch (cause) {
      setFailure(alertsError(cause, `Couldn't unfollow ${name}. Try again.`))
    } finally {
      setLeaving(null)
    }
  }

  const shown = showAll ? data : data?.slice(0, SHOWN_AT_FIRST)
  return (
    <section aria-labelledby="social-following" className="border-t border-terminal-border px-4 py-3">
      <h3
        id="social-following"
        ref={heading}
        tabIndex={-1}
        className="text-sm font-medium text-terminal-text outline-none"
      >
        Following
      </h3>
      {failure && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {failure}
        </p>
      )}
      <p role="status" className={notice ? 'mt-1 text-xs text-terminal-text' : 'sr-only'}>
        {notice}
      </p>
      {!data && !isError && (
        <TerminalSkeletonText className="mt-2" lines={3} label="Loading traders you follow" />
      )}
      {!data && isError && (
        <AlertsLoadError
          error={error}
          fallback="Couldn't load the traders you follow."
          onRetry={() => void refetch()}
        />
      )}
      {data?.length === 0 && (
        <p className="mt-1 text-xs text-terminal-text-secondary">
          Nobody. Follow a trader from any trade they share.
        </p>
      )}
      {!!data?.length && flags.paper && (
        <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">
          Paper copy: {paperCopyAmount(flags)}. {PAPER_NOTE}
        </p>
      )}
      <ul className="divide-y divide-terminal-border/60">
        {shown?.map((trader) => (
          <li key={trader.traderId} className="py-2">
            <TraderRow
              trader={trader}
              flags={flags}
              isLeaving={leaving === trader.traderId}
              onUnfollow={() => void unfollow(trader)}
              onOpenCopyTrading={onOpenCopyTrading}
            />
          </li>
        ))}
      </ul>
      {data && shown && data.length > shown.length && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="min-h-11 text-xs font-medium text-sakura-400"
        >
          Show all {data.length}
        </button>
      )}
    </section>
  )
}

function TraderRow({
  trader,
  flags,
  isLeaving,
  onUnfollow,
  onOpenCopyTrading,
}: {
  trader: TraderAlerts
  flags: AlertFlags
  isLeaving: boolean
  onUnfollow: () => void
  onOpenCopyTrading: () => void
}) {
  const { mode, choose, error, isSaved } = useFollowMode(trader.traderId, trader.mode)
  const isPaused = mode === 'paper' && !flags.paper
  return (
    <>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] text-terminal-text">{trader.name}</span>
        <select
          aria-label={`Alerts for ${trader.name}`}
          // While paper copy is paused, the note below says what is saved.
          value={isPaused ? '' : (mode ?? '')}
          onChange={(event) => choose(event.target.value as FollowMode)}
          className="terminal-input min-h-11 w-32 shrink-0 text-xs"
        >
          {isPaused && (
            <option value="" disabled>
              Pick one
            </option>
          )}
          <option value="notify">Alerts</option>
          <option value="off">No alerts</option>
          {flags.paper && <option value="paper">Paper copy</option>}
        </select>
        <button
          type="button"
          onClick={onUnfollow}
          aria-label={`Unfollow ${trader.name}`}
          aria-busy={isLeaving || undefined}
          className="min-h-11 shrink-0 px-1 text-xs font-medium text-sakura-400"
        >
          Unfollow
        </button>
      </div>
      {isPaused && <PaperPaused />}
      <Outcome error={error} isSaved={isSaved} />
      {trader.copy && <CopyTradingNote mode={trader.copy.mode} onOpen={onOpenCopyTrading} />}
    </>
  )
}
