import { useUnreadAlerts } from '../../hooks/useSocialAlerts'
import { unreadLabel } from '../../lib/socialAlerts'
import type { SocialFeedStore } from '../../lib/socialFeedStore'

export function AlertsBell({
  store,
  compact,
  onOpen,
}: {
  store: SocialFeedStore
  compact: boolean
  onOpen: () => void
}) {
  const unread = useUnreadAlerts(store)
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-label={unread ? `Alerts, ${unreadLabel(unread)} unread` : 'Alerts'}
      className={`relative flex shrink-0 items-center justify-center rounded text-terminal-text-secondary hover:text-terminal-text ${
        compact ? 'h-11 w-11' : 'h-8 w-9'
      }`}
    >
      <svg
        aria-hidden="true"
        className="h-[18px] w-[18px]"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M6 9.5a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5M10 19.5a2.2 2.2 0 0 0 4 0" />
      </svg>
      {unread > 0 && (
        <span
          aria-hidden="true"
          className={`tnum absolute flex h-4 min-w-4 items-center justify-center rounded-full bg-sakura-500 px-1 text-[10px] font-semibold leading-none text-terminal-on-accent ${
            compact ? 'left-1/2 top-1.5' : 'left-1/2 top-0'
          }`}
        >
          {unreadLabel(unread)}
        </span>
      )}
    </button>
  )
}
