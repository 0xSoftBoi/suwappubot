import type { UseQueryResult } from '@tanstack/react-query'
import type { CardRisk } from '../../lib/socialApi'

export type RiskState = 'checking' | CardRisk['status']

/** What the check found. The best outcome is that it found nothing. */
const RISK: Record<RiskState, { label: string; mark: string; tone: string }> = {
  checking: { label: 'Checking', mark: '…', tone: 'text-terminal-text-secondary' },
  no_warnings: { label: 'No warnings found', mark: '○', tone: 'text-terminal-text-secondary' },
  caution: { label: 'Caution', mark: '!', tone: 'bg-terminal-warn/10 px-1.5 text-terminal-warn' },
  high: { label: 'High risk', mark: '▲', tone: 'bg-bear-dim px-1.5 text-bear' },
  unknown: { label: 'Not checked', mark: '?', tone: 'text-terminal-text-secondary' },
}

export function riskState(query: Pick<UseQueryResult<CardRisk>, 'data' | 'isError'>): RiskState {
  if (query.data) return query.data.status in RISK ? query.data.status : 'unknown'
  return query.isError ? 'unknown' : 'checking'
}

export function RiskChip({ state }: { state: RiskState }) {
  const { label, mark, tone } = RISK[state]
  return (
    <span
      data-risk={state}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded py-0.5 text-[11px] font-medium ${tone}`}
    >
      <span aria-hidden="true">{mark}</span>
      <span className="sr-only">Token check: </span>
      {label}
    </span>
  )
}
