import { useEffect, useRef, type ReactNode } from 'react'
import {
  TerminalButton,
  TerminalInset,
  TerminalKeyValueRow,
  TerminalStatusPill,
} from '../foundation'
import { CopyButton, TxLink } from '../bridge/BridgeTransferCard'
import { chainLabel, formatDuration } from '../bridge/custody'
import { useSecondsClock, useSwapTracker } from '../../hooks/useSwapTracker'
import {
  dismissSwapTracker,
  minimizeSwapTracker,
  openSwapTracker,
  type SwapIntent,
} from '../../lib/swapTracker'
import type { SwapOutcome, SwapStep, SwapStepState } from './swapProgress'

interface Props {
  /** Go back to a fresh quote. The intent is null after a reload. */
  onRetry: (intent: SwapIntent | null) => void
  /** The swap panel's own wording for an execution error. */
  describeError: (err: unknown) => string
}

const PILL: Record<SwapOutcome, { label: string; tone: 'neutral' | 'warm' | 'accent' }> = {
  loading: { label: 'Loading', tone: 'neutral' },
  preparing: { label: 'Not sent yet', tone: 'neutral' },
  pending: { label: 'In progress', tone: 'neutral' },
  checking: { label: 'Still checking', tone: 'warm' },
  unanswered: { label: 'Unclear', tone: 'warm' },
  untracked: { label: 'Not tracked', tone: 'warm' },
  unsettled: { label: 'Needs attention', tone: 'warm' },
  completed: { label: 'Completed', tone: 'accent' },
  sent: { label: 'Sent', tone: 'accent' },
  failed: { label: 'Failed', tone: 'warm' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  'not-sent': { label: 'Not sent', tone: 'neutral' },
}

const STEP_MARK: Record<SwapStepState, { glyph: string; word: string; className: string }> = {
  done: { glyph: '✓', word: 'Done', className: 'border-terminal-accent text-terminal-accent' },
  active: {
    glyph: '•',
    word: 'In progress',
    className: 'border-terminal-accent text-terminal-accent motion-safe:animate-pulse',
  },
  todo: {
    glyph: '',
    word: 'Not started',
    className: 'border-terminal-border text-terminal-text-muted',
  },
  failed: { glyph: '✕', word: 'Failed', className: 'border-bear/50 text-bear' },
  unknown: {
    glyph: '?',
    word: 'Not known',
    className: 'border-terminal-warn/50 text-terminal-warn',
  },
}

/** Still moving: the clock runs, and closing leaves the chip behind. */
const IN_PROGRESS = new Set<SwapOutcome>(['loading', 'preparing', 'pending', 'checking'])

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600)
    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
  return formatDuration(seconds)
}

/** Seconds after which a swap is slower than it should be. */
function expectedWithin(crossChain: boolean, estimate: number | null): number {
  const doubled = (estimate ?? 0) * 2
  return crossChain ? Math.max(doubled, 10 * 60) : Math.max(doubled, 2 * 60)
}

/**
 * Follows the swap that was just submitted, right where the button was tapped.
 *
 * Submission is never presented as settlement: each step is only marked done
 * when the wallet, the chain or our server reported it.
 */
export function SwapTracker({ onRetry, describeError }: Props) {
  const { progress, live, server, open, run, offline, signedOut } = useSwapTracker(describeError)
  const running = progress !== null && IN_PROGRESS.has(progress.outcome)
  const now = useSecondsClock(running)

  const card = useRef<HTMLDivElement>(null)
  const chip = useRef<HTMLButtonElement>(null)
  const moveFocus = useRef(false)
  useEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    ;(open ? card.current : chip.current)?.focus()
  }, [open])

  // Bring a new swap into view; the panel is taller than a phone screen.
  const isOpen = open && progress !== null
  useEffect(() => {
    if (isOpen && run > 0) card.current?.scrollIntoView({ block: 'nearest' })
  }, [isOpen, run])

  const startedAt = server ? Date.parse(server.createdAt) : (live?.startedAt ?? NaN)
  const elapsedMs = now - startedAt
  const crossChain = server
    ? server.fromChain !== server.toChain
    : live
      ? live.intent.fromToken.chain !== live.intent.toToken.chain
      : false
  const overdue =
    running &&
    progress.outcome !== 'preparing' &&
    elapsedMs / 1000 > expectedWithin(crossChain, live?.intent.estimatedSeconds ?? null)

  const announcement = progress
    ? `${progress.title}. ${progress.detail}${overdue ? ' This is taking longer than expected.' : ''}`
    : ''

  let body: ReactNode = null
  if (progress && !open) {
    body = (
      <button
        ref={chip}
        type="button"
        onClick={() => {
          moveFocus.current = true
          openSwapTracker()
        }}
        className="terminal-mobile-touch terminal-theme-pill inline-flex max-w-full items-center gap-2 self-start border border-terminal-border bg-terminal-bg-secondary px-3 py-1.5 text-[12px] font-medium text-terminal-text transition-colors hover:border-terminal-border-active focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-accent"
      >
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full bg-terminal-accent ${
            running ? 'motion-safe:animate-pulse' : ''
          }`}
        />
        <span className="truncate">{running ? 'Swap in progress' : progress.title}</span>
        <span className="shrink-0 text-terminal-text-secondary">View</span>
      </button>
    )
  } else if (progress) {
    const fromSymbol = server?.fromToken ?? live?.intent.fromToken.symbol
    const toSymbol = server?.toToken ?? live?.intent.toToken.symbol
    const fromAmount = server?.fromAmount ?? live?.intent.amount ?? '—'
    const quoted = server?.toAmount ?? live?.intent.quotedAmount
    const fromChain = server?.fromChain ?? live?.intent.fromToken.chain
    const toChain = server?.toChain ?? live?.intent.toToken.chain
    const tookMs = server?.completedAt ? Date.parse(server.completedAt) - startedAt : NaN

    body = (
      <TerminalInset>
        <div
          ref={card}
          tabIndex={-1}
          role="group"
          aria-label="Swap progress"
          className="space-y-3 outline-none"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              {fromSymbol && toSymbol ? (
                <div className="break-words text-[13px] font-semibold text-terminal-text">
                  <span className="tnum">{fromAmount}</span> {fromSymbol} → {toSymbol}
                </div>
              ) : null}
              {fromChain && toChain ? (
                <div className="mt-0.5 text-[11px] text-terminal-text-secondary">
                  {crossChain
                    ? `${chainLabel(fromChain)} → ${chainLabel(toChain)}`
                    : chainLabel(fromChain)}
                </div>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <TerminalStatusPill tone={PILL[progress.outcome].tone}>
                {PILL[progress.outcome].label}
              </TerminalStatusPill>
              <button
                type="button"
                onClick={() => {
                  if (running) {
                    moveFocus.current = true
                    minimizeSwapTracker()
                  } else {
                    dismissSwapTracker()
                  }
                }}
                aria-label={running ? 'Minimize swap progress' : 'Close swap progress'}
                title={running ? 'Minimize' : 'Close'}
                className="terminal-mobile-touch-square inline-flex h-7 w-7 items-center justify-center text-[15px] leading-none text-terminal-text-secondary hover:text-terminal-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-terminal-accent"
              >
                {running ? '–' : '×'}
              </button>
            </div>
          </div>

          <div>
            <div className="text-[14px] font-semibold text-terminal-text">{progress.title}</div>
            <p
              className={`mt-0.5 break-words text-[12px] leading-[1.5] ${
                progress.outcome === 'failed' ? 'text-bear' : 'text-terminal-text-secondary'
              }`}
            >
              {progress.detail}
            </p>
          </div>

          {progress.steps.length > 0 ? (
            <ol className="space-y-2" role="list">
              {progress.steps.map((step) => (
                <StepRow key={step.key} step={step} />
              ))}
            </ol>
          ) : null}

          <div className="space-y-1">
            {running && Number.isFinite(startedAt) ? (
              <TerminalKeyValueRow label="Elapsed" value={formatElapsed(elapsedMs)} />
            ) : null}
            {Number.isFinite(tookMs) ? (
              <TerminalKeyValueRow label="Took about" value={formatElapsed(tookMs)} />
            ) : null}
            {progress.outcome === 'completed' || progress.outcome === 'sent' ? (
              <TerminalKeyValueRow
                label="Received"
                value={server?.receivedAmount ? `${server.receivedAmount} ${toSymbol}` : '—'}
              />
            ) : null}
            {quoted ? (
              <TerminalKeyValueRow label="Quoted" value={`~${quoted} ${toSymbol ?? ''}`} />
            ) : null}
          </div>

          {overdue ? (
            <p className="text-[12px] leading-[1.5] text-terminal-warn">
              This is taking longer than expected. Don’t send it again while it is open.
              {live?.intent.custody === 'managed'
                ? ''
                : ' If you sped it up or cancelled it in your wallet, this transaction hash won’t confirm.'}
            </p>
          ) : null}
          {signedOut ? (
            <p className="text-[12px] leading-[1.5] text-terminal-warn">
              Your session expired. Sign in again to keep following this swap.
            </p>
          ) : offline && running ? (
            <p className="text-[12px] leading-[1.5] text-terminal-warn">
              Can’t reach Suwappu right now, so this may be out of date. Retrying.
            </p>
          ) : null}

          {progress.canRetry || overdue ? (
            <div className="flex flex-wrap gap-2">
              {progress.canRetry ? (
                <TerminalButton
                  type="button"
                  className="terminal-mobile-touch"
                  onClick={() => {
                    const intent = live?.intent ?? null
                    dismissSwapTracker()
                    onRetry(intent)
                  }}
                >
                  Get a fresh quote
                </TerminalButton>
              ) : null}
              {overdue ? (
                <TerminalButton
                  type="button"
                  variant="ghost"
                  className="terminal-mobile-touch"
                  onClick={dismissSwapTracker}
                >
                  Stop following
                </TerminalButton>
              ) : null}
            </div>
          ) : null}
        </div>
      </TerminalInset>
    )
  }

  return (
    <>
      {/* Mounted before there is anything to say, so the first change is read
          out. The clock stays outside it, or it would speak every second. */}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </p>
      {body}
    </>
  )
}

function StepRow({ step }: { step: SwapStep }) {
  const mark = STEP_MARK[step.state]
  return (
    <li
      className="flex items-start gap-2.5"
      aria-current={step.state === 'active' ? 'step' : undefined}
    >
      <span
        aria-hidden="true"
        className={`mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border text-[10px] font-bold leading-none ${mark.className}`}
      >
        {mark.glyph}
      </span>
      <div className="min-w-0 flex-1">
        <div
          className={`text-[12px] leading-[18px] ${
            step.state === 'todo' ? 'text-terminal-text-muted' : 'text-terminal-text'
          }`}
        >
          {step.label}
          <span className="sr-only">: {mark.word}</span>
        </div>
        {step.note ? (
          <div className="text-[11px] text-terminal-text-secondary">{step.note}</div>
        ) : null}
        {step.tx ? (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <TxLink label={step.tx.label} chain={step.tx.chain} txHash={step.tx.hash} />
            <CopyButton value={step.tx.hash} label={`${step.tx.label} hash`} />
          </div>
        ) : null}
      </div>
    </li>
  )
}
