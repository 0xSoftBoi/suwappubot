import type { Alert } from "../../types/api";
import { TerminalStatusPill } from "../foundation";

interface Props {
  alert: Alert;
  livePrice?: number | null;
  isDeleting?: boolean;
  onDelete: (id: string) => void;
}

/** USD price at a readable precision; "—" when it is unknown. */
export function formatAlertPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "—";
  return `$${value.toLocaleString(
    undefined,
    value >= 1
      ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
      : { maximumSignificantDigits: 4, maximumFractionDigits: 12 },
  )}`;
}

function formatWhen(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describe(alert: Alert): string {
  if (alert.alertType === "price_above")
    return `Above ${formatAlertPrice(alert.targetValue)}`;
  if (alert.alertType === "price_below")
    return `Below ${formatAlertPrice(alert.targetValue)}`;
  return `Moves ${alert.targetValue}%`;
}

export function AlertCard({
  alert,
  livePrice = null,
  isDeleting = false,
  onDelete,
}: Props) {
  const triggered = alert.status === "triggered";
  const unmonitored = alert.monitored === false && !triggered;
  const triggeredWhen = formatWhen(alert.triggeredAt);

  return (
    <div className="terminal-theme-card flex items-start gap-3 p-[var(--terminal-space-card)]">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-terminal-text">
            {alert.tokenSymbol}
          </span>
          <span className="tnum text-[13px] text-terminal-text-secondary">
            {describe(alert)}
          </span>
          <TerminalStatusPill
            tone={
              triggered
                ? "warm"
                : alert.status === "active" && !unmonitored
                  ? "accent"
                  : "neutral"
            }
          >
            {triggered
              ? "Triggered"
              : unmonitored
                ? "Not checked"
                : alert.status === "active"
                  ? "Active"
                  : "Off"}
          </TerminalStatusPill>
        </div>
        <p className="tnum mt-1 text-[12px] text-terminal-text-muted">
          {triggered
            ? `Reached ${formatAlertPrice(alert.triggeredPrice)}${triggeredWhen ? ` on ${triggeredWhen}` : ""}`
            : unmonitored
              ? "Our price checks don't cover this kind of alert yet, so it won't trigger."
              : `Now ${formatAlertPrice(livePrice)}`}
        </p>
      </div>

      <button
        type="button"
        onClick={() => onDelete(alert.id)}
        disabled={isDeleting}
        aria-label={`Delete ${alert.tokenSymbol} alert: ${describe(alert)}`}
        className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-[var(--terminal-radius-control)] text-sm text-terminal-text-muted transition-colors hover:text-bear disabled:opacity-50"
      >
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
