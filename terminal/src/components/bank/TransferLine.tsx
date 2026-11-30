import { useTransferPoll } from '../../hooks/bank/useTransferPoll'
import { StatusPill } from './ui'

/** Compact live status of one ledger transfer (polls until confirmed/failed). Confirmed shows plain text, not a pill. */
export function TransferLine({ label, transferId }: { label: string; transferId: string }) {
  const q = useTransferPoll(transferId)
  const s = q.data?.status
  return (
    <div className="flex items-start justify-between gap-4 py-2.5 text-[15px] leading-5">
      <span className="text-[var(--bk-ink-2)] shrink-0">{label}</span>
      <span className="text-right min-w-0">
        {q.isLoading ? <span className="text-[13px] text-[var(--bk-ink-2)] animate-pulse">Checking</span> : q.isError ? <span className="text-[13px] text-[var(--bk-ink-2)]">Status unavailable</span> : s === 'confirmed' ? <span className="font-medium">Confirmed</span> : s ? <StatusPill status={s} /> : null}
      </span>
    </div>
  )
}
