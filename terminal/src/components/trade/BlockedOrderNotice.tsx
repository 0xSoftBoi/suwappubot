interface Props {
  detail: string
  disabled: boolean
  onPlaceNew: () => void
}

/**
 * Shown when the server refuses a repeat of an order it cannot confirm (409). The
 * user is the only one who can check the venue, so the way out is theirs to take.
 */
export function BlockedOrderNotice({ detail, disabled, onPlaceNew }: Props) {
  return (
    <div role="alert" className="hairline space-y-2 rounded-terminal-inset bg-terminal-bg p-3 text-xs">
      <p className="text-terminal-text">{detail}</p>
      <button
        type="button"
        onClick={onPlaceNew}
        disabled={disabled}
        className="w-full rounded-terminal-control border border-terminal-border py-2 font-semibold text-terminal-text transition-colors hover:border-terminal-border-active disabled:cursor-not-allowed disabled:opacity-50"
      >
        I checked, place a new order
      </button>
    </div>
  )
}
