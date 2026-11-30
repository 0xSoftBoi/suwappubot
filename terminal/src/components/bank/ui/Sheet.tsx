import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button } from './Button'
import { useBackButton, useMainButton, warningHaptic } from './telegram'

const swallowBack = () => {}

/** Open sheets, topmost last: only the topmost handles Escape (nested pickers must not close their parent). */
const openSheets: symbol[] = []

/** Bottom sheet: grabber, left title, no close glyph. Scrim tap, Escape or Telegram BackButton close it unless not dismissible. */
export function Sheet({ title, onClose, children, dismissible = true, footer }: { title: string; onClose: () => void; children: ReactNode; dismissible?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  // While not dismissible (confirm pending) keep this sheet's BackButton entry with a no-op, so Back never falls through to the page underneath.
  useBackButton(dismissible ? onClose : swallowBack)
  // Latest callback/flag via refs so an inline onClose (new identity each render) never re-runs the focus effect: focus moves on open, restores on close only.
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const dismissRef = useRef(dismissible)
  dismissRef.current = dismissible
  useEffect(() => {
    const id = Symbol('sheet')
    openSheets.push(id)
    const opener = document.activeElement as HTMLElement | null
    ref.current?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && dismissRef.current && openSheets[openSheets.length - 1] === id) closeRef.current() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); const i = openSheets.indexOf(id); if (i >= 0) openSheets.splice(i, 1); if (opener && document.contains(opener)) opener.focus() }
  }, [])
  return createPortal(
    <div className="bk fixed inset-0 z-[68] flex items-end justify-center !bg-transparent">
      <div className="bk-scrim absolute inset-0 bg-[rgba(5,6,8,0.72)]" onClick={() => dismissRef.current && closeRef.current()} />
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="bk-sheet relative w-full max-w-xl max-h-[88dvh] overflow-y-auto overscroll-contain outline-none bg-[var(--bk-raised)] rounded-t-[var(--bk-r-surface)] shadow-[0_-12px_40px_rgba(0,0,0,0.5),inset_0_1px_0_var(--bk-line-strong)]"
        style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}
      >
        <div className="flex justify-center pt-2 pb-1">{dismissible && <span aria-hidden className="w-9 h-1 rounded-full bg-[var(--bk-line-strong)]" />}</div>
        <h2 className="px-5 pt-2 pb-3 text-[17px] leading-6 font-semibold">{title}</h2>
        <div className="px-5">{children}</div>
        {footer && <div className="px-5 pt-4">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

export function ReviewRow({ label, value, strong = false }: { label: string; value: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 border-b border-[var(--bk-line)] last:border-b-0">
      <span className="text-[15px] leading-5 text-[var(--bk-ink-2)] shrink-0">{label}</span>
      <span className={`text-right min-w-0 break-words text-[15px] leading-5 ${strong ? 'font-semibold' : 'font-medium'}`}>{value}</span>
    </div>
  )
}

/** Review step of every money flow. The confirm action is Telegram's MainButton (in-sheet button outside Telegram). */
export function ConfirmSheet({ title, lead, amount, recipient, children, warning, confirmLabel, onConfirm, onEdit, submitting = false, destructive = false, editLabel = 'Edit', error }: {
  error?: ReactNode
  title: string; lead?: string; amount?: ReactNode; recipient?: ReactNode; children?: ReactNode; warning?: ReactNode
  confirmLabel: string; onConfirm: () => void; onEdit: () => void; submitting?: boolean; destructive?: boolean; editLabel?: string
}) {
  useEffect(() => { if (destructive) warningHaptic() }, [destructive])
  const native = useMainButton({ text: confirmLabel, onClick: onConfirm, loading: submitting, destructive })
  return (
    <Sheet
      title={title}
      onClose={onEdit}
      dismissible={!submitting}
      footer={
        <div className="flex flex-col gap-1">
          {error && <div role="alert" className="mb-2 rounded-[var(--bk-r-control)] bg-[var(--bk-fail-wash)] text-[var(--bk-fail)] text-[13px] leading-[18px] px-3 py-2.5">{error}</div>}
          {!native && <Button block variant={destructive ? 'destructive-filled' : 'primary'} loading={submitting} onClick={onConfirm}>{confirmLabel}</Button>}
          <Button variant="text" disabled={submitting} onClick={onEdit} className="self-center">{editLabel}</Button>
        </div>
      }
    >
      {(lead || amount) && (
        <div className="pb-4">
          {lead && <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{lead}</p>}
          {amount && <div className="mt-1">{amount}</div>}
        </div>
      )}
      {recipient && <div className="pb-2">{recipient}</div>}
      <div>{children}</div>
      {warning && <div className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] text-[var(--bk-pending)] text-[13px] leading-[18px] px-3 py-2.5">{warning}</div>}
    </Sheet>
  )
}
