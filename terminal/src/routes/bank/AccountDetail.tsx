import { useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, formatSignedMinor, type BankAccount, type ReconcileReport } from '../../lib/bankApi'
import { useBankAccount, useBankAccounts, useBankTransfers, useReconcile, useStatement } from '../../hooks/bank/useBankCore'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { LedgerRow, describeTransfer } from '../../components/bank/activity'
import { ActionRow, AmountDisplay, BalanceHero, Button, DateHeader, EmptyState, ErrorState, Icon, ReviewRow, Section, Sheet, SkeletonList, chainName, groupByDate, shortAddress } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

const KIND: Record<string, string> = { checking: 'Spending', savings: 'Savings', treasury: 'Treasury', escrow: 'Escrow', pool: 'Pool', credit: 'Credit' }

function StatementPage({ id, cursor, decimals, isLast, onMore, titles }: { id: string; cursor?: string; decimals: number | null; isLast: boolean; onMore: (c: string) => void; titles: Map<string, string> }) {
  const q = useStatement(id, cursor)
  // The response is untrusted shape-wise: tolerate a missing entries array.
  const entries = Array.isArray(q.data?.entries) ? q.data.entries : []
  return (
    <>
      {q.isLoading && <SkeletonList rows={4} />}
      {q.isError && <ErrorState what="Couldn't load this account's activity." error={q.error} onRetry={() => void q.refetch()} />}
      {q.data && entries.length === 0 && !cursor && <EmptyState icon="activity" title="No activity yet" body="Money in and out of this account will appear here." />}
      {groupByDate(entries, (e) => e.createdAt).map((g) => (
        <div key={g.label}>
          <DateHeader>{g.label}</DateHeader>
          {g.items.map((e) => <LedgerRow key={e.id} e={e} decimals={decimals} title0={titles.get(e.transferId)} />)}
        </div>
      ))}
      {isLast && q.data?.nextCursor && <div className="px-4 pt-3"><Button block variant="secondary" onClick={() => onMore(q.data!.nextCursor as string)}>Show older</Button></div>}
    </>
  )
}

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
  const rec = useReconcile(id)
  const all = useBankAccounts()
  const recent = useBankTransfers(id, 100)
  const mine = new Set((all.data ?? []).map((x) => x.id))
  const titles = new Map((recent.data ?? []).map((t) => [t.id, describeTransfer(t, mine, all.data).title] as const))
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined])
  const [exact, setExact] = useState(false)
  const sync = useMutation({
    mutationFn: () => bank.syncDeposit(id as string),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank'] }); a11yToast.info('Deposit check finished') },
  })
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the address and copy it manually.') } }
  const a: BankAccount | undefined = acct.data
  const dec = a && typeof a.decimals === 'number' ? a.decimals : null
  const r = rec.data && typeof rec.data.status === 'string' ? rec.data : undefined
  return (
    <BankShell title={a?.label || (a ? KIND[a.kind] ?? 'Account' : 'Account')}>
      <div className="pb-24 max-w-xl mx-auto w-full pt-2">
        {acct.isLoading && <BalanceHero label="Balance" loading />}
        {acct.isError && <><BalanceHero label="Balance" error={<span>Couldn't load this account.</span>} /><ErrorState what="Couldn't load this account." error={acct.error} onRetry={() => void acct.refetch()} /></>}
        {a && (
          <>
            <BalanceHero label="Balance" minor={a.balanceMinor} decimals={dec} asset={a.asset} meta={`${a.asset} on ${chainName(a.chain)} · ${KIND[a.kind] ?? 'Account'}`} />
            <div className="px-5 pt-1">
              <Button variant="text" onClick={() => setExact((x) => !x)} className="!-ml-2 !text-[13px] !font-medium !text-[var(--bk-ink-2)]">{exact ? 'Hide exact amount' : 'Show exact amount'}</Button>
              {exact && <p className="bk-num text-[15px] -mt-1"><AmountDisplay minor={a.balanceMinor} decimals={dec} asset={a.asset} full /></p>}
            </div>
            <div className="mt-4">
              <ActionRow actions={[
                { label: 'Send', icon: 'send', onClick: () => nav('/bank/send') },
                { label: 'Receive', icon: 'receive', onClick: () => nav('/bank/receive') },
                { label: 'Activity', icon: 'activity', onClick: () => nav('/bank/activity') },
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
                  <div className="px-2"><Button variant="text" loading={sync.isPending} onClick={() => sync.mutate()} className="!text-[13px] !font-medium !text-[var(--bk-ink-2)]">Check for a new deposit</Button></div>
                  {sync.isError && <div className="px-4"><ErrorBox error={sync.error} /></div>}
                </>
              ) : <p className="px-4 text-[15px] text-[var(--bk-ink-2)]">This account has no deposit address.</p>}
            </Section>
            {r && <Section><BalanceCheck r={r} decimals={dec} asset={a.asset} /></Section>}
            <Section title="Activity">
              {cursors.map((c, i) => <StatementPage key={c ?? 'first'} titles={titles} id={a.id} cursor={c} decimals={dec} isLast={i === cursors.length - 1} onMore={(n) => setCursors((x) => [...x, n])} />)}
            </Section>
          </>
        )}
      </div>
    </BankShell>
  )
}
