import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useSharing, useUpdateSharing } from '../../hooks/useSocialFeed'
import { errorMessage, errorStatus, type SharingUpdate } from '../../lib/socialApi'
import { WalletConnect } from '../auth/WalletConnect'
import { TerminalSkeletonText } from '../foundation'
import { SuspendedNotice } from './SuspendedNotice'

export function Switch({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string
  hint: ReactNode
  checked: boolean
  disabled: boolean
  onChange: (next: boolean) => void
}) {
  const id = useId()
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1 pt-2">
        <div id={id} className="text-sm font-medium text-terminal-text">
          {label}
        </div>
        <div id={`${id}-hint`} className="mt-0.5 text-xs leading-relaxed text-terminal-text-secondary">
          {hint}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={id}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="flex h-11 w-14 shrink-0 items-center justify-end rounded-lg disabled:opacity-50"
      >
        <span
          aria-hidden="true"
          className={`flex h-6 w-11 items-center rounded-full border p-0.5 transition-colors ${
            checked ? 'border-sakura-500 bg-sakura-500' : 'border-terminal-text-muted bg-transparent'
          }`}
        >
          <span
            className={`h-4 w-4 rounded-full transition-transform ${
              checked ? 'translate-x-5 bg-terminal-on-accent' : 'bg-terminal-text-secondary'
            }`}
          />
        </span>
      </button>
    </div>
  )
}

/**
 * Whether, and as whom, this person's trades appear on the feed. `paused` means
 * the server refuses to publish more for now. Publishing less always works.
 */
export function SharingSettings({ paused = false }: { paused?: boolean }) {
  const { data, isError, refetch } = useSharing()
  const update = useUpdateSharing()
  const nameId = useId()
  const [name, setName] = useState('')
  const [confirmPublic, setConfirmPublic] = useState(false)
  const [needsProof, setNeedsProof] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const savedName = data?.publicName ?? ''
  useEffect(() => setName(savedName), [savedName])

  if (!data) {
    return (
      <div className="px-4 py-4">
        {isError ? (
          <p className="text-xs text-terminal-text-secondary">
            Couldn&apos;t load your sharing settings.{' '}
            <button type="button" onClick={() => void refetch()} className="min-h-11 text-sakura-400">
              Try again
            </button>
          </p>
        ) : (
          <TerminalSkeletonText lines={4} label="Loading sharing settings" />
        )}
      </div>
    )
  }

  const trimmed = name.trim()
  const nameChanged = trimmed !== savedName
  const nameFits = trimmed === '' || (trimmed.length >= 2 && trimmed.length <= 30)
  const defaultName = data.traderId ? `Trader ${data.traderId}` : 'Trader and a number'

  const send = async (body: SharingUpdate, done: string) => {
    setError(null)
    setNotice(null)
    setNeedsProof(false)
    setNameError(null)
    try {
      await update.mutateAsync(body)
      setConfirmPublic(false)
      setNotice(done)
    } catch (cause) {
      const status = errorStatus(cause)
      // 409 is about the profile or about the name. The server looks at the profile first.
      if (status === 409 && body.shareTrades && !data.profilePublic && !body.makeProfilePublic) {
        setConfirmPublic(true)
      } else if (status === 409 || (status === 422 && body.publicName)) {
        setConfirmPublic(false)
        setNameError(errorMessage(cause, "That name can't be used. Choose another one."))
        nameInput.current?.focus()
        void refetch()
      }
      else if (status === 403) setNeedsProof(true)
      else setError(errorMessage(cause, "Couldn't save that. Try again."))
    }
  }

  const startSharing = (makeProfilePublic: boolean) => {
    if (!nameFits) {
      setError('Use 2 to 30 characters for your feed name.')
      return
    }
    void send(
      {
        shareTrades: true,
        // A name that was typed but not saved must not be published over.
        ...(nameChanged ? { publicName: trimmed } : {}),
        ...(makeProfilePublic ? { makeProfilePublic: true } : {}),
      },
      data.suspended
        ? 'Sharing is on, but your trades stay off the feed for now.'
        : 'Sharing is on. Trades you start from now on will appear on the feed.',
    )
  }

  const saveName = (event: FormEvent) => {
    event.preventDefault()
    if (!nameChanged || !nameFits) return
    void send({ publicName: trimmed }, trimmed ? `You're ${trimmed} on the feed.` : 'Feed name cleared.')
  }

  return (
    <section aria-label="Sharing" className="space-y-4 px-4 pb-4 pt-2">
      <SuspendedNotice sharing={data} />
      {paused && (
        <p className="pt-2 text-xs text-terminal-text-secondary">
          Starting to share, showing sizes and choosing a name are paused for now. Turning things off
          still works.
        </p>
      )}
      <Switch
        label="Share my trades"
        checked={data.shareTrades}
        disabled={update.isPending || (paused && !data.shareTrades)}
        onChange={(next) => {
          if (next) startSharing(false)
          else {
            setConfirmPublic(false)
            void send(
              { shareTrades: false },
              'Sharing is off. Your past trades are gone from the feed.',
            )
          }
        }}
        hint={
          data.shareTrades
            ? 'Turning this off removes your past trades from the feed right away. They stay off if you share again later.'
            : 'Off. Only trades you start after turning this on are shared.'
        }
      />
      {data.sharesWebWalletTrades === false && (
        <p className="text-xs leading-relaxed text-terminal-text-secondary">
          Trades you sign in your own wallet aren&apos;t shared yet, because Suwappu can&apos;t check
          them. Trades from your Suwappu wallet are.
        </p>
      )}

      {confirmPublic && !data.shareTrades && (
        <div role="alert" className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 p-3">
          <p className="text-sm font-semibold text-terminal-text">
            This makes your trader profile public
          </p>
          <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">
            Your profile is private now. To share trades it has to be public, and a public profile
            shows your wallet address and your recent trades to anyone. It stays public if you stop
            sharing later.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={update.isPending}
              onClick={() => startSharing(true)}
              className="terminal-button min-h-11 flex-1 whitespace-nowrap text-xs"
            >
              Make public and share
            </button>
            <button
              type="button"
              onClick={() => setConfirmPublic(false)}
              className="terminal-button-secondary min-h-11 flex-1 whitespace-nowrap text-xs"
            >
              Keep private
            </button>
          </div>
        </div>
      )}

      {needsProof && (
        <div role="alert" className="rounded-lg border border-terminal-border p-3">
          <p className="text-sm font-semibold text-terminal-text">Sign in again to change this</p>
          <p className="mb-3 mt-1 text-xs leading-relaxed text-terminal-text-secondary">
            Publishing trades needs proof that the account is yours. Sign in with your wallet, a
            passkey or Telegram, then try again.
          </p>
          <WalletConnect showGoogle={false} />
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-bear">
          {error}
        </p>
      )}
      <p role="status" className={notice ? 'text-xs text-terminal-text' : 'sr-only'}>
        {notice}
      </p>

      <div className="rounded-lg border border-terminal-border p-3 text-xs leading-relaxed text-terminal-text-secondary">
        <p>
          <span className="font-semibold text-terminal-text">Each trade shows: </span>
          the token, the chain, buy or sell, the time and your feed name.
        </p>
        <p className="mt-1.5">
          <span className="font-semibold text-terminal-text">Not on the feed: </span>
          your wallet address{data.showAmounts ? '.' : ' and how much you traded.'}
          {data.profilePublic && ' Your public trader profile does show your wallet address.'}
        </p>
      </div>

      <form onSubmit={saveName}>
        <label htmlFor={nameId} className="text-sm font-medium text-terminal-text">
          Feed name
        </label>
        <div className="mt-1.5 flex gap-2">
          <input
            ref={nameInput}
            id={nameId}
            value={name}
            maxLength={30}
            autoComplete="off"
            placeholder={defaultName}
            aria-describedby={`${nameId}-hint${nameError ? ` ${nameId}-error` : ''}`}
            aria-invalid={!nameFits || !!nameError || undefined}
            onChange={(event) => {
              setName(event.target.value)
              setNameError(null)
            }}
            className="terminal-input min-h-11 min-w-0 flex-1 text-sm"
          />
          <button
            type="submit"
            disabled={!nameChanged || !nameFits || update.isPending || (paused && !!trimmed)}
            className="terminal-button-secondary min-h-11 text-xs"
          >
            Save
          </button>
        </div>
        {nameError && (
          <p id={`${nameId}-error`} role="alert" className="mt-1 text-xs text-bear">
            {nameError}
          </p>
        )}
        <p
          id={`${nameId}-hint`}
          className={`mt-1 text-xs ${nameFits ? 'text-terminal-text-secondary' : 'text-bear'}`}
        >
          2 to 30 characters. Leave it empty to appear as {defaultName}.
        </p>
      </form>

      <Switch
        label="Show trade size"
        checked={data.showAmounts}
        disabled={update.isPending || (paused && !data.showAmounts)}
        onChange={(next) =>
          void send(
            { showAmounts: next },
            next ? 'Trade sizes are shown on shared trades.' : 'Trade sizes are hidden, on past trades too.',
          )
        }
        hint="Adds the dollar amount to every trade you share, including ones already on the feed."
      />
    </section>
  )
}
