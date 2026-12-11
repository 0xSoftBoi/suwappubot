import { moneyState, statusLabel, type MoneyState } from './money'

const TONE: Record<MoneyState, string> = {
  done: '',
  pending: 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]',
  attention: 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]',
  failed: 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]',
  held: 'bg-[rgba(236,237,239,0.08)] text-[var(--bk-ink-2)]',
}

/** Renders nothing for done states. Labels come from a fixed human map, never the raw enum. */
export function StatusPill({ status, label }: { status: string | null | undefined; label?: string }) {
  const text = label ?? statusLabel(status)
  if (!text) return null
  return <span className={`inline-flex items-center h-5 px-1.5 rounded-[var(--bk-r-pill)] text-[12px] leading-4 font-medium whitespace-nowrap ${TONE[moneyState(status)]}`}>{text}</span>
}
