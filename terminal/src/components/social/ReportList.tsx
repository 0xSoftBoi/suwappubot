import { useOwnReports } from '../../hooks/useSocialSafety'
import type { OwnReport } from '../../lib/socialSafetyApi'
import { timeAgo } from './format'
import { REASON_LABELS } from './ReportSheet'
import { SettingsList } from './SettingsList'

const STATUS: Record<OwnReport['status'], string> = {
  open: 'Waiting for review',
  in_review: 'In review',
  closed: 'Closed',
}

function what({ type, name }: OwnReport['target']): string {
  if (!name) return 'Token momentum'
  return type === 'trader' ? name : `A trade by ${name}`
}

/** This person's own reports and how far each one is. The API says nothing about the outcome. */
export function ReportList() {
  const query = useOwnReports()
  const now = Date.now()
  return (
    <SettingsList<OwnReport>
      title="Your reports"
      empty="None. Report a trade or a trader from the menu on any trade."
      query={query}
    >
      {(report) => (
        <li key={report.id} className="flex items-start justify-between gap-3 py-1.5">
          <span className="min-w-0">
            <span className="block truncate text-[13px] text-terminal-text">{what(report.target)}</span>
            <span className="block text-xs text-terminal-text-secondary">
              {REASON_LABELS[report.reason] ?? 'Report'},{' '}
              <time dateTime={report.createdAt}>{timeAgo(report.createdAt, now)}</time>
            </span>
          </span>
          <span className="shrink-0 pt-0.5 text-xs text-terminal-text-secondary">
            {STATUS[report.status] ?? 'Received'}
          </span>
        </li>
      )}
    </SettingsList>
  )
}
