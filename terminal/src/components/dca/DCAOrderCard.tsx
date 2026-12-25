import { useState } from 'react'
import type { DCAOrder } from '../../types/api'
import { describeInterval, formatPlanAmount, formatPlanDate } from '../../lib/dcaPlan'
import { TerminalButton, TerminalStatusPill } from '../foundation'

type Action = 'pause' | 'resume' | 'cancel'

interface Props {
  order: DCAOrder
  chainName?: string
  pending: Action | null
  // Why resuming is not possible right now; null when it is.
  resumeBlocked: string | null
  onPause: (id: string) => void
  onResume: (id: string) => void
  onCancel: (id: string) => void
}

const statusLabels: Record<DCAOrder['status'], string> = {
  active: 'Active',
  paused: 'Paused',
  completed: 'Completed',
  cancelled: 'Cancelled',
}

export function DCAOrderCard({
  order,
  chainName,
  pending,
  resumeBlocked,
  onPause,
  onResume,
  onCancel,
}: Props) {
  const [confirming, setConfirming] = useState<'resume' | 'cancel' | null>(null)
  const isOpen = order.status === 'active' || order.status === 'paused'
  const pair = `${order.fromToken} → ${order.toToken}`
  const progress = order.totalOrders
    ? Math.min(100, (order.completedOrders / order.totalOrders) * 100)
    : null
  const nextIsAhead = !!order.nextExecution && new Date(order.nextExecution).getTime() > Date.now()
  const nextText = nextIsAhead ? formatPlanDate(order.nextExecution) : 'Within a minute'
  const buttonClass = 'min-h-[36px] flex-1'

  return (
    <article
      aria-label={`${pair} plan, ${statusLabels[order.status]}`}
      className="terminal-theme-card grid gap-2 p-[var(--terminal-space-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-terminal-text">{pair}</div>
          <div className="tnum text-[12px] text-terminal-text-muted">
            {formatPlanAmount(order.amountPerOrder, order.fromToken)} ·{' '}
            {describeInterval(order.intervalHours)} · {chainName ?? order.chain}
          </div>
        </div>
        <TerminalStatusPill tone={order.status === 'active' ? 'accent' : 'neutral'}>
          {statusLabels[order.status]}
        </TerminalStatusPill>
      </div>

      {progress !== null && (
        <div
          role="progressbar"
          aria-label="Buys done"
          aria-valuemin={0}
          aria-valuemax={order.totalOrders ?? undefined}
          aria-valuenow={order.completedOrders}
          className="h-1.5 overflow-hidden rounded-full bg-terminal-border"
        >
          <div className="h-full rounded-full bg-terminal-accent" style={{ width: `${progress}%` }} />
        </div>
      )}

      <dl className="tnum grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
        <div>
          <dt className="text-terminal-text-muted">Buys done</dt>
          <dd className="text-terminal-text">
            {order.totalOrders
              ? `${order.completedOrders} of ${order.totalOrders}`
              : `${order.completedOrders}, no end set`}
          </dd>
        </div>
        <div>
          <dt className="text-terminal-text-muted">Spent</dt>
          <dd className="text-terminal-text">
            {formatPlanAmount(order.totalInvested, order.fromToken)}
            {order.totalAmount && ` of ${formatPlanAmount(order.totalAmount, order.fromToken)}`}
          </dd>
        </div>
        {isOpen && (
          <div className="col-span-2">
            <dt className="text-terminal-text-muted">Next buy</dt>
            <dd className="text-terminal-text">
              {order.status === 'active' ? nextText : 'None while paused'}
            </dd>
          </div>
        )}
      </dl>

      {order.lastError && (
        <p className="break-words rounded-[var(--terminal-radius-card)] border border-terminal-warn/40 bg-terminal-warn/10 px-2.5 py-1.5 text-[12px] leading-[1.5] text-terminal-text">
          Problem{order.lastErrorAt ? ` on ${formatPlanDate(order.lastErrorAt)}` : ''}: {order.lastError}
          {order.status === 'active' && ` Next try: ${nextIsAhead ? nextText : 'within a minute'}.`}
        </p>
      )}

      {isOpen &&
        (confirming ? (
          <div role="group" aria-label="Confirm" className="grid gap-2">
            <p className="text-[12px] leading-[1.5] text-terminal-text">
              {confirming === 'cancel'
                ? 'Cancel this plan? It can’t be restarted. A buy that is already being sent will still finish.'
                : `Resume automatic buys? The next one, ${formatPlanAmount(order.amountPerOrder, order.fromToken)}, runs ${
                    nextIsAhead ? `on ${nextText}` : 'within a minute'
                  }.`}
            </p>
            <div className="flex gap-2">
              <TerminalButton
                type="button"
                variant="secondary"
                autoFocus
                className={buttonClass}
                onClick={() => setConfirming(null)}
              >
                Go back
              </TerminalButton>
              <TerminalButton
                type="button"
                className={buttonClass}
                disabled={pending !== null}
                onClick={() => {
                  setConfirming(null)
                  if (confirming === 'cancel') onCancel(order.id)
                  else onResume(order.id)
                }}
              >
                {confirming === 'cancel' ? 'Cancel plan' : 'Resume'}
              </TerminalButton>
            </div>
          </div>
        ) : (
          <>
            <div className="flex gap-2">
              {order.status === 'active' ? (
                <TerminalButton
                  type="button"
                  variant="secondary"
                  className={buttonClass}
                  disabled={pending !== null}
                  onClick={() => onPause(order.id)}
                >
                  {pending === 'pause' ? 'Pausing…' : 'Pause'}
                </TerminalButton>
              ) : (
                <TerminalButton
                  type="button"
                  variant="secondary"
                  className={buttonClass}
                  disabled={pending !== null || resumeBlocked !== null}
                  onClick={() => setConfirming('resume')}
                >
                  {pending === 'resume' ? 'Resuming…' : 'Resume'}
                </TerminalButton>
              )}
              <TerminalButton
                type="button"
                variant="secondary"
                className={buttonClass}
                disabled={pending !== null}
                onClick={() => setConfirming('cancel')}
              >
                {pending === 'cancel' ? 'Cancelling…' : 'Cancel'}
              </TerminalButton>
            </div>
            {order.status === 'paused' && resumeBlocked && (
              <p className="text-[11px] text-terminal-text-muted">{resumeBlocked}</p>
            )}
          </>
        ))}
    </article>
  )
}
