import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { BankApiError, str } from '../../lib/bankApi'
import { useIdempotencyKey } from '../../hooks/bank/useIdempotencyKey'
import { useTransferPoll, isTerminalTransfer } from '../../hooks/bank/useTransferPoll'
import { telegramErrorHaptic } from '../../lib/telegramHaptics'
import { ConfirmSheet, type ConfirmRow } from './ConfirmSheet'
import { TransferTracker } from './TransferTracker'
import { ResultView, moneyState } from './ui'
import { SAFE_TOP } from './BankShell'

/** Reports the result outcome once per outcome change (funnel tracking). Renders nothing. */
function Report({ o, cb }: { o: 'done' | 'pending' | 'failed'; cb?: (o: 'done' | 'pending' | 'failed') => void }) {
  useEffect(() => { try { cb?.(o) } catch { /* never block */ } }, [o]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

type Outcome = 'done' | 'pending' | 'failed'

function Overlay({ children }: { children: ReactNode }) {
  return createPortal(<div className="bk fixed inset-0 z-[65] overflow-y-auto max-w-xl mx-auto bk-overlay" style={{ paddingTop: SAFE_TOP }}>{children}</div>, document.body)
}

/** Result of a submitted action that returned a transfer id: outcome follows the live transfer, not the submit response. */
function LiveResult({ onOutcome, tid, amount, sentence, secondary, onClose, initial, primary, onRetry, onEdit }: { onOutcome?: (o: Outcome) => void; tid: string; amount?: ReactNode; sentence?: string; secondary?: ReactNode | ((o: Outcome) => ReactNode); onClose: () => void; initial?: string; primary?: { label: string; onClick: () => void }; onRetry?: () => void; onEdit?: () => void }) {
  // MONEY-PATH (display): a terminal status already in the submit response is trusted; the poll takes over otherwise.
  const polled = useTransferPoll(tid).data?.status
  const s = isTerminalTransfer(polled) ? polled : isTerminalTransfer(initial) ? initial : polled
  const outcome: Outcome = s === 'failed' || s === 'reversed' ? 'failed' : isTerminalTransfer(s) ? 'done' : 'pending'
  const text = outcome === 'failed' ? "This didn't go through. Check your balance before trying again." : outcome === 'done' ? sentence ?? 'Done. Your balance is updated.' : 'On its way. This can take a minute.'
  return <Overlay><Report o={outcome} cb={onOutcome} /><ResultView outcome={outcome} amount={amount} sentence={text} tracker={outcome === 'pending' ? <TransferTracker transferId={tid} onDone={onClose} bare /> : undefined} onDone={onClose} secondary={typeof secondary === 'function' ? secondary(outcome) : secondary} primary={outcome === 'done' ? primary : undefined} onRetry={onRetry} onEdit={onEdit} /></Overlay>
}

/**
 * Review (ConfirmSheet) then submit then ResultView. The idempotency key is keyed on the explicit `intent` fingerprint and
 * survives closing/reopening it; it is replaced only after success or a definitive server rejection.
 * Optional `amount` / `lead` show the hero line; `successText` is the done sentence; `secondary` adds result actions.
 */
export function MoneyAction({ intent, conflictIsDefinitive, title, rows, confirmLabel, note, run, onClose, trackId, renderResult, amount, lead, recipient, warning, destructive, successText, secondary, resultPrimary, onRetry, onEdit, onOutcome }: {
  /** Called when the result screen shows (and when it changes), for analytics. Enums only. */
  onOutcome?: (o: Outcome) => void
  /**
   * REQUIRED stable fingerprint of the money intent, built by the caller from ids and exact base-unit amount strings only
   * (action, account ids, line id, vault/recipient address, asset, chain, amountMinor, ...). Never put live or display-only
   * values in it (rates, LTV, fees, quotes, labels, timestamps): the idempotency key is derived from it.
   */
  intent: readonly unknown[]
  /** Only for endpoints whose 409 means "this key was used with different terms" (nothing executed for this body): treat as a definitive rejection. */
  conflictIsDefinitive?: boolean
  title: string
  rows: ConfirmRow[]
  confirmLabel: string
  note?: string
  run: (idempotencyKey: string) => Promise<unknown>
  onClose: () => void
  /** Per-endpoint typed accessor (bankApi transferIdOf.*). Omit when the endpoint returns no transfer id; the real status is shown instead. */
  trackId?: (res: any) => string | null // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Extra result detail derived from the real response. */
  renderResult?: (res: any) => ReactNode // eslint-disable-line @typescript-eslint/no-explicit-any
  amount?: ReactNode
  lead?: string
  recipient?: ReactNode
  warning?: ReactNode
  destructive?: boolean
  successText?: string
  secondary?: ReactNode | ((o: Outcome) => ReactNode)
  /** Replaces Done as the primary on a done result (e.g. Share). */
  resultPrimary?: { label: string; onClick: () => void } | ((res: any) => { label: string; onClick: () => void } | undefined) // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Failed result: Try again / Edit return to the caller's form instead of closing. */
  onRetry?: () => void
  onEdit?: () => void
}) {
  const qc = useQueryClient()
  // Same intent (explicit, caller-supplied) => same key across re-render, sheet close/reopen and ambiguous failures.
  const key = useIdempotencyKey(JSON.stringify(intent))
  const [done, setDone] = useState(false)
  const m = useMutation({ mutationFn: () => run(key.current()), onSuccess: () => { key.reset(); setDone(true); void qc.invalidateQueries({ queryKey: ['bank'] }) }, onError: (e) => { if (conflictIsDefinitive && e instanceof BankApiError && e.status === 409) key.reset(); else key.settle(e) } })
  useEffect(() => { if (m.isError) telegramErrorHaptic() }, [m.isError])
  const rp = typeof resultPrimary === 'function' ? (m.data ? resultPrimary(m.data) : undefined) : resultPrimary
  const tid = m.data && trackId ? trackId(m.data) : null
  const rec = (m.data ?? {}) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  const status = m.data ? str(rec.status) ?? str(rec.transferStatus) ?? str((rec.run ?? rec.escrow ?? rec.stream ?? rec.invoice ?? rec.operation ?? {}).status) : undefined
  if (done && tid) return <LiveResult onOutcome={onOutcome} tid={tid} amount={amount} sentence={successText} secondary={secondary} onClose={onClose} initial={status} primary={rp} onRetry={onRetry} onEdit={onEdit} />
  if (done) {
    const st = moneyState(status)
    const outcome: Outcome = st === 'failed' ? 'failed' : st === 'done' ? 'done' : 'pending'
    const text = outcome === 'failed' ? "This didn't go through." : outcome === 'done' ? successText ?? 'Done.' : 'On its way. It will update here when it settles.'
    return <Overlay><Report o={outcome} cb={onOutcome} /><ResultView outcome={outcome} amount={amount} sentence={text} tracker={renderResult ? renderResult(m.data) : undefined} onDone={onClose} secondary={typeof secondary === 'function' ? secondary(outcome) : secondary} primary={outcome === 'done' ? rp : undefined} onRetry={onRetry} onEdit={onEdit} /></Overlay>
  }
  return (
    <ConfirmSheet
      title={title} rows={rows} confirmLabel={confirmLabel} note={note} amount={amount} lead={lead} recipient={recipient} warning={warning} destructive={destructive}
      pending={m.isPending} error={m.error}
      onConfirm={() => m.mutate()} onClose={onClose}
    />
  )
}
