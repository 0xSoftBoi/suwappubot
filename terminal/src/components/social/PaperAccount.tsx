import { useEffect, useRef, useState } from 'react'
import { usePaperAccount, usePaperHistory, usePaperReset } from '../../hooks/useSocialPaper'
import {
  clockTime,
  dayAndTime,
  paperPrice,
  paperProblem,
  paperResult,
  paperUnits,
  paperUsd,
  resultTone,
  sourceLabel,
  tokenLabel,
  type PaperAccount as Account,
  type PaperFill,
  type PaperPosition,
} from '../../lib/socialPaper'
import { TerminalSkeletonText } from '../foundation'
import { chainLabel } from './format'
import { PaperAlert, Row } from './PaperParts'

/** Paper cash, holdings and history. Nothing here is part of the real portfolio. */
export function PaperAccount({ onSell }: { onSell: (position: PaperPosition) => void }) {
  const { data, error, isFetching, refetch } = usePaperAccount()

  if (!data) {
    return (
      <div className="px-4 py-4">
        {error ? (
          <PaperAlert>
            {paperProblem(error, "Couldn't load your paper account.").text}{' '}
            <button
              type="button"
              aria-disabled={isFetching || undefined}
              onClick={() => void refetch()}
              className="min-h-11 font-medium text-sakura-400"
            >
              Try again
            </button>
          </PaperAlert>
        ) : (
          <TerminalSkeletonText lines={5} label="Loading your paper account" />
        )}
      </div>
    )
  }

  return (
    <div>
      {error && (
        <div className="px-4 pt-3">
          <PaperAlert>
            Couldn&apos;t refresh your paper account, so these numbers may be old.{' '}
            <button
              type="button"
              onClick={() => void refetch()}
              className="min-h-11 font-medium text-sakura-400"
            >
              Try again
            </button>
          </PaperAlert>
        </div>
      )}
      <Summary account={data} />
      <Positions positions={data.positions} onSell={onSell} />
      <History current={data.account.number} />
      <Reset account={data} />
    </div>
  )
}

function Summary({ account }: { account: Account }) {
  const missing = account.unpricedPositions
  return (
    <section aria-label="Paper balance" className="px-4 py-3">
      <dl className="text-sm">
        <Row label="Paper cash">{paperUsd(account.cashUsd)}</Row>
        <Row label="Paper positions">{paperUsd(account.positionsValueUsd)}</Row>
        <Row label="Paper total">
          <strong className="font-semibold">{paperUsd(account.equityUsd)}</strong>
        </Row>
        <Row label="Result on open positions">
          <Result amount={account.unrealizedPnlUsd} />
        </Row>
        <Row label="Result on what you sold">
          <Result amount={account.realizedPnlUsd} />
        </Row>
      </dl>
      {missing > 0 && (
        <p className="mt-1 text-xs text-terminal-text-secondary">
          The positions, the total and the open result leave out{' '}
          {missing === 1 ? '1 position' : `${missing} positions`} with no current price.
        </p>
      )}
    </section>
  )
}

function Result({ amount }: { amount: string }) {
  return <span className={resultTone(amount)}>{paperResult(amount)}</span>
}

function Positions({
  positions,
  onSell,
}: {
  positions: PaperPosition[]
  onSell: (position: PaperPosition) => void
}) {
  return (
    <section aria-labelledby="paper-positions" className="border-t border-terminal-border px-4 py-3">
      <h3 id="paper-positions" className="text-sm font-medium text-terminal-text">
        Open paper positions
      </h3>
      {!positions.length && (
        <p className="mt-1 text-xs text-terminal-text-secondary">
          None yet. Use Paper trade on a card in the feed to try one.
        </p>
      )}
      <ul className="divide-y divide-terminal-border/60">
        {positions.map((position) => {
          const { chain, token } = position.market
          const name = tokenLabel(token)
          return (
            <li key={`${chain}:${token}`} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1 text-xs text-terminal-text-secondary">
                <p className="truncate">
                  <strong className="text-[13px] text-terminal-text">{name}</strong> on {chainLabel(chain)}
                </p>
                <p className="tnum">
                  {paperUnits(position.units)}, average cost {paperPrice(position.averageCostUsd)}
                </p>
                {position.price ? (
                  <p>
                    {paperPrice(position.price.usd)} now,{' '}
                    <span className="whitespace-nowrap">
                      {sourceLabel(position.price.source)} {clockTime(position.price.at)}
                    </span>
                  </p>
                ) : (
                  <p>No current price</p>
                )}
              </div>
              {position.valueUsd !== null && (
                <div className="tnum shrink-0 text-right text-xs">
                  <p className="text-[13px] text-terminal-text">{paperUsd(position.valueUsd)}</p>
                  {position.unrealizedPnlUsd !== null && <Result amount={position.unrealizedPnlUsd} />}
                </div>
              )}
              <button
                type="button"
                onClick={() => onSell(position)}
                aria-label={`Paper sell ${name}`}
                className="terminal-button-secondary min-h-11 shrink-0 text-xs"
              >
                Sell
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function History({ current }: { current: number }) {
  const { data, error, hasNextPage, isFetchingNextPage, isPending, fetchNextPage, refetch } =
    usePaperHistory()
  const fills = data?.pages.flatMap((page) => page.items) ?? []
  return (
    <section aria-labelledby="paper-history" className="border-t border-terminal-border px-4 py-3">
      <h3 id="paper-history" className="text-sm font-medium text-terminal-text">
        Paper history
      </h3>
      {isPending && <TerminalSkeletonText className="mt-2" lines={3} label="Loading paper history" />}
      {data && !fills.length && (
        <p className="mt-1 text-xs text-terminal-text-secondary">No paper trades yet.</p>
      )}
      <ul className="divide-y divide-terminal-border/60">
        {fills.map((fill) => (
          <HistoryLine key={fill.fillId} fill={fill} current={current} />
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-1 text-xs text-terminal-text">
          {paperProblem(error, "Couldn't load your paper history.").text}
        </p>
      )}
      {(hasNextPage || error) && (
        <button
          type="button"
          aria-disabled={isFetchingNextPage || undefined}
          onClick={() => {
            if (!isFetchingNextPage) void (data && hasNextPage ? fetchNextPage() : refetch())
          }}
          className="min-h-11 text-xs font-medium text-sakura-400"
        >
          {isFetchingNextPage ? 'Loading older paper trades' : error ? 'Try again' : 'Show older paper trades'}
        </button>
      )}
    </section>
  )
}

function HistoryLine({ fill, current }: { fill: PaperFill; current: number }) {
  const token = tokenLabel(fill.market.token)
  return (
    <li className="flex items-start justify-between gap-3 py-2 text-xs text-terminal-text-secondary">
      <div className="min-w-0">
        <p className="text-[13px] text-terminal-text">
          Paper {fill.side} {token}
        </p>
        <p>
          <time dateTime={fill.filledAt}>{dayAndTime(fill.filledAt)}</time>
          {fill.source === 'copy' && ', copied on paper'}
          {fill.accountNumber !== current && ', before a reset'}
        </p>
      </div>
      <div className="tnum shrink-0 text-right">
        <p className="text-[13px] text-terminal-text">{paperUsd(fill.amountUsd)}</p>
        <p>
          {paperUnits(fill.units)} {token}
        </p>
        {fill.realizedPnlUsd !== null && (
          <p>
            Result <Result amount={fill.realizedPnlUsd} />
          </p>
        )}
      </div>
    </li>
  )
}

function Reset({ account }: { account: Account }) {
  const reset = usePaperReset()
  // The account the person agreed to close. Refreshing must not swap it for the next.
  const [closing, setClosing] = useState<Account['account'] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const question = useRef<HTMLHeadingElement>(null)
  const result = useRef<HTMLParagraphElement>(null)
  const opener = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (closing) question.current?.focus()
  }, [closing])
  useEffect(() => {
    if (done) result.current?.focus()
  }, [done])

  const { openedAt, startingUsd } = account.account
  const untouched =
    !openedAt ||
    (!account.positions.length && account.cashUsd === startingUsd && account.realizedPnlUsd === '0')

  const confirm = async () => {
    if (!closing || reset.isPending) return
    setError(null)
    try {
      const answer = await reset.mutateAsync(closing.number)
      setClosing(null)
      setDone(
        answer.reset
          ? `You have a new paper account with ${paperUsd(answer.account.startingUsd)}. Your paper history is kept.`
          : 'This paper account was reset already. You are looking at the new one.',
      )
    } catch (cause) {
      const { text, sure } = paperProblem(cause, "Couldn't tell whether the reset worked.")
      setError(sure ? text : `${text} Try again. It never resets twice.`)
    }
  }

  return (
    <section aria-label="Reset" className="border-t border-terminal-border px-4 py-3">
      {done && (
        <p ref={result} role="status" tabIndex={-1} className="mb-1 text-xs text-terminal-text outline-none">
          {done}
        </p>
      )}
      {closing ? (
        <div className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 p-3">
          <h3 ref={question} tabIndex={-1} className="text-sm font-semibold text-terminal-text outline-none">
            Reset your paper account?
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">
            Your open paper positions are closed without a sale and you start again with{' '}
            {paperUsd(closing.startingUsd)} in paper cash. This can&apos;t be undone. Your paper history is
            kept, and your real money and tokens are not touched.
          </p>
          {error && (
            <p role="alert" className="mt-2 text-xs text-terminal-text">
              {error}
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={reset.isPending}
              onClick={() => {
                setClosing(null)
                setError(null)
                setTimeout(() => opener.current?.focus())
              }}
              className="terminal-button-secondary min-h-11 text-xs"
            >
              Keep it
            </button>
            <button
              type="button"
              aria-disabled={reset.isPending || undefined}
              onClick={() => void confirm()}
              className="terminal-button min-h-11 text-xs"
            >
              {reset.isPending ? 'Resetting' : 'Reset paper account'}
            </button>
          </div>
        </div>
      ) : (
        !untouched && (
          <button
            ref={opener}
            type="button"
            onClick={() => {
              setDone(null)
              setClosing(account.account)
            }}
            className="min-h-11 text-xs font-medium text-bear"
          >
            Reset paper account
          </button>
        )
      )}
    </section>
  )
}
