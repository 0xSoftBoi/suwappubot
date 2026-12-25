import { useId, useState } from 'react'
import toast from 'react-hot-toast'
import type { TerminalPerpsPosition } from '../../types/api'
import { useSetPerpsTpSl } from '../../hooks/useTerminalPerps'
import {
  PROTECTION_LABEL,
  formatPerpPrice,
  formatSignedUsd,
  levelProblem,
  pnlAt,
  type ProtectionKind,
  type ProtectionLevel,
} from '../../lib/perpsProtection'
import { TerminalButton } from '../foundation'

interface Props {
  position: TerminalPerpsPosition
  mark: number | null
  // undefined while the resting orders are unknown (loading or failed).
  levels: Record<ProtectionKind, ProtectionLevel | null> | undefined
  onClose: () => void
}

const KINDS: ProtectionKind[] = ['tp', 'sl']
const TITLE: Record<ProtectionKind, string> = { tp: 'Take profit', sl: 'Stop loss' }

// Edits the reduce-only triggers protecting one position. Each field starts at
// the level resting on HyperLiquid; only a level that changed is sent.
export function TpSlEditor({ position, mark, levels, onClose }: Props) {
  const save = useSetPerpsTpSl()
  const baseId = useId()
  // null until the user types, so the field follows the live level till then.
  const [drafts, setDrafts] = useState<Record<ProtectionKind, string | null>>({
    tp: null,
    sl: null,
  })
  const [confirming, setConfirming] = useState<ProtectionKind | null>(null)
  const [error, setError] = useState<string | null>(null)

  // The server attaches triggers to its own position row.
  if (position.id === null) return null
  const positionId = position.id

  const fields = KINDS.map((kind) => {
    const level = levels?.[kind] ?? null
    const value = drafts[kind] ?? (level ? String(level.price) : '')
    const filled = value.trim() !== ''
    // Re-sending the same price is still a change when it fixes the coverage, but
    // only if the user chose it: saving one level must not replace the other.
    const changed =
      filled &&
      drafts[kind] !== null &&
      (!level || Number(value) !== level.price || level.count > 1 || !level.coversPosition)
    const problem = changed ? levelProblem(kind, position.side, value, mark) : null
    const price = filled && !problem ? Number(value) : null
    return { kind, level, value, changed, problem, price }
  })
  const [tp, sl] = fields
  const canSave =
    !!levels && !save.isPending && fields.some((f) => f.changed) && !fields.some((f) => f.problem)

  const liquidation = position.liquidationPrice
  const stopPastLiquidation =
    sl.price !== null &&
    liquidation > 0 &&
    (position.side === 'long' ? sl.price <= liquidation : sl.price >= liquidation)

  async function run(params: Parameters<typeof save.mutateAsync>[0], done: string) {
    setError(null)
    try {
      const result = await save.mutateAsync(params)
      toast.success(done)
      for (const warning of result.warnings ?? []) toast(warning, { duration: 10_000 })
      return true
    } catch (e) {
      setError(
        (e as { detail?: string })?.detail ??
          'The change could not be confirmed. Check Open Orders for your current levels.',
      )
      return false
    }
  }

  async function submit() {
    if (!canSave) return
    const ok = await run(
      {
        positionId,
        takeProfit: tp.changed ? (tp.price ?? undefined) : undefined,
        stopLoss: sl.changed ? (sl.price ?? undefined) : undefined,
      },
      `Levels saved on ${position.market}`,
    )
    if (ok) onClose()
  }

  async function remove(kind: ProtectionKind) {
    setConfirming(null)
    const ok = await run(
      kind === 'tp'
        ? { positionId, removeTakeProfit: true }
        : { positionId, removeStopLoss: true },
      `${TITLE[kind]} removed from ${position.market}`,
    )
    if (ok) setDrafts((prev) => ({ ...prev, [kind]: null }))
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      aria-label={`Take profit and stop loss for ${position.market}`}
      noValidate
    >
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-3 text-[11px]">
        <span className="terminal-theme-caption text-[10px] uppercase">
          TP / SL · {position.market} {position.side}
        </span>
        <span className="font-mono tnum text-terminal-text-secondary">
          Mark {mark ? `$${formatPerpPrice(mark)}` : '—'} · Entry $
          {formatPerpPrice(position.entryPrice)}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {fields.map(({ kind, level, value, changed, problem, price }) => {
          const inputId = `${baseId}-${kind}`
          const pnl =
            price !== null ? pnlAt(position.side, position.entryPrice, price, position.size) : null
          return (
            <div key={kind} className="space-y-1.5">
              <div className="flex min-h-[28px] items-center justify-between gap-2">
                <label
                  htmlFor={inputId}
                  className={`text-[11px] font-medium ${kind === 'tp' ? 'text-bull' : 'text-bear'}`}
                >
                  {TITLE[kind]}
                </label>
                {level &&
                  (confirming === kind ? (
                    <span className="flex gap-1">
                      <TerminalButton
                        type="button"
                        variant="secondary"
                        size="sm"
                        autoFocus
                        onClick={() => setConfirming(null)}
                      >
                        Keep
                      </TerminalButton>
                      <TerminalButton
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="text-bear"
                        aria-label={`Confirm removing the ${PROTECTION_LABEL[kind]}`}
                        data-testid={`perps-${kind}-remove-confirm`}
                        onClick={() => remove(kind)}
                      >
                        Confirm remove
                      </TerminalButton>
                    </span>
                  ) : (
                    <TerminalButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={save.isPending}
                      aria-label={`Remove the ${PROTECTION_LABEL[kind]}`}
                      data-testid={`perps-${kind}-remove`}
                      onClick={() => setConfirming(kind)}
                    >
                      Remove
                    </TerminalButton>
                  ))}
              </div>
              <input
                id={inputId}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={value}
                disabled={!levels || save.isPending}
                onChange={(e) => {
                  setError(null)
                  setDrafts((prev) => ({ ...prev, [kind]: e.target.value }))
                }}
                placeholder="Trigger price"
                aria-invalid={!!problem}
                aria-describedby={`${inputId}-hint`}
                data-testid={`perps-${kind}-price`}
                className="terminal-input w-full font-mono text-sm tnum"
              />
              <div
                id={`${inputId}-hint`}
                className="space-y-1 text-[11px] leading-[1.45] text-terminal-text-secondary"
              >
                {problem ? (
                  <p className="text-bear">{problem}</p>
                ) : pnl !== null ? (
                  <p>
                    Est. PnL{' '}
                    <span className={`font-mono tnum ${pnl >= 0 ? 'text-bull' : 'text-bear'}`}>
                      {formatSignedUsd(pnl)}
                    </span>{' '}
                    before fees and slippage
                  </p>
                ) : level ? (
                  <p>Left blank: your ${formatPerpPrice(level.price)} level stays.</p>
                ) : levels ? (
                  <p>Not set</p>
                ) : null}
                {kind === 'sl' && stopPastLiquidation && (
                  <p className="text-terminal-warn">
                    This is past your liquidation price of ${formatPerpPrice(liquidation)}, so the
                    position would be liquidated first.
                  </p>
                )}
                {level && (level.count > 1 || !level.coversPosition) ? (
                  <>
                    <p className={level.coversPosition ? undefined : 'text-terminal-warn'}>
                      {level.count > 1
                        ? `${level.count} ${PROTECTION_LABEL[kind]} orders are resting. Saving a new price here replaces all of them with one, and Remove cancels all of them.`
                        : `Covers ${level.coveredSize} of ${position.size}.`}
                    </p>
                    {!changed && (
                      <TerminalButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={save.isPending}
                        data-testid={`perps-${kind}-full-size`}
                        onClick={() =>
                          setDrafts((prev) => ({ ...prev, [kind]: String(level.price) }))
                        }
                      >
                        Use one full-size order at ${formatPerpPrice(level.price)}
                      </TerminalButton>
                    )}
                  </>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      {!levels && (
        <p className="mt-2.5 text-[11px] text-terminal-text-secondary" role="status">
          Waiting for your current levels from HyperLiquid. Editing opens once they load.
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="perps-tpsl-error"
          className="mt-2.5 text-[11px] leading-[1.45] text-bear"
        >
          {error}
        </p>
      )}

      <p className="mt-3 text-[11px] leading-[1.45] text-terminal-text-muted">
        Each level is a reduce-only order on HyperLiquid for the full position. It triggers on the
        mark price and then closes at market, so the fill can differ.
      </p>
      <div className="mt-2.5 flex justify-end gap-2">
        <TerminalButton
          type="button"
          variant="secondary"
          onClick={onClose}
          data-testid="perps-tpsl-cancel"
        >
          Close editor
        </TerminalButton>
        <TerminalButton
          type="submit"
          disabled={!canSave}
          className="disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="perps-tpsl-set"
        >
          {save.isPending ? 'Saving…' : 'Save levels'}
        </TerminalButton>
      </div>
    </form>
  )
}
