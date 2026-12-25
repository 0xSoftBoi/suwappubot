import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useDCA } from '../../hooks/useDCA'
import { planErrorText } from '../../lib/dcaPlan'
import type { DCAOrder } from '../../types/api'
import { WalletConnect } from '../auth/WalletConnect'
import { TerminalButton, TerminalEmptyState, TerminalSkeletonRows } from '../foundation'
import { CreateDCAForm } from './CreateDCAForm'
import { DCAOrderCard } from './DCAOrderCard'

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-terminal-text-secondary">
      <span>{message}</span>
      <TerminalButton type="button" variant="secondary" size="sm" onClick={onRetry}>
        Try again
      </TerminalButton>
    </div>
  )
}

/**
 * Create form plus the user's plans; shared by the DCA tab and DeFi Center.
 * The list loads on its own, so stopping a plan works whatever the form does.
 */
export function DCAPlans() {
  const { isAuthenticated, needsTradingProof } = useAuth()
  const { config, orders, createOrder, cancelOrder, pauseOrder, resumeOrder } = useDCA()

  if (!isAuthenticated) {
    return (
      <TerminalEmptyState
        title="Sign in to use recurring buys"
        description="Buy a token a little at a time, on a schedule you set."
        action={<WalletConnect />}
      />
    )
  }

  const items = orders.data ?? []
  const open = items.filter((o) => o.status === 'active' || o.status === 'paused')
  const finished = items.filter((o) => o.status === 'completed' || o.status === 'cancelled')
  const chainNames = new Map<string, string>(config.data?.chains.map((c) => [c.id, c.name]))

  const resumeBlocked = !config.data
    ? 'Resuming is not available right now.'
    : !config.data.enabled
      ? 'Resuming is turned off right now.'
      : needsTradingProof
        ? 'Connect a wallet or passkey to resume this plan.'
        : null

  const run = (
    mutation: {
      mutate: (
        id: string,
        options: { onSuccess: () => void; onError: (error: unknown) => void },
      ) => void
    },
    id: string,
    done: string,
    failed: string,
  ) =>
    mutation.mutate(id, {
      onSuccess: () => {
        toast.success(done)
      },
      onError: (error) => {
        toast.error(planErrorText(error, failed))
      },
    })

  const pendingFor = (id: string) =>
    pauseOrder.isPending && pauseOrder.variables === id
      ? 'pause'
      : resumeOrder.isPending && resumeOrder.variables === id
        ? 'resume'
        : cancelOrder.isPending && cancelOrder.variables === id
          ? 'cancel'
          : null

  const card = (order: DCAOrder) => (
    <li key={order.id}>
      <DCAOrderCard
        order={order}
        chainName={chainNames.get(order.chain)}
        pending={pendingFor(order.id)}
        resumeBlocked={resumeBlocked}
        onPause={(id) => run(pauseOrder, id, 'Plan paused', 'Could not pause the plan. Try again.')}
        onResume={(id) => run(resumeOrder, id, 'Plan resumed', 'Could not resume the plan. Try again.')}
        onCancel={(id) => run(cancelOrder, id, 'Plan cancelled', 'Could not cancel the plan. Try again.')}
      />
    </li>
  )

  let create
  if (config.isError && !config.data) {
    create = (
      <LoadError
        message={planErrorText(config.error, 'Could not load the form.')}
        onRetry={() => void config.refetch()}
      />
    )
  } else if (!config.data) {
    create = <TerminalSkeletonRows rows={3} label="Loading the form" />
  } else if (!config.data.enabled) {
    create = (
      <TerminalEmptyState
        title="New recurring buys are turned off"
        description={
          open.length > 0
            ? 'You can’t start or resume a plan right now. Active plans keep buying until you pause or cancel them below.'
            : 'You can’t start a plan right now. Swaps work as usual.'
        }
      />
    )
  } else if (needsTradingProof) {
    create = (
      <TerminalEmptyState
        title="Connect a wallet or passkey to start a plan"
        description="Recurring buys spend money, so signing in with Google alone is not enough."
        action={<WalletConnect showGoogle={false} />}
      />
    )
  } else if (!config.data.walletAddress) {
    create = (
      <TerminalEmptyState
        title="Recurring buys need a Suwappu wallet"
        description="A wallet you sign with yourself can't approve a buy while you are away, and this account has no Suwappu wallet yet."
      />
    )
  } else {
    create = (
      <CreateDCAForm
        config={config.data}
        onReview={createOrder.reset}
        isLoading={createOrder.isPending}
        error={
          createOrder.isError
            ? planErrorText(createOrder.error, 'Could not start the plan. Try again.')
            : null
        }
        onSubmit={(params) =>
          createOrder.mutateAsync(params).then(() => toast.success('Plan started'))
        }
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {create}

      <section aria-label="Your plans" className="grid gap-2">
        <h4 className="text-[12px] font-semibold text-terminal-text-secondary">Your plans</h4>
        {orders.data ? (
          <>
            {open.length === 0 ? (
              <p className="text-[12px] text-terminal-text-muted">No active or paused plans.</p>
            ) : (
              <ul className="grid gap-2">{open.map(card)}</ul>
            )}
            {finished.length > 0 && (
              <details>
                <summary className="cursor-pointer py-1 text-[12px] text-terminal-text-muted hover:text-terminal-text">
                  Finished plans ({finished.length})
                </summary>
                <ul className="mt-2 grid gap-2">{finished.map(card)}</ul>
              </details>
            )}
          </>
        ) : orders.isError ? (
          <LoadError
            message={planErrorText(orders.error, 'Could not load your plans.')}
            onRetry={() => void orders.refetch()}
          />
        ) : (
          <TerminalSkeletonRows rows={2} label="Loading your plans" />
        )}
      </section>
    </div>
  )
}
