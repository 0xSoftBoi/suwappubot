import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { CreateDCAParams, DCAConfig, DCAFrequency } from '../../types/api'
import {
  describeInterval,
  formatPlanAmount,
  formatPlanDate,
  isPlanAmount,
  newPlanKey,
  planDate,
  planTotal,
} from '../../lib/dcaPlan'
import { TerminalButton, TerminalInset, TerminalKeyValueRow } from '../foundation'

interface Props {
  config: DCAConfig
  // Rejects when the plan was not created; the review step then stays open.
  onSubmit: (data: CreateDCAParams) => Promise<unknown>
  // Called when a review opens, so an old error does not show on a new plan.
  onReview?: () => void
  isLoading: boolean
  error?: string | null
}

const frequencyLabels: Record<DCAFrequency, string> = {
  hourly: 'Hourly',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: '30 days',
}

const labelClass = 'terminal-theme-caption text-[10px] uppercase text-terminal-text-muted'
const fieldClass = 'terminal-input mt-0.5 min-h-[36px] w-full text-sm'

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

export function CreateDCAForm({ config, onSubmit, onReview, isLoading, error }: Props) {
  const id = useId()
  const { chains, frequencies, limits, walletAddress } = config
  const [chainId, setChainId] = useState(chains[0]?.id ?? '')
  const [fromChoice, setFromChoice] = useState('USDC')
  const [toChoice, setToChoice] = useState('ETH')
  const [amount, setAmount] = useState('')
  const [count, setCount] = useState('7')
  const [frequency, setFrequency] = useState<DCAFrequency>('daily')
  // Set while reviewing.
  const [review, setReview] = useState<{ params: CreateDCAParams; startedAt: number } | null>(null)
  // A request that timed out may have started the plan. The same plan therefore
  // keeps its key until it succeeds, even if the review was closed in between.
  const lastKey = useRef<{ plan: string; key: string } | null>(null)
  const reviewRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (review) reviewRef.current?.focus()
  }, [review])

  const chain = chains.find((c) => c.id === chainId) ?? chains[0]
  if (!chain) return null
  // Keep the choice when the new chain has the token; otherwise use its first.
  const fromToken = chain.fundingTokens.includes(fromChoice) ? fromChoice : (chain.fundingTokens[0] ?? '')
  const toToken = chain.tokens.some((t) => t.symbol === toChoice)
    ? toChoice
    : (chain.tokens[0]?.symbol ?? '')

  const buys = /^\d+$/.test(count.trim()) ? Number(count) : NaN
  const intervalHours = frequencies.find((f) => f.id === frequency)?.intervalHours ?? 24
  const total = planTotal(amount, buys)

  let problem: string | null = null
  if (amount.trim() && !isPlanAmount(amount)) {
    problem = 'Enter the amount as a number, like 25 or 25.50.'
  } else if (
    amount.trim() &&
    (Number(amount) < Number(limits.minPerBuy) || Number(amount) > Number(limits.maxPerBuy))
  ) {
    problem = `Each buy must be between ${limits.minPerBuy} and ${formatPlanAmount(limits.maxPerBuy, fromToken)}.`
  } else if (!(buys >= limits.minBuys && buys <= limits.maxBuys)) {
    problem = `Choose between ${limits.minBuys} and ${limits.maxBuys} buys.`
  } else if (total !== null && Number(total) > Number(limits.maxTotal)) {
    problem = `One plan can spend at most ${formatPlanAmount(limits.maxTotal, fromToken)}.`
  }
  const ready = !problem && total !== null && isPlanAmount(amount) && !!fromToken && !!toToken

  const openReview = (e: FormEvent) => {
    e.preventDefault()
    if (!ready) return
    const plan = {
      chain: chain.id,
      fromToken,
      toToken,
      amountPerOrder: amount.trim(),
      frequency,
      numberOfOrders: buys,
    }
    const fingerprint = JSON.stringify(plan)
    if (lastKey.current?.plan !== fingerprint) {
      lastKey.current = { plan: fingerprint, key: newPlanKey() }
    }
    onReview?.()
    setReview({
      startedAt: Date.now(),
      params: { ...plan, idempotencyKey: lastKey.current.key },
    })
  }

  const confirm = async () => {
    if (!review || isLoading) return
    try {
      await onSubmit(review.params)
      lastKey.current = null
      setReview(null)
      setAmount('')
    } catch {
      // The parent shows the error; the review stays open for a retry.
    }
  }

  if (review) {
    const { params, startedAt } = review
    const spend = formatPlanAmount(params.amountPerOrder, params.fromToken)
    const planned = formatPlanAmount(
      planTotal(params.amountPerOrder, params.numberOfOrders),
      params.fromToken,
    )
    return (
      <TerminalInset className="grid gap-3">
        <h4
          ref={reviewRef}
          tabIndex={-1}
          className="text-sm font-semibold text-terminal-text outline-none"
        >
          Review your plan
        </h4>
        <div>
          <TerminalKeyValueRow label="Buy" value={`${params.toToken} on ${chain.name}`} />
          <TerminalKeyValueRow label="Each buy" value={spend} />
          <TerminalKeyValueRow label="How often" value={describeInterval(intervalHours)} />
          <TerminalKeyValueRow label="First buy" value="Right after you start" />
          <TerminalKeyValueRow
            label="Last buy"
            value={`About ${formatPlanDate(planDate(startedAt, intervalHours, params.numberOfOrders - 1))}`}
          />
          <TerminalKeyValueRow label="Total" value={`${planned} in ${params.numberOfOrders} buys`} />
          {walletAddress && (
            <TerminalKeyValueRow label="Paid from" value={shortAddress(walletAddress)} />
          )}
        </div>
        <p className="rounded-[var(--terminal-radius-card)] border border-terminal-warn/40 bg-terminal-warn/10 px-3 py-2 text-[12px] leading-[1.5] text-terminal-text">
          This plan spends automatically. Suwappu will take {spend} from your Suwappu wallet for each
          buy without asking you again, up to {planned}, plus network fees
          {chain.nativeToken ? ` in ${chain.nativeToken}` : ''}. You can pause or cancel at any time.
        </p>
        {error && (
          <p role="alert" className="text-[12px] text-bear">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <TerminalButton
            type="button"
            variant="secondary"
            onClick={() => setReview(null)}
            disabled={isLoading}
            className="min-h-[40px] flex-1"
          >
            Back
          </TerminalButton>
          <TerminalButton
            type="button"
            onClick={() => void confirm()}
            disabled={isLoading}
            className="min-h-[40px] flex-1"
          >
            {isLoading ? 'Starting…' : 'Start automatic buys'}
          </TerminalButton>
        </div>
      </TerminalInset>
    )
  }

  return (
    <form onSubmit={openReview} className="grid gap-3">
      <div className="flex flex-wrap gap-2">
        <div className="min-w-[110px] flex-1">
          <label htmlFor={`${id}-chain`} className={labelClass}>Chain</label>
          <select
            id={`${id}-chain`}
            value={chain.id}
            onChange={(e) => setChainId(e.target.value)}
            className={fieldClass}
          >
            {chains.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div className="min-w-[90px] flex-1">
          <label htmlFor={`${id}-from`} className={labelClass}>Pay with</label>
          <select
            id={`${id}-from`}
            value={fromToken}
            onChange={(e) => setFromChoice(e.target.value)}
            className={fieldClass}
          >
            {chain.fundingTokens.map((symbol) => (
              <option key={symbol} value={symbol}>{symbol}</option>
            ))}
          </select>
        </div>
        <div className="min-w-[90px] flex-1">
          <label htmlFor={`${id}-to`} className={labelClass}>Buy</label>
          <select
            id={`${id}-to`}
            value={toToken}
            onChange={(e) => setToChoice(e.target.value)}
            className={fieldClass}
          >
            {chain.tokens.map((t) => (
              <option key={t.symbol} value={t.symbol}>{t.symbol}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <div className="min-w-[120px] flex-[2]">
          <label htmlFor={`${id}-amount`} className={labelClass}>Amount per buy ({fromToken})</label>
          <input
            id={`${id}-amount`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="25"
            aria-describedby={`${id}-preview`}
            className={fieldClass}
          />
        </div>
        <div className="min-w-[80px] flex-1">
          <label htmlFor={`${id}-count`} className={labelClass}>Number of buys</label>
          <input
            id={`${id}-count`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={count}
            onChange={(e) => setCount(e.target.value)}
            aria-describedby={`${id}-preview`}
            className={fieldClass}
          />
        </div>
      </div>

      <fieldset>
        <legend className={labelClass}>Frequency</legend>
        <div className="mt-0.5 grid grid-cols-4 gap-1">
          {frequencies.map((f) => (
            <label
              key={f.id}
              className={`terminal-theme-control flex min-h-[36px] cursor-pointer items-center justify-center px-1 py-1.5 text-center text-[12px] transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-terminal-accent ${
                frequency === f.id
                  ? 'terminal-theme-control-active text-terminal-text'
                  : 'text-terminal-text-muted hover:text-terminal-text'
              }`}
            >
              <input
                type="radio"
                name={`${id}-frequency`}
                value={f.id}
                checked={frequency === f.id}
                onChange={() => setFrequency(f.id)}
                className="sr-only"
              />
              {frequencyLabels[f.id]}
            </label>
          ))}
        </div>
      </fieldset>

      <div id={`${id}-preview`} aria-live="polite" className="text-[12px] leading-[1.6]">
        {problem ? (
          <p className="text-terminal-warn">{problem}</p>
        ) : ready ? (
          <>
            <p className="tnum text-terminal-text">
              {buys} buys of {formatPlanAmount(amount.trim(), fromToken)} ={' '}
              {formatPlanAmount(total, fromToken)} in total
            </p>
            <p className="tnum text-terminal-text-muted">
              First now, second about {formatPlanDate(planDate(Date.now(), intervalHours, 1))}
              {buys > 2 &&
                `, last about ${formatPlanDate(planDate(Date.now(), intervalHours, buys - 1))}`}
            </p>
          </>
        ) : (
          <p className="text-terminal-text-muted">Enter an amount to see the schedule.</p>
        )}
      </div>

      <TerminalButton type="submit" disabled={!ready} className="min-h-[40px] w-full">
        Review plan
      </TerminalButton>
      <p className="text-[11px] leading-[1.5] text-terminal-text-muted">
        Each buy uses the market price at that moment. If one fails, for example because the balance
        is too low, it is tried again until it goes through or you stop the plan.
      </p>
    </form>
  )
}
