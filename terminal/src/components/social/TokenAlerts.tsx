import { useId, useRef, useState, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import {
  useRemoveTokenAlert,
  useSaveTokenAlert,
  useTokenAlerts,
} from '../../hooks/useSocialAlerts'
import {
  alertsError,
  dollars,
  isSameToken,
  parseMinUsd,
  tokenLabel,
  type TokenAlert,
} from '../../lib/socialAlerts'
import { TerminalSkeletonText } from '../foundation'
import { AlertsLoadError } from './AlertsLoadError'
import { chainLabel } from './format'
import { SocialSheet } from './SocialSheet'

type Market = { chain: string; token: string }

const marketLabel = ({ chain, token }: Market) => `${tokenLabel(token)} on ${chainLabel(chain)}`

/** Follow the token of one card, or change what an earlier follow alerts about. */
export function TokenAlertSheet({
  market,
  compact,
  onClose,
}: {
  market: Market
  compact: boolean
  onClose: () => void
}) {
  const { data, error, isError, refetch } = useTokenAlerts()
  const remove = useRemoveTokenAlert()
  const label = marketLabel(market)
  const existing = data?.find((alert) => isSameToken(alert, market))

  const onRemove = async (id: string) => {
    try {
      await remove.mutateAsync(id)
      toast.success(`Alerts for ${label} removed`)
      onClose()
    } catch {
      // Shown below. The sheet stays open.
    }
  }

  return (
    <SocialSheet title={`Alerts for ${label}`} compact={compact} onClose={onClose}>
      <div className="px-4 py-3">
        {!data && !isError && <TerminalSkeletonText lines={4} label="Loading your token alerts" />}
        {!data && isError && (
          <AlertsLoadError
            error={error}
            fallback="Couldn't load your token alerts."
            onRetry={() => void refetch()}
          />
        )}
        {data && (
          <>
            <TokenAlertForm
              key={existing?.id ?? 'new'}
              market={market}
              existing={existing}
              onSaved={() => {
                toast.success(`Alerts for ${label} are on`)
                onClose()
              }}
            />
            {existing && (
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => void onRemove(existing.id)}
                className="mt-2 min-h-11 w-full text-xs font-medium text-bear"
              >
                Remove these alerts
              </button>
            )}
            {remove.isError && (
              <p role="alert" className="text-xs text-bear">
                {alertsError(remove.error, "Couldn't remove that. Try again.")}
              </p>
            )}
          </>
        )}
      </div>
    </SocialSheet>
  )
}

function TokenAlertForm({
  market,
  existing,
  onSaved,
}: {
  market: Market
  existing?: TokenAlert
  onSaved: () => void
}) {
  const save = useSaveTokenAlert()
  const id = useId()
  const [amount, setAmount] = useState(existing?.minUsd != null ? String(existing.minUsd) : '')
  const minUsd = parseMinUsd(amount)
  const isValid = minUsd !== undefined

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!isValid || save.isPending) return
    try {
      await save.mutateAsync({
        chain: market.chain,
        token: market.token,
        minUsd,
        // Not offered here, so a value set somewhere else is kept.
        minTraders: existing?.minTraders ?? null,
      })
      onSaved()
    } catch {
      // Shown below. What was typed stays.
    }
  }

  return (
    <form onSubmit={submit}>
      <p className="text-xs leading-relaxed text-terminal-text-secondary">
        You get an alert when {existing?.minTraders ?? 'several'} traders who share buy{' '}
        {tokenLabel(market.token)} within an hour.
      </p>
      <label htmlFor={id} className="mt-3 block text-sm font-medium text-terminal-text">
        Also for single trades of at least
      </label>
      <div className="mt-1.5 flex items-center gap-2">
        <span aria-hidden="true" className="text-sm text-terminal-text-secondary">
          $
        </span>
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          maxLength={20}
          placeholder="500"
          aria-invalid={!isValid || undefined}
          aria-describedby={`${id}-hint`}
          onChange={(event) => setAmount(event.target.value)}
          className="terminal-input min-h-11 min-w-0 flex-1 text-sm"
        />
        <button
          type="submit"
          disabled={!isValid || save.isPending}
          className="terminal-button min-h-11 shrink-0 text-xs"
        >
          {existing ? 'Save' : 'Turn on'}
        </button>
      </div>
      <p
        id={`${id}-hint`}
        className={`mt-1 text-xs leading-relaxed ${isValid ? 'text-terminal-text-secondary' : 'text-bear'}`}
      >
        {isValid
          ? "Optional. Only trades that show their size count. Leave it empty and single trades don't alert you."
          : 'Type a dollar amount like 500.'}
      </p>
      {save.isError && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {alertsError(save.error, "Couldn't save that. Try again.")}
        </p>
      )}
    </form>
  )
}

function rule({ mode, minTraders, minUsd }: TokenAlert): string {
  if (mode === 'off') return 'Alerts are off'
  const crowd = `When ${minTraders ?? 'several'} traders buy it`
  return minUsd === null ? crowd : `${crowd}, and trades of ${dollars(minUsd)} or more`
}

/** Followed tokens in Feed settings. */
export function TokenAlertList() {
  const { data, error, isError, refetch } = useTokenAlerts()
  const remove = useRemoveTokenAlert()
  const [editing, setEditing] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const done = (text: string) => {
    setEditing(null)
    setNotice(text)
    heading.current?.focus({ preventScroll: true })
  }
  const onRemove = (alert: TokenAlert) => {
    if (remove.isPending) return
    setNotice(null)
    remove.mutate(alert.id, { onSuccess: () => done(`Removed ${marketLabel(alert)}.`) })
  }

  return (
    <section aria-labelledby="social-tokens" className="border-t border-terminal-border px-4 py-3">
      <h3
        id="social-tokens"
        ref={heading}
        tabIndex={-1}
        className="text-sm font-medium text-terminal-text outline-none"
      >
        Token alerts
      </h3>
      {remove.isError && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {alertsError(remove.error, "Couldn't remove that. Try again.")}
        </p>
      )}
      <p role="status" className={notice ? 'mt-1 text-xs text-terminal-text' : 'sr-only'}>
        {notice}
      </p>
      {!data && !isError && (
        <TerminalSkeletonText className="mt-2" lines={2} label="Loading token alerts" />
      )}
      {!data && isError && (
        <AlertsLoadError
          error={error}
          fallback="Couldn't load your token alerts."
          onRetry={() => void refetch()}
        />
      )}
      {data?.length === 0 && (
        <p className="mt-1 text-xs text-terminal-text-secondary">
          None. Follow a token from the menu on any trade.
        </p>
      )}
      <ul className="divide-y divide-terminal-border/60">
        {data?.map((alert) => {
          const label = marketLabel(alert)
          const isEditing = editing === alert.id
          return (
            <li key={alert.id} className="py-1">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] text-terminal-text">{label}</p>
                  <p className="text-xs text-terminal-text-secondary">{rule(alert)}</p>
                </div>
                <button
                  type="button"
                  aria-label={`Change alerts for ${label}`}
                  aria-expanded={isEditing}
                  onClick={() => setEditing(isEditing ? null : alert.id)}
                  className="min-h-11 shrink-0 px-2 text-xs font-medium text-sakura-400"
                >
                  Change
                </button>
                <button
                  type="button"
                  aria-label={`Remove alerts for ${label}`}
                  onClick={() => onRemove(alert)}
                  className="min-h-11 shrink-0 px-2 text-xs font-medium text-sakura-400"
                >
                  Remove
                </button>
              </div>
              {isEditing && (
                <div className="pb-2 pt-1">
                  <TokenAlertForm market={alert} existing={alert} onSaved={() => done(`Saved ${label}.`)} />
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
