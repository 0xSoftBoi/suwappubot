import { alertsAreOff, alertsError } from '../../lib/socialAlerts'

/** A list or setting that could not be loaded, or that is switched off for now. */
export function AlertsLoadError({
  error,
  fallback,
  onRetry,
}: {
  error: unknown
  fallback: string
  onRetry: () => void
}) {
  return (
    <div role="alert" className="text-xs text-terminal-text-secondary">
      <p>{alertsAreOff(error) ? 'Alerts are off for now.' : alertsError(error, fallback)}</p>
      <button type="button" onClick={onRetry} className="min-h-11 font-medium text-sakura-400">
        Try again
      </button>
    </div>
  )
}
