/** Desktop layout primitives: breakpoint hooks and the right-hand detail panel (mobile keeps bottom sheets). */
import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import { Sheet } from './Sheet'

export const DESKTOP_QUERY = '(min-width: 900px)'
const mq = (q: string) => ({
  sub: (cb: () => void) => { const m = window.matchMedia(q); m.addEventListener('change', cb); return () => m.removeEventListener('change', cb) },
  get: () => (typeof window !== 'undefined' && !!window.matchMedia?.(q).matches),
})
const desk = mq(DESKTOP_QUERY)
const typing = mq(`${DESKTOP_QUERY} and (pointer: fine)`)

/** True at >= 900px (the desktop shell is showing). */
export const useDesktop = () => useSyncExternalStore(desk.sub, desk.get, () => false)
/** True on desktop with a mouse/keyboard: amount fields take typing and the on-screen keypad is hidden. */
export const useTypingPointer = () => useSyncExternalStore(typing.sub, typing.get, () => false)

/** The shell's right-hand panel element (null on mobile or outside the shell). */
export const DetailSlotContext = createContext<HTMLElement | null>(null)

/**
 * Detail view for a row: the shell's right-hand panel on desktop, a bottom sheet on mobile.
 * Closing returns focus to the row that opened it. Escape closes it.
 */
export function DetailPanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const slot = useContext(DetailSlotContext)
  const desktop = useDesktop()
  const head = useRef<HTMLHeadingElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const usePanel = desktop && !!slot
  useEffect(() => {
    if (!usePanel) return
    const opener = document.activeElement as HTMLElement | null
    head.current?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[role="dialog"][aria-modal="true"]')) closeRef.current() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); if (opener && document.contains(opener)) opener.focus() }
  }, [usePanel])
  if (!usePanel) return <Sheet title={title} onClose={onClose}>{children}</Sheet>
  return createPortal(
    <section aria-labelledby="bk-detail-title" className="px-5 pb-8">
      <div className="sticky top-0 z-[1] -mx-5 px-5 pt-4 pb-3 flex items-start gap-2 bg-[var(--bk-canvas)]">
        <h2 id="bk-detail-title" ref={head} tabIndex={-1} className="flex-1 min-w-0 break-words text-[17px] leading-6 font-semibold outline-none">{title}</h2>
        <button type="button" aria-label="Close details" onClick={onClose} className="bk-focus -mr-2 -mt-1 grid place-items-center w-10 h-10 rounded-[12px] text-[var(--bk-ink-2)] hover:bg-[var(--bk-raised)] hover:text-[var(--bk-ink)]"><Icon name="cross" size={20} /></button>
      </div>
      {children}
    </section>,
    slot as HTMLElement,
  )
}
