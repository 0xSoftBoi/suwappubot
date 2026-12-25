import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { BankApiError } from '../../lib/bankApi'
import { bankMode, currentApprovalMethod } from '../../lib/bankAuth'
import { approvalStore, useActiveApproval } from '../../lib/bankApproval'
import { ApprovalActions, ApprovalBody } from './ApprovalPanel'
import { humanError } from './humanError'
import { ConfirmSheet as UiConfirmSheet, ReviewRow, Sheet } from './ui'

export interface ConfirmRow { label: string; value: ReactNode; mono?: boolean }

/**
 * Review step for every money-moving action, on the new ConfirmSheet: the confirm action is Telegram's MainButton
 * (in-sheet button outside Telegram). Pass `amount` (an <AmountDisplay size="lg"/>) and `lead` ("You send") for the hero line.
 * Sheet is not dismissible while `pending`. Results are shown by MoneyAction (ResultView), not here.
 */
export function ConfirmSheet({ title, rows, confirmLabel, pending, error, result, onConfirm, onClose, note, amount, lead, recipient, warning, destructive, editLabel, webSafe = false }: {
  /** The action runs directly on the web (quotes, creating a payment link): no Telegram approval, so the normal label stays. */
  webSafe?: boolean
  title: string
  rows: ConfirmRow[]
  confirmLabel: string
  pending: boolean
  error?: unknown
  /** Legacy: shown in place of the confirm action once submitted (e.g. a <TransferTracker/>). MoneyAction uses ResultView instead. */
  result?: ReactNode
  onConfirm: () => void
  onClose: () => void
  note?: string
  amount?: ReactNode
  lead?: string
  recipient?: ReactNode
  warning?: ReactNode
  destructive?: boolean
  editLabel?: string
}) {
  // WEB only: money actions are requested here and approved in Telegram. In the Mini App none of this exists.
  const web = bankMode() === 'web'
  const ap = useActiveApproval()
  const showApproval = web && pending && !!ap
  useEffect(() => (web && pending ? approvalStore.claim() : undefined), [web, pending])
  if (result) {
    return (
      <Sheet title={title} onClose={onClose}>
        {rows.map((r) => <ReviewRow key={r.label} label={r.label} value={r.mono ? <span className="bk-mono text-[13px] break-all">{r.value}</span> : r.value} />)}
        <div className="mt-4">{result}</div>
      </Sheet>
    )
  }
  return (
    <UiConfirmSheet title={title} lead={lead} amount={amount} recipient={recipient} warning={warning} confirmLabel={error ? 'Try again' : web && !webSafe ? 'Request approval' : confirmLabel}
      error={error ? <><p className="font-medium">{humanError(error)}</p>{error instanceof BankApiError && error.correlationId && <p className="mt-0.5 text-[11px] leading-4 opacity-80">Reference {error.correlationId}</p>}</> : undefined} approval={showApproval && ap ? { title: ap.method === 'wallet' ? 'Approve in your wallet' : undefined, body: <ApprovalBody ap={ap} />, footer: <ApprovalActions ap={ap} /> } : undefined} onConfirm={onConfirm} onEdit={onClose} submitting={pending} destructive={destructive} editLabel={editLabel}>
      {rows.map((r) => <ReviewRow key={r.label} label={r.label} value={r.mono ? <span className="bk-mono text-[13px] break-all">{r.value}</span> : r.value} />)}
      {web && !webSafe && !showApproval && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-2">Next, you approve this {currentApprovalMethod() === 'wallet' ? 'in your wallet' : 'in Telegram'}. Nothing is sent until you do.</p>}
      {note && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-2">{note}</p>}
    </UiConfirmSheet>
  )
}
