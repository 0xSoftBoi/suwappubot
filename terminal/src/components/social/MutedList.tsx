import { useState } from 'react'
import { useMutedSignals } from '../../hooks/useSocialFeed'
import { errorMessage } from '../../lib/socialApi'
import type { SocialFeedStore } from '../../lib/socialFeedStore'
import { TerminalSkeletonText } from '../foundation'

/** Muted traders and tokens, each with a way back. */
export function MutedList({ store }: { store: SocialFeedStore }) {
  const { data, isError, refetch } = useMutedSignals()
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)

  const unmute = async (id: string) => {
    setError(null)
    setRemoved((ids) => new Set(ids).add(id))
    try {
      await store.unmute(id)
      await refetch()
    } catch (cause) {
      setError(errorMessage(cause, "Couldn't unmute that. Try again."))
      setRemoved((ids) => new Set([...ids].filter((other) => other !== id)))
    }
  }

  const items = data?.filter((item) => !removed.has(item.id))
  return (
    <section aria-labelledby="social-muted" className="border-t border-terminal-border px-4 py-3">
      <h3 id="social-muted" className="text-sm font-medium text-terminal-text">
        Muted
      </h3>
      {error && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {error}
        </p>
      )}
      {!items && !isError && <TerminalSkeletonText className="mt-2" lines={2} label="Loading muted list" />}
      {!items && isError && (
        <button type="button" onClick={() => void refetch()} className="min-h-11 text-xs text-sakura-400">
          Couldn&apos;t load the list. Try again
        </button>
      )}
      {items?.length === 0 && (
        <p className="mt-1 text-xs text-terminal-text-secondary">
          Nobody. Mute a trader or token from the menu on any trade.
        </p>
      )}
      <ul>
        {items?.map((item) => {
          const label = item.label ?? (item.kind === 'mute_trader' ? 'Trader' : 'Token')
          return (
            <li key={item.id} className="flex items-center gap-3">
              <span className="min-w-0 flex-1 truncate text-[13px] text-terminal-text">{label}</span>
              <button
                type="button"
                onClick={() => void unmute(item.id)}
                aria-label={`Unmute ${label}`}
                className="min-h-11 shrink-0 px-2 text-xs font-medium text-sakura-400"
              >
                Unmute
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
