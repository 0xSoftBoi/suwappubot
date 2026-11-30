import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useTransferPoll, isTerminalTransfer } from '../../hooks/bank/useTransferPoll'
import { Button, Icon, shortAddress, statusLabel } from './ui'
import { ErrorBox } from './BankUI'

const TECHNICAL = /_|minor|upstream|undefined|\[|\{/i

/** Live state of one transfer in words (polls until confirmed/failed). `bare` omits the Done button (when inside a ResultView). */
export function TransferTracker({ transferId, onDone, bare = false }: { transferId: string; onDone: () => void; bare?: boolean }) {
  const q = useTransferPoll(transferId)
  const qc = useQueryClient()
  const status = q.data?.status
  useEffect(() => {
    if (isTerminalTransfer(status)) void qc.invalidateQueries({ queryKey: ['bank'] })
  }, [status, qc])
  const done = isTerminalTransfer(status)
  const failed = status === 'failed' || status === 'reversed'
  return (
    <div className="space-y-3" aria-live="polite">
      {q.isLoading && <p className="text-[13px] text-[var(--bk-ink-2)] animate-pulse">Checking status</p>}
      {q.isError && !q.data && (bare
        ? <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Still checking. We'll update this when it lands.</p>
        : <ErrorBox error={q.error} onRetry={() => void q.refetch()} />)}
      {q.isError && q.data && !done && (
        <div role="alert" className="flex items-center justify-between gap-3 text-[13px] leading-[18px] text-[var(--bk-pending)]">
          <span>We couldn't refresh this. It may be out of date.</span>
          <Button variant="text" className="shrink-0" onClick={() => void q.refetch()}>Try again</Button>
        </div>
      )}
      {q.data && (
        <div className="space-y-1">
          <p className="flex items-center gap-2 text-[15px] leading-5 font-medium">
            <Icon name={failed ? 'cross' : done ? 'check' : 'clock'} size={18} className={failed ? 'text-[var(--bk-fail)]' : done ? 'text-[var(--bk-in)]' : 'text-[var(--bk-pending)]'} />
            {failed ? (statusLabel(status) ?? 'Failed') : done ? 'Confirmed' : 'Waiting for confirmation'}
          </p>
          {q.data.txHash && <p className="bk-mono text-[13px] text-[var(--bk-ink-2)] pl-[26px]">{shortAddress(q.data.txHash)}</p>}
          {failed && q.data.failureReason && !TECHNICAL.test(q.data.failureReason) && <p className="text-[13px] text-[var(--bk-ink-2)] pl-[26px]">{q.data.failureReason}</p>}
          {!done && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pl-[26px]">You can close this. The transfer keeps going.</p>}
        </div>
      )}
      {!bare && <Button block onClick={onDone}>{done ? 'Done' : 'Close'}</Button>}
    </div>
  )
}
