import { useId, useState } from "react";
import type { AlertToken, AlertType } from "../../types/api";
import { TerminalButton } from "../foundation";
import { formatAlertPrice } from "./AlertCard";

interface Props {
  tokens: AlertToken[];
  alertTypes?: AlertType[];
  // May return a promise; the target is cleared only when it resolves.
  onSubmit: (data: {
    tokenSymbol: string;
    alertType: AlertType;
    targetValue: number;
  }) => unknown;
  isLoading: boolean;
  error?: string | null;
}

const typeLabels: Partial<Record<AlertType, string>> = {
  price_above: "Price Above",
  price_below: "Price Below",
};

export function CreateAlertForm({
  tokens,
  alertTypes = ["price_above", "price_below"],
  onSubmit,
  isLoading,
  error,
}: Props) {
  const id = useId();
  const [tokenSymbol, setTokenSymbol] = useState(
    () =>
      (tokens.find((t) => t.symbol === "ETH") ?? tokens[0])?.symbol ?? "",
  );
  const [alertType, setAlertType] = useState<AlertType>("price_above");
  const [targetValue, setTargetValue] = useState("");

  const price = tokens.find((t) => t.symbol === tokenSymbol)?.price ?? null;
  const target = Number(targetValue);
  const targetValid =
    targetValue.trim() !== "" && Number.isFinite(target) && target > 0;
  const alreadyMet =
    targetValid &&
    price !== null &&
    (alertType === "price_above" ? price >= target : price <= target);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenSymbol || !targetValid || alreadyMet || isLoading) return;
    try {
      await onSubmit({ tokenSymbol, alertType, targetValue: target });
      setTargetValue("");
    } catch {
      // The parent shows the error; keep what the user typed.
    }
  };

  return (
    <form onSubmit={handleSubmit} className="grid gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-[88px] flex-1">
          <label
            htmlFor={`${id}-token`}
            className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted"
          >
            Token
          </label>
          <select
            id={`${id}-token`}
            value={tokenSymbol}
            onChange={(e) => setTokenSymbol(e.target.value)}
            className="terminal-input mt-0.5 min-h-[36px] w-full text-sm"
          >
            {tokens.map((t) => (
              <option key={t.symbol} value={t.symbol}>
                {t.symbol}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-[110px] flex-1">
          <label
            htmlFor={`${id}-target`}
            className="terminal-theme-caption text-[10px] uppercase text-terminal-text-muted"
          >
            Target (USD)
          </label>
          <input
            id={`${id}-target`}
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={targetValue}
            onChange={(e) => setTargetValue(e.target.value)}
            placeholder="0.00"
            aria-describedby={`${id}-hint`}
            aria-invalid={alreadyMet || undefined}
            className="terminal-input mt-0.5 min-h-[36px] w-full text-sm"
          />
        </div>
      </div>

      <div className="flex gap-1" role="group" aria-label="Alert type">
        {alertTypes.map((type) => (
          <button
            key={type}
            type="button"
            aria-pressed={alertType === type}
            onClick={() => setAlertType(type)}
            className={`terminal-theme-control min-h-[36px] flex-1 px-2.5 py-1.5 text-[12px] transition-colors ${
              alertType === type
                ? "terminal-theme-control-active text-terminal-text"
                : "text-terminal-text-muted hover:text-terminal-text"
            }`}
          >
            {typeLabels[type] ?? type}
          </button>
        ))}
      </div>

      <p
        id={`${id}-hint`}
        className={`text-[11px] ${alreadyMet ? "text-terminal-warn" : "text-terminal-text-muted"}`}
      >
        {alreadyMet
          ? `${tokenSymbol} is already ${alertType === "price_above" ? "above" : "below"} that price (now ${formatAlertPrice(price)}).`
          : `${tokenSymbol} now: ${formatAlertPrice(price)}. One market price is used for every chain.`}
      </p>

      {error ? (
        <p role="alert" className="text-[12px] text-bear">
          {error}
        </p>
      ) : null}

      <TerminalButton
        type="submit"
        disabled={isLoading || !tokenSymbol || !targetValid || alreadyMet}
        className="min-h-[36px] w-full"
      >
        {isLoading ? "Creating…" : "Create Alert"}
      </TerminalButton>
    </form>
  );
}
