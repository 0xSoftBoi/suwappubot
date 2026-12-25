import { useId } from 'react'
import { useFollowMode, useTraderAlerts } from '../../hooks/useSocialAlerts'
import {
  copyTradingText,
  paperCopyAmount,
  type AlertFlags,
  type FollowMode,
  type TraderAlerts,
} from '../../lib/socialAlerts'
import { TerminalSkeletonText } from '../foundation'
import { AlertsLoadError } from './AlertsLoadError'

export const PAPER_NOTE = 'Small paper trades follow this trader automatically. No real money moves.'

/** What following means for one trader, in the sheet of any of their cards. */
export function FollowChoice({
  traderId,
  isFollowed,
  flags,
  onOpenCopyTrading,
}: {
  traderId: string
  isFollowed: boolean
  flags: AlertFlags
  onOpenCopyTrading: () => void
}) {
  const { data, error, isError, refetch } = useTraderAlerts(traderId)
  // Without a follow there is only copy trading to report, so nothing holds a place for it.
  if (!data && !isFollowed) return null
  if (data && !data.copy && !(data.following && isFollowed)) return null
  return (
    <section aria-label="Following and copying" className="border-b border-terminal-border px-4 py-3">
      {!data && !isError && <TerminalSkeletonText lines={3} label="Loading your choice" />}
      {!data && isError && (
        <AlertsLoadError
          error={error}
          fallback="Couldn't load your choice for this trader."
          onRetry={() => void refetch()}
        />
      )}
      {data?.following && isFollowed && <Modes trader={data} flags={flags} />}
      {data?.copy && <CopyTradingNote mode={data.copy.mode} onOpen={onOpenCopyTrading} />}
    </section>
  )
}

function Modes({ trader, flags }: { trader: TraderAlerts; flags: AlertFlags }) {
  const { mode, choose, error, isSaved } = useFollowMode(trader.traderId, trader.mode)
  const name = useId()
  const options: { value: FollowMode; label: string; hint: string }[] = [
    { value: 'notify', label: 'Alerts', hint: 'Tells you when they share a trade.' },
    { value: 'off', label: 'No alerts', hint: 'Their trades still show up in Following.' },
  ]
  if (flags.paper) {
    options.push({
      value: 'paper',
      label: `Paper copy: ${paperCopyAmount(flags)}`,
      hint: `${PAPER_NOTE} You get alerts too.`,
    })
  }
  return (
    <fieldset>
      <legend className="text-sm font-medium text-terminal-text">You follow {trader.name}</legend>
      {options.map((option) => (
        <label key={option.value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={mode === option.value}
            onChange={() => choose(option.value)}
            aria-describedby={`${name}-${option.value}`}
            className="mt-0.5 h-4 w-4 shrink-0 accent-sakura-500"
          />
          <span className="min-w-0">
            <span className="block text-[13px] text-terminal-text">{option.label}</span>
            <span
              id={`${name}-${option.value}`}
              className="block text-xs leading-relaxed text-terminal-text-secondary"
            >
              {option.hint}
            </span>
          </span>
        </label>
      ))}
      {mode === 'paper' && !flags.paper && <PaperPaused />}
      <Outcome error={error} isSaved={isSaved} />
    </fieldset>
  )
}

/** Paper copy was picked earlier and paper trading is switched off since. */
export function PaperPaused() {
  return (
    <p className="mt-1 text-xs text-terminal-text-secondary">
      Set to paper copy, which is off for now. You still get alerts.
    </p>
  )
}

export function Outcome({ error, isSaved }: { error: string | null; isSaved: boolean }) {
  return (
    <>
      {error && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {error}
        </p>
      )}
      <p role="status" className={isSaved ? 'mt-1 text-xs text-terminal-text-secondary' : 'sr-only'}>
        {isSaved && 'Saved.'}
      </p>
    </>
  )
}

/** Copy trading can only be looked at from here. */
export function CopyTradingNote({ mode, onOpen }: { mode: string; onOpen: () => void }) {
  return (
    <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">
      {copyTradingText(mode)}{' '}
      <button type="button" onClick={onOpen} className="min-h-11 font-medium text-sakura-400">
        Open copy trading
      </button>
    </p>
  )
}
