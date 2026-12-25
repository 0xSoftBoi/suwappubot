import { memo, useEffect, useId, useRef, useState } from 'react'
import { useCardRisk } from '../../hooks/useSocialFeed'
import type { SocialCard } from '../../lib/socialApi'
import { actionAfterRisk } from '../../lib/socialPaper'
import { CardNotices } from './CardNotices'
import { chainLabel, describeCard, formatUsd, timeAgo } from './format'
import { RiskChip, riskState } from './RiskChip'

function useSeen() {
  const ref = useRef<HTMLElement>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    if (seen || !ref.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true)
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [seen])
  return [ref, seen] as const
}

const SIDES = {
  buy: { label: 'Buy', tone: 'bg-bull-dim text-bull' },
  sell: { label: 'Sell', tone: 'bg-bear-dim text-bear' },
  swap: { label: 'Swap', tone: 'bg-terminal-bg-tertiary text-terminal-text-secondary' },
} as const

function TradeLine({ card, onTrader }: { card: SocialCard; onTrader: (traderId: string) => void }) {
  const { trade, momentum, copiedFrom } = card
  if (momentum) {
    return (
      <p className="text-[13px] text-terminal-text-secondary">
        <span className="tnum">{momentum.traderCount} traders</span> bought{' '}
        <strong className="font-mono text-[15px] text-terminal-text">{momentum.token}</strong> within{' '}
        {momentum.windowMinutes === 60 ? 'an hour' : `${momentum.windowMinutes} minutes`} on{' '}
        {chainLabel(momentum.chain)}
      </p>
    )
  }
  if (!trade) return null
  const side = SIDES[trade.side] ?? SIDES.swap
  const crossChain = trade.fromChain !== trade.toChain
  return (
    <>
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] text-terminal-text-secondary">
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${side.tone}`}>
          {side.label}
        </span>
        <strong className="font-mono text-[15px] text-terminal-text">{trade.token}</strong>
        <span>
          {trade.side === 'sell' ? `for ${trade.toToken}` : `with ${trade.fromToken}`}{' '}
          {crossChain
            ? `from ${chainLabel(trade.fromChain)} to ${chainLabel(trade.toChain)}`
            : `on ${chainLabel(trade.chain)}`}
        </span>
      </p>
      {(card.type === 'copy.completed' || trade.amountUsd !== null) && (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-terminal-text-secondary">
          {card.type === 'copy.completed' &&
            (copiedFrom ? (
              <button
                type="button"
                onClick={() => onTrader(copiedFrom.traderId)}
                className="max-w-[16rem] truncate text-left text-terminal-text-secondary underline decoration-terminal-text-muted underline-offset-2 hover:text-sakura-400 pointer-coarse:min-h-11"
              >
                Copied from {copiedFrom.name}
              </button>
            ) : (
              <span>Copied trade</span>
            ))}
          {trade.amountUsd !== null && (
            <span className="tnum font-mono">
              {formatUsd(trade.amountUsd)}
              {trade.receivedUsd !== null && ` in, ${formatUsd(trade.receivedUsd)} received`}
            </span>
          )}
        </p>
      )}
    </>
  )
}

export interface CardHandlers {
  onTrade: (card: SocialCard) => void
  onPaper: (card: SocialCard) => void
  onTrader: (traderId: string) => void
  onFollow: (card: SocialCard) => void
  onMore: (card: SocialCard) => void
}

export const SocialCardRow = memo(function SocialCardRow({
  card,
  compact,
  now,
  opening,
  paper = false,
  handlers,
}: {
  card: SocialCard
  compact: boolean
  now: number
  opening: boolean
  /** Paper trading is switched on. */
  paper?: boolean
  handlers: CardHandlers
}) {
  const [ref, seen] = useSeen()
  const check = useCardRisk(card, seen)
  const risk = riskState(check)
  const reasonId = useId()
  const { actor, momentum } = card
  const action = actionAfterRisk(card, check.data)
  const practice = paper ? action.paper : undefined
  const token = card.trade?.token ?? momentum?.token ?? ''
  const touch = compact ? 'min-h-11' : ''
  const age = timeAgo(card.occurredAt, now)

  return (
    <article
      ref={ref}
      aria-label={describeCard(card)}
      data-card={card.rootId}
      className={`grid gap-x-3 px-3 ${
        compact
          ? `${practice ? 'grid-cols-2' : 'grid-cols-[minmax(0,1fr)_auto]'} gap-y-1 pb-3 pt-1.5`
          : `terminal-row items-center py-2 ${
              practice
                ? 'grid-cols-[12rem_minmax(0,1fr)_8.5rem_6.5rem_7.5rem_2rem]'
                : 'grid-cols-[15rem_minmax(0,1fr)_8.5rem_8rem_2rem]'
            }`
      }`}
    >
      {/* On the desk these two are cells of the row's grid, with the menu last. */}
      <div className={compact ? 'col-span-2 flex min-w-0 items-center' : 'contents'}>
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {actor ? (
            <button
              type="button"
              onClick={() => handlers.onTrader(actor.traderId)}
              className={`group flex min-w-0 items-center gap-2 rounded text-left ${touch}`}
            >
              <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-terminal-border bg-terminal-bg-tertiary text-xs text-terminal-text-secondary"
              >
                {actor.emoji ?? actor.name.charAt(0).toUpperCase()}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-semibold text-terminal-text group-hover:text-sakura-400">
                  {actor.name}
                  <span className="sr-only">, open profile</span>
                </span>
                <span className="block truncate text-[11px] text-terminal-text-secondary">
                  <time dateTime={card.occurredAt}>{age}</time>
                  {actor.winRate !== null && (
                    <span className="tnum">{` · ${Math.round(actor.winRate)}% win`}</span>
                  )}
                </span>
              </span>
            </button>
          ) : (
            <div className={`flex min-w-0 items-center gap-2 ${touch}`}>
              <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-sakura-500/30 bg-sakura-500/10 text-xs text-sakura-400"
              >
                ↗
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold text-terminal-text">Momentum</span>
                <time dateTime={card.occurredAt} className="block text-[11px] text-terminal-text-secondary">
                  {age}
                </time>
              </span>
            </div>
          )}
          {actor?.isYou && (
            <span className="ml-1 shrink-0 rounded bg-terminal-bg-tertiary px-1.5 py-0.5 text-[10px] text-terminal-text-secondary">
              You
            </span>
          )}
          {actor && !actor.isYou && actor.isFollowed !== undefined && (
            <button
              type="button"
              onClick={() => handlers.onFollow(card)}
              aria-label={actor.isFollowed ? `Following ${actor.name}, unfollow` : `Follow ${actor.name}`}
              className={`shrink-0 rounded px-2 text-[11px] font-medium hover:bg-terminal-bg-tertiary ${touch} ${
                compact ? '' : 'py-1'
              } ${actor.isFollowed ? 'text-terminal-text-secondary' : 'text-sakura-400'}`}
            >
              {actor.isFollowed ? 'Following' : 'Follow'}
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => handlers.onMore(card)}
          aria-label={`More options for ${describeCard(card)}`}
          aria-haspopup="dialog"
          className={`flex items-center justify-center rounded-lg text-terminal-text-secondary hover:bg-terminal-bg-tertiary hover:text-terminal-text ${
            compact ? '-mr-2 h-11 w-11 shrink-0' : 'order-last h-8 w-8'
          }`}
        >
          <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="19" cy="12" r="1.8" />
          </svg>
        </button>
      </div>

      <div className={compact ? 'col-span-2 min-w-0' : 'min-w-0'}>
        <TradeLine card={card} onTrader={handlers.onTrader} />
        <CardNotices card={card} />
        {!action.eligible && action.reason && (
          <p id={reasonId} className="mt-0.5 text-[11px] text-terminal-text-secondary">
            {action.reason}
          </p>
        )}
        {practice && !practice.eligible && practice.reason && (
          <p
            id={`${reasonId}-paper`}
            className={
              // The same words twice help nobody, but the button still points at them.
              practice.reason === action.reason
                ? 'sr-only'
                : 'mt-0.5 text-[11px] text-terminal-text-secondary'
            }
          >
            {practice.reason}
          </p>
        )}
      </div>

      <div className={!compact ? '' : practice ? 'col-span-2' : 'self-center'}>
        {risk === 'high' || risk === 'caution' ? (
          <button
            type="button"
            onClick={() => handlers.onMore(card)}
            aria-haspopup="dialog"
            className={`flex items-center rounded ${touch}`}
          >
            <RiskChip state={risk} />
            <span className="sr-only">, see why</span>
          </button>
        ) : (
          <RiskChip state={risk} />
        )}
      </div>

      {practice && (
        <button
          type="button"
          disabled={!practice.eligible}
          aria-label={`Paper trade ${token}`}
          aria-haspopup="dialog"
          aria-describedby={!practice.eligible && practice.reason ? `${reasonId}-paper` : undefined}
          onClick={() => handlers.onPaper(card)}
          className={`truncate rounded-lg border border-dashed border-terminal-text-muted px-2 font-medium text-terminal-text-secondary transition-colors ${
            compact ? 'min-h-11 text-[13px]' : 'w-full py-1.5 text-xs'
          } ${
            practice.eligible
              ? 'hover:border-terminal-text-secondary hover:text-terminal-text'
              : 'cursor-not-allowed opacity-60'
          }`}
        >
          Paper trade
        </button>
      )}
      <button
        type="button"
        disabled={!action.eligible}
        aria-disabled={opening || undefined}
        aria-busy={opening || undefined}
        aria-describedby={!action.eligible && action.reason ? reasonId : undefined}
        onClick={() => handlers.onTrade(card)}
        className={`truncate rounded-lg border px-3 font-semibold transition-colors ${
          !compact
            ? 'w-full py-1.5 text-xs'
            : `min-h-11 text-[13px] ${practice ? '' : 'min-w-[7.5rem] max-w-[11rem]'}`
        } ${
          !action.eligible
            ? 'cursor-not-allowed border-terminal-border text-terminal-text-secondary opacity-60'
            : 'border-sakura-500/40 bg-sakura-500/10 text-sakura-400 hover:bg-sakura-500/20'
        }`}
      >
        {opening ? 'Opening…' : `Trade ${token}`}
      </button>
    </article>
  )
})
