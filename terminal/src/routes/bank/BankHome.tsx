import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { bank, type BankAccount } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets, useBankTransfers } from '../../hooks/bank/useBankCore'
import { useEarnPositions } from '../../hooks/bank/useBankDomains'
import { shortDate } from '../../components/bank/format'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { TransferDetail, TransferRow, balanceText, decimalsFor } from '../../components/bank/activity'
import {
  ActionRow, AmountDisplay, Avatar, BalanceHero, Button, DateHeader, EmptyState, ErrorState, Field, Icon, ListRow, Section, Sheet, SkeletonList, StatusPill, chainName, groupByDate, inputClass, useHideBalances, useMainButton,
} from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import type { BankTransfer } from '../../lib/bankApi'

const CURRENCY: Record<string, string> = { USD: 'US dollars', EUR: 'euros', GBP: 'pounds', JPY: 'yen', SGD: 'Singapore dollars', AUD: 'Australian dollars', CAD: 'Canadian dollars' }

/** Per-currency totals. Mixed decimals are normalised to the finest scale; currencies are never added together. */
function totals(list: BankAccount[]) {
  const m = new Map<string, BankAccount[]>()
  for (const a of list) m.set(a.currency || a.asset, [...(m.get(a.currency || a.asset) ?? []), a])
  return [...m.entries()].map(([currency, accts]) => {
    const known = accts.filter((a) => a.decimals !== null && /^\d+$/.test(a.balanceMinor))
    const dec = known.length ? Math.max(...known.map((a) => a.decimals as number)) : null
    const total = dec === null ? null : known.reduce((s, a) => s + BigInt(a.balanceMinor) * 10n ** BigInt(dec - (a.decimals as number)), 0n).toString()
    return { currency, accts, dec, total, excluded: accts.length - known.length }
  })
}

function firstName(): string | undefined {
  return (window.Telegram?.WebApp as unknown as { initDataUnsafe?: { user?: { first_name?: string } } } | undefined)?.initDataUnsafe?.user?.first_name
}

function greeting(): string {
  const h = new Date().getHours()
  const name = firstName()
  const g = h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
  return name ? `${g}, ${name}` : g
}

function OpenAccount({ onClose }: { onClose: () => void }) {
  const assets = useBankAssets()
  const qc = useQueryClient()
  const [pick, setPick] = useState('')
  const [label, setLabel] = useState('')
  const m = useMutation({
    mutationFn: () => {
      const [asset, chain] = pick.split('|')
      return bank.openAccount({ kind: 'checking', asset, chain, label: label.trim() || undefined })
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['bank', 'accounts'] })
      a11yToast.success('Account opened')
      onClose()
    },
  })
  const go = () => { if (pick && !m.isPending) m.mutate() }
  const native = useMainButton({ text: 'Open account', onClick: go, enabled: !!pick, loading: m.isPending })
  return (
    <Sheet title="Open an account" onClose={onClose} dismissible={!m.isPending} footer={!native ? <Button block disabled={!pick} loading={m.isPending} onClick={go}>Open account</Button> : undefined}>
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pb-3">Pick the currency and network this account holds. You can open more later.</p>
      {assets.isError && <ErrorBox error={assets.error} onRetry={() => void assets.refetch()} />}
      <p className="text-[13px] font-medium text-[var(--bk-ink-2)] mb-1">Currency</p>
      <div className="-mx-5 max-h-[34dvh] overflow-y-auto">
        {assets.isLoading && <SkeletonList rows={3} />}
        {(assets.data ?? []).map((a) => {
          const v = `${a.symbol}|${a.chain}`
          return <ListRow key={v} onClick={() => setPick(v)} leading={<Avatar text={a.symbol} />} title={`${a.symbol} on ${chainName(a.chain)}`} meta={CURRENCY[a.currency] ?? a.name} trailing={pick === v ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />
        })}
      </div>
      <div className="-mx-5 mt-3"><Field label="Name (optional)" hint="For example Rent or Travel."><input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} autoComplete="off" /></Field></div>
      {m.isError && <div className="mt-3"><ErrorBox error={m.error} /></div>}
    </Sheet>
  )
}

const ALERT_TITLE: Record<string, string> = { transfer: 'Transfer is delayed', earn_op: 'Savings move is delayed', credit_op: 'Credit change is delayed', ramp_transfer: 'Bank transfer is delayed' }
const age = (m: number) => (m >= 1440 ? `${Math.round(m / 1440)} d` : m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`)

interface Need { key: string; icon: 'clock' | 'invoice' | 'alert' | 'receive' | 'business'; title: string; meta: string; to?: string; pill?: 'pending' | 'failed'; amount?: { minor: string; decimals: number | null; asset: string } }
const quiet = { retry: 0, staleTime: 60_000 } as const

/** What is waiting on the user: delayed operations, approvals, invoices to pay, loans at risk, unclaimed transfers. Advisory: each source fails quietly. */
function NeedsYou() {
  const nav = useNavigate()
  const ops = useQuery({ queryKey: ['bank', 'ops-alerts'], queryFn: async () => (await bank.opsAlerts()).alerts, ...quiet })
  const owed = useQuery({ queryKey: ['bank', 'home-invoices-payer'], queryFn: async () => (await bank.invoices({ role: 'payer' })).invoices, ...quiet })
  const lines = useQuery({ queryKey: ['bank', 'credit', 'lines'], queryFn: async () => (await bank.creditLines()).lines, ...quiet })
  const sent = useQuery({ queryKey: ['bank', 'home-remittances'], queryFn: async () => (await bank.remittances(20)).sent, ...quiet })
  const orgs = useQuery({ queryKey: ['bank', 'home-orgs'], queryFn: async () => (await bank.orgs()).orgs ?? [], ...quiet })
  const approvals = useQuery({
    queryKey: ['bank', 'home-approvals', (orgs.data ?? []).map((o) => o.id).join(',')],
    enabled: (orgs.data ?? []).length > 0,
    queryFn: async () => (await Promise.all((orgs.data ?? []).slice(0, 3).map(async (o) => ({ org: o, list: (await bank.approvals(o.id, 'pending')).requests ?? [] })))),
    ...quiet,
  })
  const accts = useBankAccounts()
  const assets = useBankAssets()
  const [all, setAll] = useState(false)
  const list: Need[] = []
  for (const a of approvals.data ?? []) {
    if (a.list.length === 0) continue
    const one = a.list.length === 1 ? a.list[0] : null
    const p = (one?.payload ?? {}) as Record<string, unknown>
    const from = accts.data?.find((x) => x.id === p.from)
    const amount = one && from && typeof p.amountMinor === 'string' ? { minor: p.amountMinor, decimals: from.decimals, asset: from.asset } : undefined
    list.push({ key: `ap${a.org.id}`, icon: 'business', title: one ? (one.action === 'payroll_run' ? 'Payroll run to approve' : 'Payment to approve') : `${a.list.length} approvals to review`, meta: a.org.name, to: '/bank/business', amount, pill: 'pending' })
  }
  for (const l of lines.data ?? []) {
    const lvl = l.health?.level
    if (lvl === 'warn' || lvl === 'critical') list.push({ key: `cl${l.line.id}`, icon: 'alert', title: lvl === 'critical' ? 'Your loan is at risk' : 'Watch your loan', meta: `${l.line.loanAsset} loan on ${chainName(l.line.chain)}. Add collateral or repay some.`, to: '/bank/credit' })
  }
  const now = Date.now()
  const due = (owed.data ?? []).filter((i) => ['open', 'partially_paid', 'overdue'].includes(i.status))
  const late = due.filter((i) => i.status === 'overdue' || (i.dueAt && new Date(i.dueAt).getTime() < now))
  const invAmount = (i: (typeof due)[number]) => {
    if (!/^\d+$/.test(i.amountMinor ?? '')) return undefined
    const left = BigInt(i.amountMinor as string) - BigInt(/^\d+$/.test(i.paidMinor ?? '') ? (i.paidMinor as string) : '0')
    return { minor: (left > 0n ? left : 0n).toString(), decimals: decimalsFor(i.asset, i.chain, accts.data, assets.data), asset: i.asset }
  }
  const invTitle = (i: (typeof due)[number]) => i.memo?.trim() || i.reference?.trim() || 'Invoice'
  const days = (iso?: string | null) => (iso ? Math.floor((now - new Date(iso).getTime()) / 86_400_000) : 0)
  if (late.length > 0) {
    const one = late.length === 1 ? late[0] : null
    list.push({ key: 'inv-late', icon: 'invoice', title: one ? invTitle(one) : `${late.length} invoices are overdue`, meta: one ? `${one.dueAt ? `Due ${shortDate(one.dueAt)}` : 'Overdue'}${days(one.dueAt) >= 1 ? ` · ${days(one.dueAt)} ${days(one.dueAt) === 1 ? 'day' : 'days'} late` : ''}` : 'Past their due date', to: '/bank/payments?tab=invoices', amount: one ? invAmount(one) : undefined })
  } else if (due.length > 0) {
    const one = due.length === 1 ? due[0] : null
    list.push({ key: 'inv-open', icon: 'invoice', title: one ? invTitle(one) : `${due.length} invoices to pay`, meta: one?.dueAt ? `Due ${shortDate(one.dueAt)}` : 'Waiting for you to pay', to: '/bank/payments?tab=invoices', amount: one ? invAmount(one) : undefined })
  }
  const unclaimed = (sent.data ?? []).filter((r) => r.status === 'awaiting_claim')
  if (unclaimed.length > 0) list.push({ key: 'claims', icon: 'receive', title: unclaimed.length === 1 ? 'A transfer you sent is unclaimed' : `${unclaimed.length} transfers you sent are unclaimed`, meta: 'The money comes back to you if nobody claims it in time.', to: '/bank/activity' })
  for (const a of ops.data ?? []) list.push({ key: `${a.kind}${a.id}`, icon: 'clock', title: ALERT_TITLE[a.kind] ?? 'Something is delayed', meta: `Waiting ${age(a.ageMinutes)}. Flagged for review.`, pill: 'pending' })
  if (list.length === 0) return null
  return (
    <Section title="Needs you" action={list.length > 3 ? <Button variant="text" onClick={() => setAll((x) => !x)}>{all ? 'Show less' : `See all ${list.length}`}</Button> : undefined}>
      {(all ? list : list.slice(0, 3)).map((n) => (
        <ListRow key={n.key} onClick={n.to ? () => nav(n.to as string) : undefined} chevron={!!n.to} leading={<Avatar icon={n.icon} />} title={n.title} meta={n.meta} trailing={n.amount || n.pill ? <>{n.amount && <AmountDisplay minor={n.amount.minor} decimals={n.amount.decimals} asset={n.amount.asset} />}{n.pill && <StatusPill status={n.pill} />}</> : undefined} />
      ))}
    </Section>
  )
}

function Pager({ children }: { children: React.ReactNode[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const [i, setI] = useState(0)
  return (
    <div>
      <div ref={ref} onScroll={(e) => setI(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))} className="flex overflow-x-auto snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {children.map((c, k) => <div key={k} className="shrink-0 w-full snap-center">{c}</div>)}
      </div>
      <div className="flex justify-center gap-1.5 pt-3" aria-hidden>{children.map((_, k) => <span key={k} className={`h-1.5 rounded-full transition-all ${k === i ? 'w-4 bg-[var(--bk-ink-2)]' : 'w-1.5 bg-[var(--bk-line-strong)]'}`} />)}</div>
    </div>
  )
}

export function BankHome() {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const assets = useBankAssets()
  const transfers = useBankTransfers(undefined, 8)
  const [hidden] = useHideBalances()
  const [opening, setOpening] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState<BankTransfer | null>(null)
  const list = accounts.data ?? []
  const groups = totals(list)
  const mine = new Set(list.map((a) => a.id))
  const none = accounts.isSuccess && list.length === 0
  const has = list.length > 0
  const positions = useEarnPositions()
  const initial = firstName()?.charAt(0).toUpperCase()
  const heroMeta = (g: (typeof groups)[number]) => {
    const ids = new Set(g.accts.map((a) => a.id))
    let yld = 0n
    if (g.dec !== null) for (const p of positions.data ?? []) {
      const ac = g.accts.find((a) => a.id === p.savingsAccountId || a.id === p.checkingAccountId)
      if (ac && ac.decimals !== null && ids.has(ac.id) && /^\d+$/.test(p.yieldMinor)) yld += BigInt(p.yieldMinor) * 10n ** BigInt(g.dec - ac.decimals)
    }
    const others = groups.filter((x) => x.currency !== g.currency).map((x) => CURRENCY[x.currency] ?? x.currency)
    const first = yld > 0n && g.dec !== null
      ? <span className="text-[var(--bk-in)] font-medium">+{balanceText(yld.toString(), g.dec, g.currency)} earned so far</span>
      : <span>{g.accts.length === 1 ? `${g.accts[0].asset} on ${chainName(g.accts[0].chain)}` : `Across ${g.accts.length} accounts`}</span>
    const note = g.excluded > 0 ? `${g.excluded} ${g.excluded === 1 ? 'account is' : 'accounts are'} not counted in this total.` : others.length ? `${others.join(' and ')} shown separately.` : null
    return <>{first}{note && <span className="block text-[var(--bk-ink-3)]">{note}</span>}</>
  }
  const shown = showAll ? list : list.slice(0, 4)
  return (
    <BankShell home>
      <div className="pb-24 max-w-xl mx-auto w-full">
        <div className="flex items-center justify-between px-4 pt-5 pb-4">
          <h1 className="bk-display text-[22px] leading-7 min-w-0 truncate">{greeting()}</h1>
          <button type="button" aria-label="Settings" onClick={() => nav('/bank/settings')} className="bk-press bk-focus -mr-1 grid place-items-center w-11 h-11"><Avatar text={initial} icon={initial ? undefined : 'user'} /></button>
        </div>

        {accounts.isLoading && <BalanceHero label="Total" loading />}
        {accounts.isError && <BalanceHero label="Total in US dollars" error={<span aria-hidden> </span>} />}
        {has && (groups.length > 1 ? (
          <Pager>{groups.map((g) => <BalanceHero key={g.currency} label={`Total in ${CURRENCY[g.currency] ?? g.currency}`} minor={g.total} decimals={g.dec} asset={g.currency} meta={heroMeta(g)} />)}</Pager>
        ) : (
          <BalanceHero label={`Total in ${CURRENCY[groups[0].currency] ?? groups[0].currency}`} minor={groups[0].total} decimals={groups[0].dec} asset={groups[0].currency} meta={heroMeta(groups[0])} />
        ))}
        {none && (
          <>
            <EmptyState icon="bank" title="Your bank starts with one account" body="Open a US dollar account to receive money from anyone on Telegram." />
            <div className="px-4"><Button block onClick={() => setOpening(true)}>Open account</Button></div>
          </>
        )}
        {accounts.isError && <ErrorState what="Couldn't load your balances." error={accounts.error} onRetry={() => void accounts.refetch()} />}

        <div className="mt-5">
          <ActionRow actions={[
            { label: 'Send', icon: 'send', onClick: () => nav('/bank/send'), disabled: !has },
            { label: 'Receive', icon: 'receive', onClick: () => nav('/bank/receive') },
            { label: 'Convert', icon: 'convert', onClick: () => nav('/bank/convert'), disabled: !has },
            { label: 'More', icon: 'more', onClick: () => nav('/bank/more') },
          ]} />
        </div>

        <NeedsYou />

        {has && (
          <Section title="Accounts" action={<Button variant="text" onClick={() => setOpening(true)}>Open account</Button>}>
            {shown.map((a) => (
              <ListRow key={a.id} onClick={() => nav(`/bank/accounts/${a.id}`)} leading={<Avatar text={a.label || a.kind} />} title={a.label || (a.kind === 'savings' ? 'Savings' : 'Spending')} meta={`${a.asset} on ${chainName(a.chain)}`}
                trailing={<><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hidden} />{a.status !== 'active' && <StatusPill status={a.status} />}</>} />
            ))}
            {list.length > 4 && <div className="px-2"><Button variant="text" onClick={() => setShowAll((x) => !x)}>{showAll ? 'Show fewer' : `Show all ${list.length}`}</Button></div>}
          </Section>
        )}

        {!none && <Section title="Activity" action={<Button variant="text" onClick={() => nav('/bank/activity')}>See all</Button>}>
          {transfers.isLoading && <SkeletonList rows={4} />}
          {transfers.isError && <ErrorState what="Couldn't load your activity." error={transfers.error} onRetry={() => void transfers.refetch()} />}
          {transfers.data && transfers.data.length === 0 && <EmptyState icon="activity" title="No activity yet" body="Money you send, receive or spend will show up here." />}
          {groupByDate(transfers.data ?? [], (t) => t.createdAt).map((g) => (
            <div key={g.label}>
              <DateHeader>{g.label}</DateHeader>
              {g.items.map((t) => <TransferRow key={t.id} t={t} mine={mine} accounts={accounts.data} decimals={decimalsFor(t.asset, t.chain, accounts.data, assets.data)} onOpen={() => setOpen(t)} />)}
            </div>
          ))}
        </Section>}
      </div>
      {open && <TransferDetail t={open} mine={mine} decimals={decimalsFor(open.asset, open.chain, accounts.data, assets.data)} accounts={accounts.data} onClose={() => setOpen(null)} />}
      {opening && <OpenAccount onClose={() => setOpening(false)} />}
    </BankShell>
  )
}
