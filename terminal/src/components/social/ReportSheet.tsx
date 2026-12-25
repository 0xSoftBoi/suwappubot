import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import { useReturnFocus } from '../../hooks/useReturnFocus'
import { errorMessage, type SocialCard } from '../../lib/socialApi'
import { socialSafetyApi, type ReportReason } from '../../lib/socialSafetyApi'
import { describeCard } from './format'
import { SocialSheet } from './SocialSheet'

const REASONS: { id: ReportReason; label: string; hint?: string }[] = [
  { id: 'scam', label: 'Scam', hint: 'A scam link, a fake giveaway or a wallet drainer' },
  { id: 'impersonation', label: 'Pretending to be someone else' },
  {
    id: 'market_manipulation',
    label: 'Moving a price on purpose',
    hint: 'Organised buying or selling, trading with themselves, false claims',
  },
  { id: 'abusive_content', label: 'Abusive or hateful' },
  { id: 'undisclosed_promotion', label: 'Paid promotion that is not disclosed' },
  { id: 'spam', label: 'Spam' },
  { id: 'threat_or_illegal', label: 'A threat or something illegal' },
  { id: 'other', label: 'Something else' },
]

export const REASON_LABELS = Object.fromEntries(
  REASONS.map(({ id, label }) => [id, label]),
) as Record<ReportReason, string>

const MAX_DETAILS = 1000

function Choice({
  name,
  label,
  hint,
  checked,
  onChange,
}: {
  name: string
  label: string
  hint?: string
  checked: boolean
  onChange: () => void
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-1 hover:bg-terminal-bg-tertiary">
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onChange}
        className="h-4 w-4 shrink-0 accent-sakura-500"
      />
      <span className="min-w-0 py-1.5">
        <span className="block break-words text-[13px] text-terminal-text">{label}</span>
        {hint && <span className="block text-xs text-terminal-text-secondary">{hint}</span>}
      </span>
    </label>
  )
}

/** Report one trade, or the trader who made it. */
export function ReportSheet({
  card,
  compact,
  returnFocus,
  onBlock,
  onClose,
}: {
  card: SocialCard
  compact: boolean
  returnFocus: () => HTMLElement | null | undefined
  /** Offered afterwards. Left out when there is nobody to block. */
  onBlock?: () => void
  onClose: () => void
}) {
  const id = useId()
  const { actor } = card
  const [aboutTrader, setAboutTrader] = useState(false)
  const [reason, setReason] = useState<ReportReason | null>(null)
  const [details, setDetails] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const done = useRef<HTMLHeadingElement>(null)
  const open = useRef(true)
  useReturnFocus(returnFocus)
  useEffect(() => {
    open.current = true
    return () => void (open.current = false)
  }, [])
  useEffect(() => {
    if (sent) done.current?.focus()
  }, [sent])

  const send = async (event: FormEvent) => {
    event.preventDefault()
    if (sending) return
    if (!reason) {
      setError('Choose what is wrong first.')
      return
    }
    setError(null)
    setSending(true)
    try {
      await socialSafetyApi.report({
        ...(aboutTrader && actor ? { traderId: actor.traderId } : { eventId: card.rootId }),
        reason,
        ...(details.trim() ? { details: details.trim() } : {}),
      })
      if (open.current) setSent(true)
      else toast.success('Report sent')
    } catch (cause) {
      const text = errorMessage(cause, "Couldn't send the report. Try again.")
      if (open.current) setError(text)
      else toast.error(text)
    } finally {
      setSending(false)
    }
  }

  if (sent) {
    return (
      <SocialSheet title="Report" compact={compact} onClose={onClose}>
        <div className="space-y-3 px-4 py-4">
          <h3 ref={done} tabIndex={-1} className="text-sm font-semibold text-terminal-text outline-none">
            Report sent
          </h3>
          <p className="text-xs leading-relaxed text-terminal-text-secondary">
            It&apos;s in our review queue. {actor ? `${actor.name} isn't told about it. ` : ''}You can see
            whether it&apos;s still open under Your reports in the feed&apos;s settings. We don&apos;t share
            what was decided.
          </p>
          <div className="flex flex-wrap gap-2">
            {actor && onBlock && (
              <button
                type="button"
                onClick={onBlock}
                className="terminal-button-secondary min-h-11 min-w-0 flex-1 truncate text-xs"
              >
                Block {actor.name}
              </button>
            )}
            <button type="button" onClick={onClose} className="terminal-button min-h-11 flex-1 text-xs">
              Done
            </button>
          </div>
        </div>
      </SocialSheet>
    )
  }

  return (
    <SocialSheet title="Report" compact={compact} onClose={onClose}>
      <form onSubmit={(event) => void send(event)} className="space-y-4 px-4 py-3">
        {actor ? (
          <fieldset>
            <legend className="text-sm font-medium text-terminal-text">What are you reporting?</legend>
            <Choice
              name={`${id}-target`}
              label="This trade"
              hint={describeCard(card)}
              checked={!aboutTrader}
              onChange={() => setAboutTrader(false)}
            />
            <Choice
              name={`${id}-target`}
              label={actor.name}
              hint="Their name or what they do across trades"
              checked={aboutTrader}
              onChange={() => setAboutTrader(true)}
            />
          </fieldset>
        ) : (
          <p className="text-xs text-terminal-text-secondary">{describeCard(card)}</p>
        )}

        <fieldset aria-describedby={error ? `${id}-error` : undefined}>
          <legend className="text-sm font-medium text-terminal-text">What&apos;s wrong?</legend>
          {REASONS.map((entry) => (
            <Choice
              key={entry.id}
              name={`${id}-reason`}
              label={entry.label}
              hint={entry.hint}
              checked={reason === entry.id}
              onChange={() => {
                setReason(entry.id)
                setError(null)
              }}
            />
          ))}
        </fieldset>

        <div>
          <label htmlFor={`${id}-details`} className="text-sm font-medium text-terminal-text">
            Details <span className="font-normal text-terminal-text-secondary">(optional)</span>
          </label>
          <textarea
            id={`${id}-details`}
            value={details}
            maxLength={MAX_DETAILS}
            rows={3}
            aria-describedby={`${id}-details-hint`}
            onChange={(event) => setDetails(event.target.value)}
            className="terminal-input mt-1.5 block w-full resize-y text-sm"
          />
          <p id={`${id}-details-hint`} className="mt-1 text-xs text-terminal-text-secondary">
            Say what you saw. Leave out passwords, recovery phrases and other people&apos;s private
            details.
            {details.length > MAX_DETAILS - 200 && (
              <span className="tnum"> {MAX_DETAILS - details.length} characters left.</span>
            )}
          </p>
        </div>

        {error && (
          <p id={`${id}-error`} role="alert" className="text-xs text-bear">
            {error}
          </p>
        )}
        {/* Never disabled: it is the last stop of the sheet's focus loop. */}
        <button
          type="submit"
          aria-disabled={sending || undefined}
          className="terminal-button min-h-11 w-full text-xs"
        >
          {sending ? 'Sending' : 'Send report'}
        </button>
      </form>
    </SocialSheet>
  )
}
