import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'

function trapTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab') return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)]
  const first = items[0]
  const last = items[items.length - 1]
  const current = document.activeElement
  if (!first || (event.shiftKey && (current === first || current === event.currentTarget))) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && current === last) {
    event.preventDefault()
    first.focus()
  }
}

/** Bottom sheet on phones, centred dialog on the desk. */
export function SocialSheet({
  title,
  compact,
  onClose,
  children,
}: {
  title: string
  compact: boolean
  onClose: () => void
  children: ReactNode
}) {
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const opener = useRef(document.activeElement as HTMLElement | null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    const back = opener.current
    panel.current?.focus()
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') close.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (back?.isConnected) back.focus()
    }
  }, [])

  // The theme's colours and the 16px input floor hang off this element.
  const host = document.querySelector('.terminal-theme-root') ?? document.body
  return createPortal(
    <div
      className={`terminal-theme-scrim fixed inset-0 z-[130] flex justify-center ${
        compact ? 'items-end' : 'items-center p-4'
      }`}
      style={compact ? { paddingBottom: 'var(--terminal-keyboard-inset, 0px)' } : undefined}
      onClick={() => onClose()}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={trapTab}
        onClick={(event) => event.stopPropagation()}
        className={`terminal-theme-overlay flex max-h-[85dvh] w-full flex-col outline-none ${
          compact ? '' : 'max-w-md'
        }`}
        style={
          compact
            ? {
                paddingBottom: 'env(safe-area-inset-bottom, 0px)',
                borderBottomLeftRadius: 0,
                borderBottomRightRadius: 0,
              }
            : undefined
        }
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-terminal-border py-1.5 pl-4 pr-1.5">
          <h2 id={titleId} className="min-w-0 truncate text-sm font-semibold text-terminal-text">
            {title}
          </h2>
          <button
            type="button"
            onClick={() => onClose()}
            aria-label="Close"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-xl leading-none text-terminal-text-secondary hover:bg-terminal-bg-tertiary hover:text-terminal-text"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </div>,
    host,
  )
}
