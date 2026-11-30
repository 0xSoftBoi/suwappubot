import { useEffect, useRef, useState } from 'react'
import { bankMode } from '../../lib/bankAuth'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, formatSignedMinor, type BankAccount, type ReconcileReport } from '../../lib/bankApi'
import { useBankAccount, useReconcile } from '../../hooks/bank/useBankCore'
import { useSummary } from '../../hooks/bank/useBankData'
import { HoldBreakdown, SyncNote, syncOf, UpdatedLine } from '../../components/bank/overview'
import { moneyText } from '../../components/bank/format'
import { agoText } from '../../hooks/bank/useBankQuery'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { FeedList } from '../../components/bank/activity'
import { ActionRow, AmountDisplay, BalanceHero, Button, ErrorState, Icon, ReviewRow, Section, Sheet, chainName, shortAddress, useHideBalances } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

const KIND: Record<string, string> = { checking: 'Spending', savings: 'Savings', treasury: 'Treasury', escrow: 'Escrow', pool: 'Pool', credit: 'Credit' }

function BalanceCheck({ r, decimals, asset }: { r: ReconcileReport; decimals: number | null; asset: string }) {
  const [open, setOpen] = useState(false)
  const label = r.status === 'in_sync' ? 'Matches the network' : r.status === 'pending_settlement' ? 'Settling' : 'Differs from the network'
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="bk-focus w-full flex items-center justify-between px-4 min-h-[48px] text-left">
        <span className="text-[15px]">Balance check</span>
        <span className="flex items-center gap-1 text-[15px] text-[var(--bk-ink-2)]">{label}<Icon name="chevron" size={16} className="text-[var(--bk-ink-3)]" /></span>
      </button>
      {open && (
        <Sheet title="Balance check" onClose={() => setOpen(false)}>
          <ReviewRow label="In your ledger" value={<AmountDisplay minor={r.ledgerMinor} decimals={decimals} asset={asset} full />} />
          <ReviewRow label="On the network" value={<AmountDisplay minor={r.onchainMinor} decimals={decimals} asset={asset} full />} />
          <ReviewRow label="Difference" value={<span className="bk-num">{formatSignedMinor(r.deltaMinor, decimals)}</span>} />
          <ReviewRow label="Transfers in flight" value={r.inFlightTransfers ?? 0} />
        </Sheet>
      )}
    </>
  )
}

export function AccountDetail() {
  const { id } = useParams()
  const nav = useNavigate()
  const qc = useQueryClient()
  const acct = useBankAccount(id)
  const [hiddenBal] = useHideBalances()
  const rec = useReconcile(id)
  const [exact, setExact] = useState(false)
  const sync = useMutation({ mutationFn: () => bank.syncDeposit(id as string) })
  const [checkedAt, setCheckedAt] = useState<string | null>(null)
  const [holdOpen, setHoldOpen] = useState(false)
  const sum = useSummary()
  const sa = sum.data?.accounts.find((x) => x.id === id)
  // Deposits are picked up automatically while this screen is open (and again when the app returns to the foreground).
  const inflight = useRef(false)
  useEffect(() => {
    if (!id || bankMode() === 'web') return // deposit sync is a Telegram-only write (403 MINIAPP_ONLY on web)
    let alive = true
    let delay = 45_000
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => { if (timer) clearTimeout(timer); if (alive) timer = setTimeout(run, delay) }
    const run = async () => {
      if (!alive || document.visibilityState !== 'visible' || inflight.current) { schedule(); return }
      inflight.current = true
      try {
        const r = await bank.syncDeposit(id) as Record<string, unknown>
        if (!alive) return
        delay = 45_000
        setCheckedAt(new Date().toISOString())
        // Refresh only when the server says something was credited.
        const body = (r?.data ?? r) as { creditedMinor?: unknown } | undefined
        const credited = typeof body?.creditedMinor === 'string' && /^[1-9]\d*$/.test(body.creditedMinor)
        if (credited) {
          void qc.invalidateQueries({ queryKey: ['bank', 'account', id] })
          void qc.invalidateQueries({ queryKey: ['bank', 'summary'] })
          void qc.invalidateQueries({ queryKey: ['bank', 'feed'] })
        }
      } catch (e) {
        delay = Math.min(delay * 2, 300_000) // exponential backoff on error and on 429, cap 5 min
        void e
      } finally { inflight.current = false; schedule() }
    }
    const onVis = () => { if (document.visibilityState === 'visible') { if (timer) clearTimeout(timer); void run() } }
    void run()
    document.addEventListener('visibilitychange', onVis)
    return () => { alive = false; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', onVis) }
  }, [id, qc])
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the address and copy it manually.') } }
  const a: BankAccount | undefined = acct.data
  const dec = a && typeof a.decimals === 'number' ? a.decimals : null
  const r = rec.data && typeof rec.data.status === 'string' ? rec.data : undefined
  const sa0 = sum.data?.accounts.find((x) => x.id === id)
  const held = !!sa0 && sa0.holdsMinor !== '0' && sa0.availableMinor !== sa0.balanceMinor
  return (
    <BankShell title={a?.label || sa?.displayName || (a ? KIND[a.kind] ?? 'Account' : 'Account')}>
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full pt-2">
        {acct.isLoading && <BalanceHero label="Balance" loading />}
        {acct.isError && <><BalanceHero label="Balance" error={<span>Couldn't load this account.</span>} /><ErrorState what="Couldn't load this account." error={acct.error} onRetry={() => void acct.refetch()} /></>}
        {a && (
          <>
            <BalanceHero label={held ? 'Available' : 'Balance'} minor={held ? sa?.availableMinor : a.balanceMinor} decimals={dec} asset={a.asset} meta={
              <>
                <span className="block">{a.asset} on {chainName(a.chain)} · {KIND[a.kind] ?? 'Account'}</span>
                {held && sa && <button type="button" onClick={() => setHoldOpen(true)} className="bk-focus block min-h-[28px] text-left text-[var(--bk-pending)] font-medium">{hiddenBal ? '•••• on hold · balance ••••' : `${moneyText(sa.holdsMinor, dec, a.asset)} on hold · balance ${moneyText(sa.balanceMinor, dec, a.asset)}`} <span className="underline">Why?</span></button>}
                {sa?.reporting?.assumedPeg && <span className="block">Valued 1:1 with the dollar</span>}
              </>
            } />
            {sum.isSuccess && <UpdatedLine asOf={sum.data.freshness.asOf} dataUpdatedAt={sum.dataUpdatedAt} onlyOld />}
            {sum.data && <><SyncNote info={syncOf(sum.data, a.id)} report={r} asset={a.asset} decimals={dec} flight={(() => { const o = sum.data.freshness.reconcile.find((x) => x.accountId === a.id)?.onchain; return { inMinor: o?.inFlightInMinor, outMinor: o?.inFlightOutMinor } })()} />
            {sa?.gas?.lowForSend && <p className="px-5 pt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Needs {sa.gas.nativeAsset} to send. Sending from this wallet pays a small network fee in {sa.gas.nativeAsset}.</p>}</>}
            <div className="px-5 pt-1">
              <Button variant="text" onClick={() => setExact((x) => !x)} className="!-ml-2 !text-[13px] !font-medium !text-[var(--bk-ink-2)]">{exact ? 'Hide exact amount' : 'Show exact amount'}</Button>
              {exact && <p className="bk-num text-[15px] -mt-1"><AmountDisplay minor={held ? sa?.availableMinor : a.balanceMinor} decimals={dec} asset={a.asset} full /></p>}
            </div>
            <div className="mt-4">
              <ActionRow actions={[
                { label: 'Send', icon: 'send', onClick: () => nav(`/bank/send?from=${encodeURIComponent(a.id)}`) },
                { label: 'Receive', icon: 'receive', onClick: () => nav('/bank/receive') },
              ]} />
            </div>
            <Section title="Deposit address">
              {a.address ? (
                <>
                  <div className="px-4 pt-1 flex items-center justify-between gap-3">
                    <p className="bk-mono text-[13px] leading-5 break-all text-[var(--bk-ink)] min-w-0">{shortAddress(a.address)}</p>
                    <Button variant="secondary" className="!h-11 shrink-0" icon={<Icon name="copy" size={18} />} onClick={() => void copy(a.address as string)}>Copy</Button>
                  </div>
                  <p className="px-4 pt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Only send {a.asset} on {chainName(a.chain)} to this address.</p>
                  <p className="px-4 pt-1 text-[12px] leading-4 text-[var(--bk-ink-3)]" aria-live="polite">{sync.isPending ? 'Checking for deposits…' : checkedAt ? `New deposits are picked up automatically. Last checked ${agoText(checkedAt)}.` : 'New deposits are picked up automatically.'}</p>
                  {sync.isError && <div className="px-4"><ErrorBox error={sync.error} /></div>}
                </>
              ) : <p className="px-4 text-[15px] text-[var(--bk-ink-2)]">This account has no deposit address.</p>}
            </Section>
            {r && <Section><BalanceCheck r={r} decimals={dec} asset={a.asset} /></Section>}
            <Section title="Activity" action={<Button variant="text" onClick={() => nav('/bank/activity')}>All activity</Button>}>
              <FeedList filter={{ accountId: a.id }} emptyBody="Money in and out of this account will appear here." />
            </Section>
            {holdOpen && sa && (
              <Sheet title="Money on hold" onClose={() => setHoldOpen(false)}>
                <ReviewRow label="Balance" value={<AmountDisplay minor={sa.balanceMinor} decimals={dec} asset={a.asset} full />} />
                <ReviewRow label="On hold" value={<AmountDisplay minor={sa.holdsMinor} decimals={dec} asset={a.asset} full />} />
                <ReviewRow label="Available to use" strong value={<AmountDisplay minor={sa.availableMinor} decimals={dec} asset={a.asset} full />} />
                <HoldBreakdown holds={sa.holds} decimals={dec} asset={a.asset} />
                <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pt-3">Held money is still yours but is committed (for example as loan collateral or a pending payment), so it can't be sent until it's released.</p>
              </Sheet>
            )}
          </>
        )}
      </div>
    </BankShell>
  )
}
