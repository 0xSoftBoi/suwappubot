import type { SharingState } from '../../lib/socialApi'

/** In place of the feed while an operator has it turned off. */
export function FeedOff({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  return (
    <div role="status" className="mx-auto flex max-w-sm flex-col items-center gap-1 px-4 py-10 text-center">
      <h2 className="text-sm font-semibold text-terminal-text">The feed is turned off for now</h2>
      <p className="text-xs leading-relaxed text-terminal-text-secondary">
        It&apos;s off for everyone, not just you. You can still stop sharing and manage mutes, blocks
        and reports in the feed&apos;s settings.
      </p>
      <button
        type="button"
        onClick={onCheck}
        aria-disabled={checking || undefined}
        className="terminal-button-secondary mt-3 min-h-11 text-xs"
      >
        {checking ? 'Checking' : 'Check again'}
      </button>
    </div>
  )
}

/** Standing facts about the feed or this person's place on it, above the list. */
export function StandingNotice({
  readOnly,
  sharing,
  onDetails,
}: {
  readOnly: boolean
  sharing: SharingState | undefined
  onDetails: () => void
}) {
  return (
    <div role="status" className="shrink-0">
      {readOnly && (
        <p className="border-b border-terminal-border bg-terminal-warn/5 px-3 py-2 text-xs text-terminal-text-secondary">
          The feed is read-only for now. You can look around, but new follows and starting to share are
          paused.
        </p>
      )}
      {sharing?.suspended && (
        <div className="flex items-center justify-between gap-3 border-b border-terminal-border bg-terminal-warn/5 px-3 text-xs text-terminal-text-secondary">
          <span className="py-2">Your trades are off the feed for now.</span>
          <button
            type="button"
            onClick={onDetails}
            aria-haspopup="dialog"
            className="min-h-11 shrink-0 font-medium text-sakura-400"
          >
            Details
          </button>
        </div>
      )}
    </div>
  )
}
