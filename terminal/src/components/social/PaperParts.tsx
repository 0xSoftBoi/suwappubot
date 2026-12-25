import type { ReactNode } from 'react'
import type { PaperTradeDetails } from '../../lib/socialPaper'
import {
  clockTime,
  paperLiquidity,
  paperPrice,
  paperUnits,
  paperUsd,
  sourceLabel,
  tokenLabel,
} from '../../lib/socialPaper'

/** Stays at the top of every paper screen. */
export function PaperNote() {
  return (
    <p className="flex items-center gap-2 border-b border-dashed border-terminal-text-muted bg-terminal-bg-tertiary px-4 py-2 text-xs text-terminal-text">
      <span className="rounded border border-dashed border-terminal-text-secondary px-1.5 py-0.5 text-[10px] font-semibold uppercase">
        Paper
      </span>
      Practice only. No real money is used.
    </p>
  )
}

export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className="shrink-0 text-terminal-text-secondary">{label}</dt>
      <dd className="tnum min-w-0 break-words text-right text-terminal-text">{children}</dd>
    </div>
  )
}

/** Where the price came from and what was taken off, as the API reported it. */
export function PaperCosts({ trade }: { trade: PaperTradeDetails }) {
  const { price, costs } = trade
  const impact = Number(costs.priceImpactUsd)
  return (
    <div className="text-xs">
      <dl>
        <Row label={`Price per ${tokenLabel(trade.market.token)}`}>{paperPrice(price.usd)}</Row>
        <Row label="Price from">
          {sourceLabel(price.source)} at <time dateTime={price.at}>{clockTime(price.at)}</time>
        </Row>
        {price.liquidityUsd !== null && <Row label="Liquidity">{paperLiquidity(price.liquidityUsd)}</Row>}
        <Row label="Suwappu fee">{paperUsd(costs.platformFeeUsd)}</Row>
        <Row label="Price impact">
          {impact < 0
            ? `${paperUsd(String(-impact))} in your favour`
            : `${paperUsd(costs.priceImpactUsd)} (${percent(costs.priceImpactPercent)})`}
        </Row>
        <Row label="Network fee">
          {costs.networkFeeUsd === null ? 'Not known, so left out' : paperUsd(costs.networkFeeUsd)}
        </Row>
        <Row label="Price after impact">{paperPrice(trade.fillPriceUsd)}</Row>
      </dl>
      <p className="mt-1 text-terminal-text-secondary">
        {costs.note}
        {costs.quoteSource && ` (${sourceLabel(costs.quoteSource)})`}. A real trade can cost more or less.
      </p>
    </div>
  )
}

function percent(value: string) {
  const number = Number(value)
  return number > 0 && number < 0.01 ? 'under 0.01%' : `${number.toFixed(2)}%`
}

/** What goes in and what comes out, for a preview and for a finished paper trade. */
export function PaperAmounts({ trade, done }: { trade: PaperTradeDetails; done?: boolean }) {
  const units = `${paperUnits(trade.units)} ${tokenLabel(trade.market.token)}`
  const usd = `${paperUsd(trade.amountUsd)} paper`
  const [gave, got] = trade.side === 'buy' ? [usd, units] : [units, usd]
  const labels = trade.side === 'buy' ? ['Pay', 'Get'] : ['Sell', 'Get']
  return (
    <dl className="text-sm">
      <Row label={done ? (trade.side === 'buy' ? 'Paid' : 'Sold') : labels[0]}>{gave}</Row>
      <Row label={done ? 'Got' : labels[1]}>
        <strong className="font-semibold">{got}</strong>
      </Row>
    </dl>
  )
}

export function PaperAlert({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 px-3 py-2 text-xs leading-relaxed text-terminal-text">
      {children}
    </div>
  )
}
