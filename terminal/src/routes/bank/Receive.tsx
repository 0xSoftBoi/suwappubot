import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { BankShell } from '../../components/bank/BankShell'
import { AccountPickerSheet, accountName } from '../../components/bank/AccountSelect'
import { copyText, shareToTelegram } from '../../components/bank/share'
import { Button, EmptyState, ErrorState, Icon, ListRow, QRBlock, Skeleton, chainName } from '../../components/bank/ui'

const tgHandle = () => {
  const u = (window.Telegram?.WebApp as unknown as { initDataUnsafe?: { user?: { username?: string } } } | undefined)?.initDataUnsafe?.user?.username
  return u ? `@${u}` : null
}

/** Receive: the account's deposit address as a QR, with the one rule that matters (right network only). */
export function Receive() {
  const nav = useNavigate()
  const q = useBankAccounts()
  const [pick, setPick] = useState('')
  const [picking, setPicking] = useState(false)
  const list = (q.data ?? []).filter((a) => a.address)
  const a = list.find((x) => x.id === pick) ?? list[0]
  const handle = tgHandle()
  const net = a ? `${a.asset} on ${chainName(a.chain)}` : ''
  return (
    <BankShell title="Receive">
      <div className="pt-3 pb-24 max-w-xl mx-auto w-full">
        {q.isLoading && (
          <div className="flex flex-col items-center gap-4" role="status" aria-label="Loading">
            <Skeleton className="h-9 w-48 !rounded-full" /><Skeleton className="w-[264px] h-[264px] !rounded-[20px]" /><Skeleton className="h-4 w-56" />
          </div>
        )}
        {q.isError && <ErrorState what="Couldn't load your deposit address." error={q.error} onRetry={() => void q.refetch()} />}
        {q.isSuccess && !a && (
          <EmptyState icon="receive" title="No deposit address yet" body="Open an account from the home screen and its address will show here, ready to scan." action={<Button variant="text" onClick={() => nav('/bank')}>Go to home</Button>} />
        )}
        {a && (
          <>
            <div className="flex justify-center">
              <button type="button" onClick={() => setPicking(true)} disabled={list.length < 2} className="bk-focus inline-flex max-w-full items-center gap-2 h-11 pl-4 pr-3 rounded-[12px] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)] text-[13px] font-medium disabled:pr-4">
                <span className="shrink-0 text-[var(--bk-ink-2)]">Into</span><span className="min-w-0 truncate">{accountName(a)}</span>
                {list.length > 1 && <Icon name="chevron" size={16} className="shrink-0 rotate-90 text-[var(--bk-ink-3)]" />}
              </button>
            </div>
            <div className="mt-5">
              <QRBlock
                value={a.address as string}
                address={a.address as string}
                network={`Only send ${net} to this address. Other networks can be lost for good.`}
                onCopy={() => void copyText(a.address as string, 'Address copied')}
                onShare={() => shareToTelegram(`My ${net} deposit address on Suwappu:\n${a.address}`)}
              />
            </div>
            <div className="mt-8 border-t border-[var(--bk-line)]">
              {handle && <ListRow onClick={() => void copyText(handle, 'Handle copied')} leading={<span className="shrink-0 w-10 h-10 rounded-[12px] bg-[var(--bk-sunk)] border border-[var(--bk-line)] grid place-items-center text-[var(--bk-ink-2)]"><Icon name="user" size={20} /></span>} title={`Your Suwappu handle ${handle}`} meta="Anyone on Telegram can send to it. Tap to copy." trailing={<Icon name="copy" size={18} className="text-[var(--bk-ink-3)]" />} />}
              <ListRow onClick={() => nav('/bank/payments')} leading={<span className="shrink-0 w-10 h-10 rounded-[12px] bg-[var(--bk-sunk)] border border-[var(--bk-line)] grid place-items-center text-[var(--bk-ink-2)]"><Icon name="invoice" size={20} /></span>} title="Request an amount" meta="Make a payment link and share it in any chat." chevron />
              <ListRow onClick={() => nav('/bank/add')} leading={<span className="shrink-0 w-10 h-10 rounded-[12px] bg-[var(--bk-sunk)] border border-[var(--bk-line)] grid place-items-center text-[var(--bk-ink-2)]"><Icon name="bank" size={20} /></span>} title="Receiving from a bank?" meta="Get account details for transfers." chevron />
            </div>
          </>
        )}
      </div>
      {picking && <AccountPickerSheet title="Receive into" accounts={list} value={a?.id ?? ''} onPick={setPick} onClose={() => setPicking(false)} />}
    </BankShell>
  )
}
