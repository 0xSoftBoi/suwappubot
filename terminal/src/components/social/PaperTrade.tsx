import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import toast from 'react-hot-toast'
import { usePaperAccount, usePaperFill, usePaperPreview } from '../../hooks/useSocialPaper'
import {
  isPassing,
  isUnread,
  newIdempotencyKey,
  paperProblem,
  paperResult,
  paperUnits,
  paperUsd,
  parseUsd,
  resultTone,
  tokenLabel,
  type PaperFill,
  type PaperPreview,
  type PaperProblem,
  type PaperSide,
  type PaperSize,
} from '../../lib/socialPaper'
import { chainLabel } from './format'
import { PaperAlert, PaperAmounts, PaperCosts, Row } from './PaperParts'
import { RiskChip } from './RiskChip'

/** What to paper trade: a card's trade, or a token already held. */
export interface PaperTarget {
  eventId?: string
  chain: string
  token: string
  side: PaperSide
}

const BUY_PRESETS = ['50', '100', '500', '1000']
const SELL_PRESETS = [25, 50, 75, 100]

/** A preview with the one key that every attempt to fill it uses. */
interface Shown {
  preview: PaperPreview
  key: string
  until: number
}

export function PaperTrade({
  target,
  onAccount,
  onClose,
}: {
  target: PaperTarget
  onAccount: () => void
  onClose: () => void
}) {
  const token = tokenLabel(target.token)
  const [side, setSide] = useState(target.side)
  const [amount, setAmount] = useState('')
  const [percent, setPercent] = useState<number | null>(null)
  const [shown, setShown] = useState<Shown | null>(null)
  const [fill, setFill] = useState<PaperFill | null>(null)
  const [problem, setProblem] = useState<PaperProblem | null>(null)
  // The warnings that were accepted. Others that turn up later are asked about again.
  const [accepted, setAccepted] = useState<string | null>(null)
  const askPrice = usePaperPreview(target)
  const place = usePaperFill()
  // An answer got lost, so the last tap may have worked. Only repeating it can tell.
  const [unsure, setUnsure] = useState(false)
  // Two taps in a row reach the handlers before the buttons are redrawn.
  const busy = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const step = fill ? 'done' : shown ? 'review' : 'form'
  const heading = useRef<HTMLHeadingElement>(null)
  const firstStep = useRef(step)
  useEffect(() => {
    // The sheet takes focus itself when it opens. Later steps replace what had it.
    if (firstStep.current === step) return
    firstStep.current = step
    heading.current?.focus()
  }, [step])

  const getPrice = async (size: PaperSize) => {
    if (busy.current) return
    busy.current = true
    setProblem(null)
    const market = target.eventId
      ? { eventId: target.eventId }
      : { chain: target.chain, token: target.token }
    try {
      const preview = await askPrice.mutateAsync({ ...market, side, ...size })
      setShown({
        preview,
        key: newIdempotencyKey(),
        until: Date.now() + preview.expiresInSeconds * 1000,
      })
    } catch (error) {
      setProblem(paperProblem(error, "Couldn't get a price. Try again."))
    } finally {
      busy.current = false
    }
  }

  const confirm = async () => {
    if (!shown || busy.current) return
    busy.current = true
    setProblem(null)
    const { preview, key } = shown
    try {
      const result = await place.mutateAsync({
        previewId: preview.previewId,
        idempotencyKey: key,
        acknowledgeRisk: preview.requiresAcknowledgement,
      })
      setFill(result)
      if (!mounted.current) toast(`Paper ${side} of ${token} done. No real money moved.`)
    } catch (error) {
      const refused = paperProblem(error, "We couldn't tell whether this went through.")
      setProblem(refused)
      if (!refused.sure) setUnsure(true)
      else if (!isUnread(refused)) setUnsure(false)
    } finally {
      busy.current = false
    }
  }

  const size = (): PaperSize | null => {
    if (side === 'sell' && percent !== null) return { percent }
    const amountUsd = parseUsd(amount)
    return amountUsd ? { amountUsd } : null
  }

  if (fill) {
    return (
      <PaperDone
        heading={heading}
        fill={fill}
        repriced={shown?.preview.units !== fill.units || shown?.preview.amountUsd !== fill.amountUsd}
        onAccount={onAccount}
        onClose={onClose}
      />
    )
  }

  if (shown) {
    return (
      <PaperReview
        heading={heading}
        shown={shown}
        problem={problem}
        unsure={unsure}
        accepted={accepted}
        onAccept={setAccepted}
        pricing={askPrice.isPending}
        placing={place.isPending}
        onConfirm={() => void confirm()}
        onReprice={() => {
          const same = size()
          if (same) void getPrice(same)
        }}
        onBack={() => {
          setShown(null)
          setProblem(null)
        }}
        onAccount={onAccount}
      />
    )
  }

  return (
    <PaperForm
      heading={heading}
      target={target}
      side={side}
      amount={amount}
      percent={percent}
      problem={problem}
      pending={askPrice.isPending}
      valid={size() !== null}
      onSide={(next) => {
        setSide(next)
        setPercent(null)
        setProblem(null)
      }}
      onAmount={(next) => {
        setAmount(next)
        setPercent(null)
        setProblem(null)
      }}
      onPercent={(next) => {
        setPercent(next)
        setAmount('')
        setProblem(null)
      }}
      onSubmit={() => {
        const chosen = size()
        if (chosen) void getPrice(chosen)
      }}
      onAccount={onAccount}
    />
  )
}

type HeadingRef = React.RefObject<HTMLHeadingElement>

function Heading({ at, children }: { at: HeadingRef; children: ReactNode }) {
  return (
    <h3 ref={at} tabIndex={-1} className="text-sm font-semibold text-terminal-text outline-none">
      {children}
    </h3>
  )
}

const choice = (on: boolean) =>
  `min-h-11 rounded-lg border px-2 text-[13px] font-medium transition-colors disabled:opacity-50 ${
    on
      ? 'border-sakura-500 bg-sakura-500/10 text-terminal-text'
      : 'border-terminal-border text-terminal-text-secondary hover:text-terminal-text'
  }`

function PaperForm({
  heading,
  target,
  side,
  amount,
  percent,
  problem,
  pending,
  valid,
  onSide,
  onAmount,
  onPercent,
  onSubmit,
  onAccount,
}: {
  heading: HeadingRef
  target: PaperTarget
  side: PaperSide
  amount: string
  percent: number | null
  problem: PaperProblem | null
  pending: boolean
  valid: boolean
  onSide: (side: PaperSide) => void
  onAmount: (amount: string) => void
  onPercent: (percent: number) => void
  onSubmit: () => void
  onAccount: () => void
}) {
  const id = useId()
  const [tried, setTried] = useState(false)
  const token = tokenLabel(target.token)
  const { data: account } = usePaperAccount()
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const held = account?.positions.find(
    ({ market }) => same(market.chain, target.chain) && same(market.token, target.token),
  )
  const empty = !amount.trim() && percent === null
  const wrong = !valid && (tried || !empty)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    setTried(true)
    if (valid && !pending) onSubmit()
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-3 px-4 py-3">
      <Heading at={heading}>
        {token} on {chainLabel(target.chain)}
      </Heading>

      <div role="group" aria-label="Paper buy or paper sell" className="grid grid-cols-2 gap-2">
        {(['buy', 'sell'] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={side === option}
            disabled={pending}
            onClick={() => onSide(option)}
            className={choice(side === option)}
          >
            Paper {option}
          </button>
        ))}
      </div>

      {account && (
        <p className="text-xs text-terminal-text-secondary">
          {side === 'buy'
            ? `You have ${paperUsd(account.cashUsd)} in paper cash.`
            : held
              ? `You hold ${paperUnits(held.units)} ${token} on paper${
                  held.valueUsd === null ? ', with no current price.' : `, worth ${paperUsd(held.valueUsd)}.`
                }`
              : `You don't hold ${token} in your paper account yet.`}
        </p>
      )}

      <div>
        <label htmlFor={id} className="text-xs font-medium text-terminal-text">
          Amount in paper dollars
        </label>
        <input
          id={id}
          value={amount}
          inputMode="decimal"
          autoComplete="off"
          maxLength={20}
          readOnly={pending}
          placeholder={percent === null ? '0.00' : `${percent}% of what you hold`}
          aria-invalid={wrong || undefined}
          aria-describedby={`${id}-hint`}
          onChange={(event) => onAmount(event.target.value)}
          className="terminal-input tnum mt-1 min-h-11 w-full text-base"
        />
        <div role="group" aria-label="Quick amounts" className="mt-2 grid grid-cols-4 gap-2">
          {side === 'buy'
            ? BUY_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={amount === preset}
                  disabled={pending}
                  onClick={() => onAmount(preset)}
                  className={choice(amount === preset)}
                >
                  ${Number(preset).toLocaleString('en-US')}
                </button>
              ))
            : SELL_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={percent === preset}
                  aria-label={`${preset}% of what you hold`}
                  disabled={pending}
                  onClick={() => onPercent(preset)}
                  className={choice(percent === preset)}
                >
                  {preset}%
                </button>
              ))}
        </div>
        <p
          id={`${id}-hint`}
          role={wrong ? 'alert' : undefined}
          className={`mt-1.5 text-xs ${wrong ? 'text-bear' : 'text-terminal-text-secondary'}`}
        >
          {wrong
            ? empty
              ? 'Enter an amount first.'
              : 'Use a number above zero, like 250 or 99.50.'
            : 'You see the price and every cost before anything is placed.'}
        </p>
      </div>

      {problem && <PaperAlert>{problem.text}</PaperAlert>}

      <button type="submit" aria-disabled={pending || undefined} className="terminal-button min-h-11 w-full text-[13px]">
        {pending ? 'Getting a paper price' : 'See paper price'}
      </button>
      <AccountLink onClick={onAccount} />
    </form>
  )
}

function AccountLink({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="min-h-11 w-full text-xs font-medium text-sakura-400">
      Open paper account
    </button>
  )
}

function useSecondsLeft({ until, preview }: Shown): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [])
  // A new price can arrive between two ticks.
  return Math.min(preview.expiresInSeconds, Math.max(0, Math.ceil((until - now) / 1000)))
}

function PaperReview({
  heading,
  shown,
  problem,
  unsure,
  accepted,
  onAccept,
  pricing,
  placing,
  onConfirm,
  onReprice,
  onBack,
  onAccount,
}: {
  heading: HeadingRef
  shown: Shown
  problem: PaperProblem | null
  unsure: boolean
  accepted: string | null
  onAccept: (warnings: string | null) => void
  pricing: boolean
  placing: boolean
  onConfirm: () => void
  onReprice: () => void
  onBack: () => void
  onAccount: () => void
}) {
  const { preview } = shown
  const { side, risk } = preview
  const left = useSecondsLeft(shown)
  const token = tokenLabel(preview.market.token)
  const flags = risk.flags.filter((flag) => flag.level !== 'ok')
  const warnings = [risk.status, ...flags.map((flag) => flag.label)].join('\n')
  const confirmed = !preview.requiresAcknowledgement || accepted === warnings

  // The refusal is about this preview, so only a new one can go through.
  const spent = !!problem?.sure && !isPassing(problem)
  const expired = left === 0
  const working = pricing || placing
  // While unsure, nothing but the same tap may start, or there could be two trades.
  const blocked = working || !confirmed || (!unsure && (expired || spent))

  return (
    <div className="space-y-3 px-4 py-3">
      <Heading at={heading}>
        Paper {side} {token} on {chainLabel(preview.market.chain)}
      </Heading>

      <div className={pricing ? 'opacity-60' : ''} aria-busy={pricing || undefined}>
        <PaperAmounts trade={preview} />
        <div className="mt-2 border-t border-terminal-border pt-2">
          <PaperCosts trade={preview} />
        </div>
        <dl className="mt-2 border-t border-terminal-border pt-2 text-xs">
          <Row label="Paper cash afterwards">{paperUsd(preview.cashAfterUsd)}</Row>
        </dl>
      </div>

      <section
        aria-label="Token check"
        className={`rounded-lg border px-3 py-2 ${
          preview.requiresAcknowledgement ? 'border-bear/40 bg-bear-dim' : 'border-terminal-border'
        }`}
      >
        <RiskChip state={risk.status} />
        {flags.length > 0 && (
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-terminal-text">
            {flags.map((flag) => (
              <li key={flag.label}>{flag.label}</li>
            ))}
          </ul>
        )}
        {preview.requiresAcknowledgement && (
          <>
            {preview.acknowledgement && (
              <p className="mt-1 text-xs text-terminal-text">
                {preview.acknowledgement}. With real money you could lose everything you put in.
              </p>
            )}
            <label className="mt-1 flex min-h-11 cursor-pointer items-center gap-3 text-xs font-medium text-terminal-text">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={working}
                onChange={(event) => onAccept(event.target.checked ? warnings : null)}
                className="h-5 w-5 shrink-0 accent-sakura-500"
              />
              I&apos;ve seen these warnings
            </label>
          </>
        )}
      </section>

      {!unsure && (
        <p role="timer" className="tnum text-xs text-terminal-text-secondary">
          {pricing ? 'Getting a new price' : expired ? 'Price expired' : `Price good for ${left}s`}
        </p>
      )}
      <p role="status" className="sr-only">
        {expired && !unsure
          ? 'This price expired. Get a new price to go on.'
          : `${paperUnits(preview.units)} ${token} for ${paperUsd(preview.amountUsd)} paper`}
      </p>

      {problem && (
        <PaperAlert>
          {problem.text}
          {unsure && ' Try again. The same paper trade is never placed twice.'}
        </PaperAlert>
      )}

      <div className="grid gap-2">
        <button
          type="button"
          aria-disabled={blocked || undefined}
          onClick={() => !blocked && onConfirm()}
          className={`terminal-button min-h-11 w-full text-[13px] ${blocked ? 'cursor-not-allowed opacity-50' : ''}`}
        >
          {placing ? `Placing paper ${side}` : unsure ? 'Try again' : `Place paper ${side}`}
        </button>
        {!unsure && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={placing}
              onClick={onBack}
              className="terminal-button-secondary min-h-11 text-xs"
            >
              Change amount
            </button>
            <button
              type="button"
              aria-disabled={working || undefined}
              onClick={() => !working && onReprice()}
              className="terminal-button-secondary min-h-11 text-xs"
            >
              Get a new price
            </button>
          </div>
        )}
        {problem && <AccountLink onClick={onAccount} />}
      </div>
    </div>
  )
}

function PaperDone({
  heading,
  fill,
  repriced,
  onAccount,
  onClose,
}: {
  heading: HeadingRef
  fill: PaperFill
  repriced: boolean
  onAccount: () => void
  onClose: () => void
}) {
  return (
    <div className="space-y-3 px-4 py-3">
      <Heading at={heading}>
        Paper {fill.side} of {tokenLabel(fill.market.token)} done
      </Heading>
      <p role="status" className="text-xs leading-relaxed text-terminal-text-secondary">
        This was practice. No real money moved and nothing was sent to a blockchain.
        {repriced && ' The price was checked again when you confirmed, so the numbers changed a little.'}
      </p>
      <PaperAmounts trade={fill} done />
      <dl className="border-t border-terminal-border pt-2 text-sm">
        {fill.realizedPnlUsd !== null && (
          <Row label="Paper result">
            <span className={resultTone(fill.realizedPnlUsd)}>{paperResult(fill.realizedPnlUsd)}</span>
          </Row>
        )}
        <Row label="Paper cash now">{paperUsd(fill.cashAfterUsd)}</Row>
      </dl>
      <details className="border-t border-terminal-border">
        <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-terminal-text">
          Price and costs
        </summary>
        <PaperCosts trade={fill} />
      </details>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={onAccount} className="terminal-button-secondary min-h-11 text-xs">
          Open paper account
        </button>
        <button type="button" onClick={onClose} className="terminal-button min-h-11 text-xs">
          Done
        </button>
      </div>
    </div>
  )
}
