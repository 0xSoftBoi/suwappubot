import { useState } from 'react'
import { a11yToast } from '@/lib/a11yToast'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox, Loading } from '../../components/bank/BankUI'
import { EmptyState, QRBlock, Segmented, chainName } from '../../components/bank/ui'
import { useBankAccounts } from '../../hooks/bank/useBankCore'

/** Interim /bank/receive until WP2 ships routes/bank/Receive.tsx (then swap the lazy import in routes/bank/index.tsx). */
export function ReceivePlaceholder() {
  const q = useBankAccounts()
  const [pick, setPick] = useState('')
  const list = (q.data ?? []).filter((a) => a.address)
  const a = list.find((x) => x.id === pick) ?? list[0]
  const copy = async () => { try { await navigator.clipboard.writeText(a!.address as string); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the address and copy it manually.') } }
  return (
    <BankShell title="Receive">
      <div className="pt-4 pb-24 max-w-xl mx-auto w-full space-y-5">
        {q.isLoading && <div className="px-4"><Loading rows={2} /></div>}
        {q.isError && <div className="px-4"><ErrorBox error={q.error} onRetry={() => void q.refetch()} /></div>}
        {q.data && !a && <EmptyState icon="receive" title="No address yet" body="Open an account from the home screen and its deposit address will appear here." />}
        {list.length > 1 && <div className="px-4"><Segmented label="Account" options={list.slice(0, 4).map((x) => ({ id: x.id, label: x.label || x.asset }))} value={a!.id} onChange={setPick} /></div>}
        {a && <QRBlock value={a.address as string} address={a.address as string} network={`Only send ${a.asset} on ${chainName(a.chain)} to this address.`} onCopy={() => void copy()} />}
      </div>
    </BankShell>
  )
}
