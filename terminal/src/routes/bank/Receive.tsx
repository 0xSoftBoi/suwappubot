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
  const list = (q.data ?? []).filter((a) => a.address && a.status === 'active' && !['escrow', 'credit', 'pool', 'claim_link'].includes(a.kind))
  const a = list.find((x) => x.id === pick) ?? list[0]
  const handle = tgHandle()
  const net = a ? `${a.asset} on ${chainName(a.chain)}` : ''
  return (
    <BankShell title="Receive">
      <div className="pt-3 pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full">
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
            {handle && (
              <div className="px-4 mb-6">
                <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Your Suwappu handle</p>
                <p className="mt-1 text-[28px] leading-9 font-medium tracking-[-0.02em] break-all">{handle}</p>
                <p className="mt-1 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Anyone on Telegram can pay you here. No address needed.</p>
                <div className="mt-3 flex gap-2">
                  <Button variant="secondary" className="flex-1" icon={<Icon name="share" size={18} />} onClick={() => shareToTelegram(`Send to ${handle} on Suwappu`)}>Share</Button>
                  <Button variant="secondary" className="flex-1" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(handle, 'Handle copied')}>Copy</Button>
                </div>
              </div>
            )}
            <p className="px-4 mb-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{handle ? `From another wallet (${net})` : `Deposit address (${net})`}</p>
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
