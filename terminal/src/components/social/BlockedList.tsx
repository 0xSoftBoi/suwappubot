import { useState, type MouseEvent } from 'react'
import { useBlockedTraders } from '../../hooks/useSocialSafety'
import { errorMessage } from '../../lib/socialApi'
import type { SocialFeedStore } from '../../lib/socialFeedStore'
import { socialSafetyApi, type BlockedTrader } from '../../lib/socialSafetyApi'
import { SettingsList } from './SettingsList'

/** Blocked traders, each with a way back. */
export function BlockedList({ store }: { store: SocialFeedStore }) {
  const query = useBlockedTraders()
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')

  const unblock = async ({ traderId, name }: BlockedTrader, event: MouseEvent<HTMLElement>) => {
    if (busy) return
    const heading = event.currentTarget.closest('section')?.querySelector<HTMLElement>('h3')
    setBusy(traderId)
    setError(null)
    setNotice('')
    try {
      await socialSafetyApi.unblock(traderId)
      setRemoved((ids) => new Set(ids).add(traderId))
      setNotice(`Unblocked ${name}. You don't follow each other anymore.`)
      heading?.focus()
      store.unblocked(traderId)
    } catch (cause) {
      setError(errorMessage(cause, `Couldn't unblock ${name}. Try again.`))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <SettingsList<BlockedTrader>
        title="Blocked"
        empty="Nobody. Block a trader from the menu on any of their trades."
        query={query}
        error={error}
      >
        {(item) =>
          removed.has(item.traderId) ? null : (
            <li key={item.traderId} className="flex items-center gap-3">
              <span className="min-w-0 flex-1 truncate text-[13px] text-terminal-text">{item.name}</span>
              <button
                type="button"
                onClick={(event) => void unblock(item, event)}
                aria-disabled={busy === item.traderId || undefined}
                aria-label={`Unblock ${item.name}`}
                className="min-h-11 shrink-0 px-2 text-xs font-medium text-sakura-400"
              >
                {busy === item.traderId ? 'Unblocking' : 'Unblock'}
              </button>
            </li>
          )
        }
      </SettingsList>
      <p role="status" className={notice ? 'px-4 pb-3 text-xs text-terminal-text' : 'sr-only'}>
        {notice}
      </p>
    </>
  )
}
