import toast from 'react-hot-toast'
import { snipeErrorText, useCancelSnipe, useSnipeOrders } from '../../hooks/useSnipe'
import { truncateAddress } from '../../lib/intelFormat'
import type { SnipeOrder } from '../../types/api'
import {
  TerminalButton,
  TerminalEmptyState,
  TerminalSkeletonRows,
  TerminalStatusPill,
} from '../foundation'
import { formatAge, formatSol } from './snipeFormat'

const STATUS: Record<string, { label: string; tone: 'neutral' | 'accent' | 'warm' }> = {
  pending: { label: 'Not started', tone: 'neutral' },
  watching: { label: 'Not started', tone: 'neutral' },
  executing: { label: 'Sending', tone: 'accent' },
  submitted: { label: 'Sent, not confirmed', tone: 'accent' },
  confirmed: { label: 'Bought', tone: 'accent' },
  failed: { label: 'Not bought', tone: 'neutral' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'neutral' },
  unknown: { label: 'Check your wallet', tone: 'warm' },
}

export function SnipeOrders() {
  const { data: orders, isLoading, error, refetch } = useSnipeOrders(true)

  return (
    <section aria-label="Your snipe orders" className="min-w-0">
      <h3 className="mb-2 text-[13px] font-semibold text-terminal-text">Your orders</h3>

      {isLoading ? (
        <TerminalSkeletonRows rows={4} columns={2} label="Loading orders" />
      ) : error || !orders ? (
        <TerminalEmptyState
          title="Couldn't load your orders"
          description={snipeErrorText(error, 'Try again in a moment.')}
          action={
            <TerminalButton size="sm" onClick={() => refetch()}>
              Retry
            </TerminalButton>
          }
        />
      ) : orders.length === 0 ? (
        <TerminalEmptyState
          title="No orders yet"
          description="Snipes from the terminal and the Telegram bot show up here."
        />
      ) : (
        <ul className="max-h-[420px] divide-y divide-terminal-border overflow-y-auto">
          {orders.map((order) => (
            <OrderRow key={order.id} order={order} />
          ))}
        </ul>
      )}
    </section>
  )
}

function OrderRow({ order }: { order: SnipeOrder }) {
  const cancel = useCancelSnipe()
  const name = order.symbol || truncateAddress(order.mint)
  const status = STATUS[order.status] ?? { label: order.status, tone: 'neutral' as const }

  const handleCancel = () =>
    cancel.mutate(order.id, {
      onSuccess: () => toast.success('Order cancelled'),
      onError: (error) => toast.error(snipeErrorText(error, "Couldn't cancel this order")),
    })

  return (
    <li className="flex items-start justify-between gap-2 py-2">
      <div className="min-w-0">
        <div className="truncate text-[13px] text-terminal-text">
          <span className="font-semibold">{name}</span>{' '}
          <span className="tnum text-terminal-text-secondary">{formatSol(order.solAmount)}</span>
        </div>
        <div className="text-[11px] text-terminal-text-muted">
          {formatAge(order.createdAt)} ago
          {order.txSignature && (
            <>
              {' · '}
              <a
                href={`https://solscan.io/tx/${encodeURIComponent(order.txSignature)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="underline hover:text-terminal-text"
                aria-label={`View the ${name} transaction on Solscan`}
              >
                View on Solscan
              </a>
            </>
          )}
        </div>
        {order.message && (
          <div className="mt-0.5 text-[11px] leading-4 text-terminal-text-secondary">
            {order.message}
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <TerminalStatusPill tone={status.tone}>{status.label}</TerminalStatusPill>
        {order.cancellable && (
          <TerminalButton
            variant="secondary"
            size="sm"
            className="min-h-9"
            onClick={handleCancel}
            disabled={cancel.isPending}
            aria-label={`Cancel the ${name} order`}
          >
            {cancel.isPending ? 'Cancelling…' : 'Cancel'}
          </TerminalButton>
        )}
      </div>
    </li>
  )
}
