import { useEffect, useState, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import {
  snipeErrorText,
  useCreateSnipe,
  usePreviewSnipe,
  useUpdateSnipeConfig,
} from '../../hooks/useSnipe'
import { formatBalance, formatPct, truncateAddress } from '../../lib/intelFormat'
import type { SnipeConfig, SnipePreview } from '../../types/api'
import { TerminalButton, TerminalInset, TerminalTextField } from '../foundation'
import { formatSol, lamportsToSol } from './snipeFormat'

interface Review {
  preview: SnipePreview
  // Made once per review, so pressing Buy again after a lost answer returns the
  // same order instead of placing another.
  idempotencyKey: string
}

export function SnipeTicket({
  config,
  mint,
  onMintChange,
}: {
  config: SnipeConfig
  mint: string
  onMintChange: (mint: string) => void
}) {
  const { limits, settings } = config
  const [amount, setAmount] = useState(String(settings.quickAmounts[0]))
  const [slippage, setSlippage] = useState(String(settings.slippageBps / 100))
  const [tip, setTip] = useState(String(lamportsToSol(settings.tipLamports)))
  const [review, setReview] = useState<Review | null>(null)
  const preview = usePreviewSnipe()
  const save = useUpdateSnipeConfig()

  // Picking another token makes the open review describe the wrong trade.
  useEffect(() => setReview(null), [mint])

  const slippageBps = Math.round(Number(slippage) * 100)
  const tipLamports = Math.round(Number(tip) * 1_000_000_000)
  const numbersValid =
    Number(amount) > 0 && Number.isFinite(slippageBps) && Number.isFinite(tipLamports)

  const requestReview = () => {
    if (!mint.trim() || !numbersValid) return
    setReview(null)
    preview.mutate(
      { mint: mint.trim(), solAmount: amount.trim(), slippageBps, tipLamports },
      {
        onSuccess: (result) =>
          setReview({ preview: result, idempotencyKey: crypto.randomUUID() }),
      }
    )
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    requestReview()
  }

  const saveDefaults = () => {
    const picked = Number(amount)
    const quickAmounts = settings.quickAmounts.includes(picked)
      ? undefined
      : [...settings.quickAmounts, picked].sort((a, b) => a - b).slice(-6)
    save.mutate(
      { slippageBps, tipLamports, ...(quickAmounts ? { quickAmounts } : {}) },
      {
        onSuccess: () => toast.success('Defaults saved'),
        onError: (error) => toast.error(snipeErrorText(error, "Couldn't save your defaults")),
      }
    )
  }

  if (review) {
    return (
      <SnipeReview
        key={review.idempotencyKey}
        review={review}
        onBack={() => setReview(null)}
        onRefresh={requestReview}
      />
    )
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <div>
        <h3 className="text-[13px] font-semibold text-terminal-text">Buy a launch</h3>
        <p className="mt-0.5 text-[11px] leading-4 text-terminal-text-secondary">
          Most new tokens lose nearly all their value, many within minutes. Only spend SOL you can
          afford to lose.
        </p>
      </div>

      <TerminalTextField
        label="Token address"
        mono
        value={mint}
        onChange={(event) => onMintChange(event.target.value)}
        placeholder="Paste a Solana token address"
        autoComplete="off"
        spellCheck={false}
      />

      <div className="flex flex-col gap-1.5">
        <TerminalTextField
          label="Amount to spend"
          mono
          inputMode="decimal"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          suffix={<span className="text-[11px] text-terminal-text-muted">SOL</span>}
        />
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick amounts">
          {settings.quickAmounts.map((quick) => (
            <TerminalButton
              key={quick}
              type="button"
              variant="secondary"
              size="sm"
              className={`tnum min-h-9 ${Number(amount) === quick ? 'border-terminal-border-active' : ''}`}
              aria-pressed={Number(amount) === quick}
              onClick={() => setAmount(String(quick))}
            >
              {quick} SOL
            </TerminalButton>
          ))}
        </div>
        <p className="tnum text-[11px] text-terminal-text-muted">
          Up to {formatSol(limits.maxSolPerOrder)} per order. {formatSol(config.usedTodaySol)} of{' '}
          {formatSol(limits.maxSolPerDay)} used in the last 24 hours.
        </p>
      </div>

      <details className="text-[12px] text-terminal-text-secondary">
        <summary className="cursor-pointer py-1.5">
          Slippage {slippage || '—'}% · Jito tip {tip || '—'} SOL
        </summary>
        <div className="mt-1 grid grid-cols-2 gap-2">
          <TerminalTextField
            label="Slippage"
            mono
            inputMode="decimal"
            value={slippage}
            onChange={(event) => setSlippage(event.target.value)}
            suffix={<span className="text-[11px] text-terminal-text-muted">%</span>}
          />
          <TerminalTextField
            label="Jito tip"
            mono
            inputMode="decimal"
            value={tip}
            onChange={(event) => setTip(event.target.value)}
            suffix={<span className="text-[11px] text-terminal-text-muted">SOL</span>}
          />
        </div>
        <p className="mt-1.5 text-[11px] leading-4 text-terminal-text-muted">
          Slippage up to {limits.maxSlippageBps / 100}%. A tip of up to{' '}
          {formatSol(lamportsToSol(limits.maxTipLamports))} sends the buy privately through Jito, so
          bots can&apos;t trade around it. You pay it only if the buy goes through. Use 0 for a
          normal send.
        </p>
        <TerminalButton
          type="button"
          variant="secondary"
          size="sm"
          className="mt-2 min-h-9"
          onClick={saveDefaults}
          disabled={save.isPending || !numbersValid}
        >
          {save.isPending ? 'Saving…' : 'Save as my defaults'}
        </TerminalButton>
      </details>

      {preview.error && (
        <p role="alert" className="text-[12px] leading-[1.5] text-bear">
          {snipeErrorText(preview.error, "Couldn't check this token. Try again.")}
        </p>
      )}

      <TerminalButton
        type="submit"
        className="min-h-11"
        disabled={preview.isPending || !mint.trim() || !numbersValid}
      >
        {preview.isPending ? 'Checking the token…' : 'Review'}
      </TerminalButton>
    </form>
  )
}

function SnipeReview({
  review: { preview, idempotencyKey },
  onBack,
  onRefresh,
}: {
  review: Review
  onBack: () => void
  onRefresh: () => void
}) {
  const { safety, cost } = preview
  const [acknowledged, setAcknowledged] = useState(false)
  const [expired, setExpired] = useState(false)
  const create = useCreateSnipe()
  const name = preview.symbol || truncateAddress(preview.mint)

  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), preview.expiresInSeconds * 1000)
    return () => clearTimeout(timer)
  }, [preview.expiresInSeconds])

  // No status, or a 5xx (which the gateway also sends when it loses the server's
  // answer), means the order may exist.
  const errorStatus = (create.error as { status?: number } | null)?.status
  const answerLost = create.isError && (!errorStatus || errorStatus >= 500)
  const mustReviewAgain = (expired && !answerLost) || (create.isError && !answerLost)

  const confirm = () => {
    if (!preview.previewId) return
    create.mutate(
      { previewId: preview.previewId, idempotencyKey, acknowledgedRisk: acknowledged },
      {
        onSuccess: (order) => {
          if (order.status === 'failed') toast.error(order.message ?? `${name} wasn't bought`)
          else if (order.status === 'cancelled') toast('Order cancelled')
          else if (order.status === 'unknown') toast(order.message ?? 'Check your wallet')
          else if (order.status === 'confirmed') toast.success(`Bought ${name}`)
          else toast.success('Order sent. Waiting for Solana to confirm it.')
          onBack()
        },
      }
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div>
        <h3 className="text-[13px] font-semibold text-terminal-text">Review: {name}</h3>
        <p className="mt-0.5 break-all font-mono text-[11px] text-terminal-text-muted">
          {preview.name ? `${preview.name} · ` : ''}
          {preview.mint}
        </p>
      </div>

      <TerminalInset>
        <div className="text-[12px] font-semibold text-terminal-text">
          {safety.blocked
            ? "Blocked: this token isn't safe to buy"
            : `Safety score ${safety.score}/100, ${safety.riskLevel} risk`}
        </div>
        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] leading-[1.45]">
          {safety.blockers.map((text) => (
            <li key={text} className="font-medium text-bear">
              {text}
            </li>
          ))}
          {safety.warnings.map((text) => (
            <li key={text} className="text-terminal-text-secondary">
              {text}
            </li>
          ))}
          <li className="text-terminal-text-secondary">
            Buying and selling back right now would lose about{' '}
            {formatPct(safety.roundTripLossPct, 1)}. The 10 largest holders own{' '}
            {formatPct(safety.top10Pct, 1)}.
          </li>
        </ul>
      </TerminalInset>

      <dl className="tnum grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[12px] text-terminal-text-secondary">
        <Row label="You get about" value={`${formatBalance(preview.expectedTokens)} ${preview.symbol ?? 'tokens'}`} />
        <Row
          label={`At least (${preview.slippageBps / 100}% slippage)`}
          value={`${formatBalance(preview.minTokens)} ${preview.symbol ?? 'tokens'}`}
        />
        <Row
          label={
            cost.platformFeeBps > 0
              ? `Buy, including the ${cost.platformFeeBps / 100}% Suwappu fee`
              : 'Buy'
          }
          value={formatSol(cost.buySol)}
        />
        <Row label="Jito tip" value={formatSol(cost.tipSol)} />
        <Row label="Network fee, up to" value={formatSol(cost.maxNetworkFeeSol)} />
        <Row label="New token account, up to" value={formatSol(cost.maxAccountRentSol)} />
        <Row label="Total, up to" value={formatSol(cost.maxTotalSol)} strong />
        <Row
          label={`Balance in ${truncateAddress(preview.walletAddress)}`}
          value={formatSol(preview.walletBalanceSol)}
        />
      </dl>

      {!preview.enoughBalance && (
        <p role="alert" className="text-[12px] leading-[1.5] text-bear">
          Not enough SOL. Add SOL to this wallet or spend less. A small extra amount is held during
          the swap and returned.
        </p>
      )}

      {preview.previewId && !mustReviewAgain && (
        <label className="flex min-h-11 cursor-pointer items-start gap-2 py-1 text-[12px] leading-[1.45] text-terminal-text">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0"
            checked={acknowledged}
            onChange={(event) => setAcknowledged(event.target.checked)}
          />
          I&apos;ve read the safety summary and could lose all of this SOL.
        </label>
      )}

      {create.isError && (
        <p role="alert" className="text-[12px] leading-[1.5] text-bear">
          {answerLost
            ? 'We couldn’t confirm this order. Check Your orders. Pressing Buy again here won’t buy twice.'
            : snipeErrorText(create.error, "The order wasn't placed. Nothing was sent.")}
        </p>
      )}

      <div className="flex gap-2">
        <TerminalButton
          variant="secondary"
          className="min-h-11"
          onClick={onBack}
          disabled={create.isPending}
        >
          Back
        </TerminalButton>
        {mustReviewAgain ? (
          <TerminalButton className="min-h-11 flex-1" onClick={onRefresh}>
            {create.isError ? 'Review again' : 'Price expired. Review again'}
          </TerminalButton>
        ) : preview.previewId ? (
          <TerminalButton
            className="min-h-11 flex-1"
            onClick={confirm}
            disabled={!acknowledged || create.isPending}
          >
            {create.isPending ? 'Sending…' : `Buy for up to ${formatSol(cost.maxTotalSol)}`}
          </TerminalButton>
        ) : null}
      </div>
    </div>
  )
}

function Row({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  const emphasis = strong ? 'font-semibold text-terminal-text' : ''
  return (
    <>
      <dt className={emphasis}>{label}</dt>
      <dd className={`text-right ${strong ? emphasis : 'text-terminal-text'}`}>{value}</dd>
    </>
  )
}
