import { Fragment, useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { api } from '../../lib/api'
import type { HLMarket, TerminalPerpsPosition } from '../../types/api'
import { useAuth } from '../../contexts/AuthContext'
import { useIsMobile } from '../../hooks/useIsMobile'
import {
  useTerminalPerpsPositions,
  useTerminalPerpsOrders,
  useClosePerps,
} from '../../hooks/useTerminalPerps'
import {
  formatPerpPrice,
  formatSignedUsd,
  pnlAt,
  protectionLevel,
  type ProtectionKind,
  type ProtectionLevel,
} from '../../lib/perpsProtection'
import { TerminalButton, TerminalEmptyState, TerminalSkeletonRows } from '../foundation'
import { TpSlEditor } from './TpSlEditor'

const CLOSE_STEPS = [25, 50, 100]
const TH = 'terminal-theme-caption px-3 py-2 text-[10px] uppercase'
const EXTERNAL_NOTE = 'Not opened through Suwappu. Manage it on HyperLiquid.'

// Number of columns in the positions table — drives the inline editor's colSpan.
const COL_COUNT = 10

type Levels = Record<ProtectionKind, ProtectionLevel | null>

function usd(price: number | null): string {
  const text = formatPerpPrice(price)
  return text === '—' ? text : `$${text}`
}

// Live perp positions for the signed-in user. Mark price is overlaid from the
// live markets feed so PnL stays fresh between position polls. Each position can
// be closed 25/50/100% and has an inline TP/SL editor. Narrow screens get cards
// because ten columns cannot fit a phone.
export function PerpsPositions() {
  const { isAuthenticated } = useAuth()
  const isMobile = useIsMobile()
  const editorBaseId = useId()
  const { data: positions, isLoading, isError, refetch } = useTerminalPerpsPositions()
  const { data: orders, isError: ordersFailed } = useTerminalPerpsOrders()
  const close = useClosePerps()
  const [closingId, setClosingId] = useState<number | null>(null)
  const [openEditor, setOpenEditor] = useState<string | null>(null)

  const { data: markets } = useQuery({
    queryKey: ['perps-markets'],
    queryFn: () => api.getPerpsMarkets(),
    enabled: isAuthenticated,
    staleTime: 15_000,
    refetchInterval: 20_000,
  })

  function markFor(pos: TerminalPerpsPosition): number | null {
    const m = markets?.find((mk: HLMarket) => mk.name === pos.market)
    return m?.markPrice || pos.markPrice || null
  }

  async function doClose(positionId: number, percent: number) {
    setClosingId(positionId)
    try {
      const { result } = await close.mutateAsync({ positionId, percent })
      const closed = result?.percent_closed ?? percent
      if (closed < percent) {
        toast(`Only ${closed.toFixed(1)}% filled. The rest of the position is still open.`)
      } else {
        toast.success(percent === 100 ? 'Position closed' : `Closed ${percent}%`)
      }
    } catch (e) {
      toast.error((e as { detail?: string })?.detail || 'Could not close position')
    } finally {
      setClosingId(null)
    }
  }

  if (!isAuthenticated) {
    return (
      <TerminalEmptyState
        className="h-full"
        kicker="Perps"
        title="Sign in to view your positions"
        description="Once you're signed in and HyperLiquid is connected, open positions show here with live mark, PnL and liquidation price."
      />
    )
  }

  if (isLoading) {
    return (
      <div className="p-3">
        <TerminalSkeletonRows rows={4} columns={isMobile ? 3 : 6} label="Loading positions" />
      </div>
    )
  }

  if (isError && !positions) {
    return (
      <TerminalEmptyState
        className="h-full"
        kicker="Perps"
        title="Your positions could not be loaded"
        description="HyperLiquid did not answer. Any open positions and their levels are not affected."
        action={
          <TerminalButton variant="secondary" onClick={() => refetch()}>
            Try again
          </TerminalButton>
        }
      />
    )
  }

  if (!positions || positions.length === 0) {
    return (
      <TerminalEmptyState
        className="h-full"
        kicker="Perps"
        title="No open positions"
        description="Place a long or short from the ticket and it lands here — with live PnL, margin health and one-tap 25 / 50 / 100% closes."
      />
    )
  }

  const rows = positions.map((pos) => {
    const mark = markFor(pos)
    const key = pos.id != null ? String(pos.id) : `${pos.market}-${pos.side}`
    const levels: Levels | undefined = orders && {
      tp: protectionLevel(orders, pos, 'tp'),
      sl: protectionLevel(orders, pos, 'sl'),
    }
    return {
      pos,
      key,
      mark,
      levels,
      pnl:
        mark && pos.entryPrice
          ? pnlAt(pos.side, pos.entryPrice, mark, pos.size)
          : pos.unrealizedPnl,
      isOpen: openEditor === key,
      editorId: `${editorBaseId}-${key}`,
    }
  })
  type Row = (typeof rows)[number]

  const sideTag = (side: TerminalPerpsPosition['side']) => (
    <span
      className={`font-mono text-[11px] font-semibold ${side === 'long' ? 'text-bull' : 'text-bear'}`}
    >
      <span aria-hidden="true">{side === 'long' ? '▲' : '▼'}</span> {side.toUpperCase()}
    </span>
  )

  const pnlText = (pnl: number) => (
    <span className={`font-mono font-semibold tnum ${pnl >= 0 ? 'text-bull' : 'text-bear'}`}>
      <span aria-hidden="true">{pnl >= 0 ? '▲' : '▼'}</span> {formatSignedUsd(pnl)}
    </span>
  )

  const levelText = (kind: ProtectionKind, { levels }: Row) => {
    const level = levels?.[kind]
    const name = kind === 'tp' ? 'TP' : 'SL'
    return (
      <span className="block whitespace-nowrap font-mono text-[11px] tnum">
        <span className="text-terminal-text-muted">{name}</span>{' '}
        {level ? (
          <span className="text-terminal-text">
            {usd(level.price)}
            {level.count > 1 && ` +${level.count - 1}`}
            {!level.coversPosition && <span className="text-terminal-warn"> partial</span>}
          </span>
        ) : levels ? (
          <span className="text-terminal-text-secondary">not set</span>
        ) : (
          <span
            className="text-terminal-text-muted"
            title={ordersFailed ? 'Could not load your levels from HyperLiquid' : 'Loading'}
          >
            —
          </span>
        )}
      </span>
    )
  }

  const editButton = ({ key, pos, isOpen, editorId }: Row, className = '') => (
    <button
      type="button"
      onClick={() => setOpenEditor(isOpen ? null : key)}
      data-testid="perps-tpsl-toggle"
      aria-expanded={isOpen}
      aria-controls={isOpen ? editorId : undefined}
      aria-label={`Edit take profit and stop loss for ${pos.market}`}
      className={`rounded-terminal-control border px-2 py-1 text-[11px] transition-colors ${
        isOpen
          ? 'accent-wash border-terminal-border-active text-terminal-accent'
          : 'border-terminal-border text-terminal-text-secondary hover:text-terminal-text'
      } ${className}`}
    >
      Edit TP/SL
    </button>
  )

  const closeButtons = ({ pos }: Row, className: string) =>
    CLOSE_STEPS.map((pct) => {
      const busy = closingId === pos.id && close.isPending
      return (
        <button
          key={pct}
          type="button"
          onClick={() => doClose(pos.id as number, pct)}
          disabled={busy}
          aria-label={pct === 100 ? `Close ${pos.market}` : `Close ${pct}% of ${pos.market}`}
          className={`rounded-terminal-control border border-terminal-border font-mono text-[10px] tnum text-terminal-text-secondary transition-colors hover:border-bear hover:text-terminal-text disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
        >
          {busy ? '…' : pct === 100 ? 'Close' : `${pct}%`}
        </button>
      )
    })

  const editor = ({ pos, mark, levels }: Row) => (
    <TpSlEditor
      position={pos}
      mark={mark}
      levels={levels}
      onClose={() => setOpenEditor(null)}
    />
  )

  if (isMobile) {
    return (
      <ul className="divide-y divide-terminal-border text-xs" data-testid="perps-positions-list">
        {rows.map((row) => {
          const { pos, mark, pnl } = row
          return (
            <li key={row.key} className="space-y-3 px-3 py-3" data-testid="perps-position-row">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-terminal-text">
                    {pos.market}
                  </div>
                  <div className="flex items-center gap-2">
                    {sideTag(pos.side)}
                    <span className="font-mono text-[11px] tnum text-terminal-text-secondary">
                      {pos.leverage}×
                    </span>
                  </div>
                </div>
                <div className="shrink-0 text-right text-sm">{pnlText(pnl)}</div>
              </div>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                {[
                  ['Size', String(pos.size)],
                  ['Entry', usd(pos.entryPrice)],
                  ['Mark', usd(mark)],
                  ['Liq. price', usd(pos.liquidationPrice)],
                ].map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-2">
                    <dt className="text-terminal-text-muted">{label}</dt>
                    <dd className="font-mono tnum text-terminal-text">{value}</dd>
                  </div>
                ))}
              </dl>

              <div className="flex items-center justify-between gap-3">
                <div>
                  {levelText('tp', row)}
                  {levelText('sl', row)}
                </div>
                {pos.id != null && editButton(row, 'min-h-[36px] px-3')}
              </div>

              {pos.id != null ? (
                <div className="grid grid-cols-3 gap-2">
                  {closeButtons(row, 'min-h-[36px] px-2 text-[12px]')}
                </div>
              ) : (
                <p className="text-[11px] text-terminal-text-muted">{EXTERNAL_NOTE}</p>
              )}

              {row.isOpen && (
                <div
                  id={row.editorId}
                  data-testid="perps-tpsl-editor"
                  className="hairline rounded-terminal-inset bg-terminal-bg/40 p-3"
                >
                  {editor(row)}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <table className="w-full text-xs" data-testid="perps-positions-table">
      <thead>
        <tr className="hairline-b text-terminal-text-muted">
          <th className={`${TH} text-left`}>Market</th>
          <th className={`${TH} text-left`}>Side</th>
          <th className={`${TH} text-right`}>Size</th>
          <th className={`${TH} text-right`}>Lev</th>
          <th className={`${TH} text-right`}>Entry</th>
          <th className={`${TH} text-right`}>Mark</th>
          <th className={`${TH} text-right`}>PnL</th>
          <th className={`${TH} text-right`}>Liq. price</th>
          <th className={`${TH} text-right`}>TP/SL</th>
          <th className={`${TH} text-right`}>Close</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const { pos, mark, pnl } = row
          return (
            <Fragment key={row.key}>
              <tr className="hairline-b terminal-row" data-testid="perps-position-row">
                <td className="px-3 py-2 font-medium text-terminal-text">{pos.market}</td>
                <td className="px-3 py-2">{sideTag(pos.side)}</td>
                <td className="px-3 py-2 text-right font-mono tnum">{pos.size}</td>
                <td className="px-3 py-2 text-right">
                  <span className="rounded bg-terminal-bg-tertiary/70 px-1.5 py-0.5 font-mono text-[10px] tnum text-terminal-text-secondary">
                    {pos.leverage}×
                  </span>
                </td>
                <td className="px-3 py-2 text-right font-mono tnum">{usd(pos.entryPrice)}</td>
                <td className="px-3 py-2 text-right font-mono tnum">{usd(mark)}</td>
                <td className="px-3 py-2 text-right">{pnlText(pnl)}</td>
                <td className="px-3 py-2 text-right font-mono tnum text-terminal-text-secondary">
                  {usd(pos.liquidationPrice)}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center justify-end gap-2 text-right">
                    <div>
                      {levelText('tp', row)}
                      {levelText('sl', row)}
                    </div>
                    {pos.id != null && editButton(row)}
                  </div>
                </td>
                <td className="px-3 py-2">
                  {pos.id != null ? (
                    <div className="flex items-center justify-end gap-1">
                      {closeButtons(row, 'px-1.5 py-1')}
                    </div>
                  ) : (
                    <span
                      className="block text-right text-[10px] text-terminal-text-muted"
                      title={EXTERNAL_NOTE}
                    >
                      external
                    </span>
                  )}
                </td>
              </tr>

              {row.isOpen && (
                <tr
                  id={row.editorId}
                  className="hairline-b bg-terminal-bg/40"
                  data-testid="perps-tpsl-editor"
                >
                  <td colSpan={COL_COUNT} className="px-3 py-3">
                    <div className="max-w-3xl">{editor(row)}</div>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
