import { useEffect, useRef, useState } from 'react'
import { PaperAccount } from './PaperAccount'
import { PaperNote } from './PaperParts'
import { PaperTrade, type PaperTarget } from './PaperTrade'
import { SocialSheet } from './SocialSheet'

/** Everything about paper trading, in one sheet. Opens on a trade or on the account. */
export function PaperSheet({
  start,
  compact,
  onClose,
}: {
  start: PaperTarget | 'account'
  compact: boolean
  onClose: () => void
}) {
  const [view, setView] = useState(start)
  const body = useRef<HTMLDivElement>(null)
  const opened = useRef(view)
  useEffect(() => {
    // The sheet took focus when it opened. After that a view replaces what had it.
    if (opened.current === view) return
    opened.current = view
    body.current?.focus()
  }, [view])

  const openAccount = () => setView('account')
  return (
    <SocialSheet title={view === 'account' ? 'Paper account' : 'Paper trade'} compact={compact} onClose={onClose}>
      <div
        ref={body}
        tabIndex={-1}
        role="group"
        aria-label={view === 'account' ? 'Paper account' : 'Paper trade'}
        className="outline-none"
      >
        <PaperNote />
        {view === 'account' ? (
          <PaperAccount onSell={({ market }) => setView({ ...market, side: 'sell' })} />
        ) : (
          <PaperTrade target={view} onAccount={openAccount} onClose={onClose} />
        )}
      </div>
    </SocialSheet>
  )
}

/** The way into the account from the feed's settings. */
export function PaperAccountRow({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-14 w-full flex-col justify-center border-b border-terminal-border px-4 py-2 text-left hover:bg-terminal-bg-tertiary"
    >
      <span className="text-sm font-medium text-terminal-text">Paper account</span>
      <span className="text-xs text-terminal-text-secondary">
        Practice cash, positions and history. No real money.
      </span>
    </button>
  )
}
