import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useAlerts } from '../../hooks/useAlerts'
import { WalletConnect } from '../auth/WalletConnect'
import { TerminalButton, TerminalEmptyState, TerminalSkeletonRows } from '../foundation'
import { AlertCard } from './AlertCard'
import { CreateAlertForm } from './CreateAlertForm'

function errorDetail(error: unknown, fallback: string): string {
  const detail = (error as { detail?: unknown } | null)?.detail
  return typeof detail === 'string' && detail ? detail : fallback
}

export function AlertsPanel() {
  const { isAuthenticated } = useAuth()
  const { alerts, config, createAlert, deleteAlert } = useAlerts()

  const items = alerts.data ?? []
  const activeCount = items.filter((a) => a.status === 'active').length
  const prices = new Map<string, number | null>(config.data?.tokens.map((t) => [t.symbol, t.price]))

  const handleDelete = (id: string) =>
    deleteAlert.mutate(id, {
      onError: (error) => toast.error(errorDetail(error, 'Could not delete the alert. Try again.')),
    })

  return (
    <section aria-label="Alerts" className="p-4 flex flex-col gap-3 h-full min-w-0 overflow-y-auto">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-terminal-text">Alerts</h3>
        {isAuthenticated && config.data && alerts.data && (
          <span className="tnum text-[11px] text-terminal-text-muted">
            {activeCount} of {config.data.maxActive} active
          </span>
        )}
      </div>

      {!isAuthenticated ? (
        <TerminalEmptyState
          title="Sign in to set price alerts"
          description="Pick a token and a target price. We tell you when it gets there."
          action={<WalletConnect />}
        />
      ) : (
        <>
          {config.data ? (
            <>
              <CreateAlertForm
                tokens={config.data.tokens}
                alertTypes={config.data.alertTypes}
                isLoading={createAlert.isPending}
                error={
                  createAlert.isError
                    ? errorDetail(createAlert.error, 'Could not create the alert. Try again.')
                    : null
                }
                onSubmit={(data) =>
                  createAlert.mutateAsync(data).then(() => toast.success('Alert created'))
                }
              />
              <p className="text-[11px] leading-[1.5] text-terminal-text-muted">
                We check prices about once a minute.{' '}
                {config.data.telegramLinked
                  ? 'You get a Telegram message when an alert triggers, and it shows here.'
                  : "Your account has no Telegram linked, so check here for triggered alerts."}
              </p>
            </>
          ) : config.isError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-terminal-text-secondary">
              <span>{errorDetail(config.error, 'Could not load the alert form.')}</span>
              <TerminalButton variant="secondary" size="sm" type="button" onClick={() => void config.refetch()}>
                Try again
              </TerminalButton>
            </div>
          ) : (
            <TerminalSkeletonRows rows={2} label="Loading the alert form" />
          )}

          {alerts.data ? (
            items.length === 0 ? (
              <TerminalEmptyState title="No alerts yet" description="Alerts you create show up here." />
            ) : (
              <ul className="flex flex-col gap-2">
                {items.map((alert) => (
                  <li key={alert.id}>
                    <AlertCard
                      alert={alert}
                      livePrice={prices.get(alert.tokenSymbol) ?? null}
                      isDeleting={deleteAlert.isPending && deleteAlert.variables === alert.id}
                      onDelete={handleDelete}
                    />
                  </li>
                ))}
              </ul>
            )
          ) : alerts.isError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-terminal-text-secondary">
              <span>{errorDetail(alerts.error, 'Could not load your alerts.')}</span>
              <TerminalButton variant="secondary" size="sm" type="button" onClick={() => void alerts.refetch()}>
                Try again
              </TerminalButton>
            </div>
          ) : (
            <TerminalSkeletonRows rows={3} label="Loading your alerts" />
          )}
        </>
      )}
    </section>
  )
}
