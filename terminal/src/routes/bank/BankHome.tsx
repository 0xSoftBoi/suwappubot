import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, isMinor, type BankSummary, type SummaryAccount } from '../../lib/bankApi'
import { useBankAssets } from '../../hooks/bank/useBankCore'
import { useSummary } from '../../hooks/bank/useBankData'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { FeedList } from '../../components/bank/activity'
import { TelegramOnlySheet } from '../../components/bank/TelegramOnly'
import { isWeb } from '../../lib/bankWebCapabilities'
import { HeldSection, HowCalculatedSheet, NeedsYou, StaleBanner, UpdatedLine, excludedLine, syncOf, usd } from '../../components/bank/overview'
import { moneyText } from '../../components/bank/format'
import {
  ActionRow, AmountDisplay, Avatar, BalanceHero, Button, EmptyState, ErrorState, Field, Icon, ListRow, Section, Sheet, SkeletonList, StatusPill, chainName, inputClass, useHideBalances, useMainButton,
} from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import { track } from '../../components/bank/track'

const CURRENCY: Record<string, string> = { USD: 'US dollars', EUR: 'euros', GBP: 'pounds', JPY: 'yen', SGD: 'Singapore dollars', AUD: 'Australian dollars', CAD: 'Canadian dollars' }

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
      void qc.invalidateQueries({ queryKey: ['bank'] })
      a11yToast.success('Account opened')
      onClose()
    },
  })
  const go = () => { if (pick && !m.isPending) m.mutate() }
  const native = useMainButton({ text: 'Open account', onClick: go, enabled: !!pick, loading: m.isPending })
  if (isWeb()) return <TelegramOnlySheet name="Opening an account" why="Opening an account" onClose={onClose} />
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

const MONTH_REASON: Record<string, string> = { earn_unavailable: "Yield isn't available right now." }

/** Account row that wraps: available/hold and sync state need more than one truncated line at 360px. */
function AccountRow({ a, s, hidden, onOpen }: { a: SummaryAccount; s: BankSummary; hidden: boolean; onOpen: () => void }) {
  const hold = isMinor(a.holdsMinor) && BigInt(a.holdsMinor) > 0n && a.availableMinor !== a.balanceMinor
  const sync = syncOf(s, a.id)
  const warn = sync.state === 'drift' || sync.state === 'settling'
  return (
    <button type="button" onClick={onOpen} className="bk-focus group w-full text-left flex items-center gap-3 min-h-[60px] px-4 active:bg-[var(--bk-accent-wash)] hover:bg-[var(--bk-raised)] transition-colors">
      <Avatar text={a.displayName || a.name} />
      <span className="flex-1 min-w-0 flex items-center gap-3 self-stretch py-2.5 border-b border-[var(--bk-line)] group-last:border-b-0">
        <span className="flex-1 min-w-0">
          <span className="block truncate text-[15px] leading-5 font-medium text-[var(--bk-ink)]">{a.displayName || a.name}</span>
          <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{a.asset} on {chainName(a.chain)}</span>
          {hold && <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{hidden ? '•••• available · •••• on hold' : `${moneyText(a.availableMinor, a.decimals, a.asset)} available · ${moneyText(a.holdsMinor, a.decimals, a.asset)} on hold`}</span>}
          {warn && <span className="block text-[13px] leading-[18px] text-[var(--bk-pending)]">{sync.state === 'drift' ? "May not match the network. We're checking this." : 'Settling'}</span>}
          {a.gas?.lowForSend && <span className="block text-[12px] leading-4 text-[var(--bk-ink-3)]">Needs {a.gas.nativeAsset} to send</span>}
          {a.reporting?.assumedPeg && <span className="block text-[12px] leading-4 text-[var(--bk-ink-3)]">Valued 1:1 with the dollar</span>}
        </span>
        <span className="shrink-0 flex flex-col items-end gap-1">
          <AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hidden} />
          {a.status !== 'active' && <StatusPill status={a.status} />}
        </span>
        {warn && <Icon name={sync.state === 'drift' ? 'alert' : 'clock'} size={16} className="shrink-0 text-[var(--bk-pending)]" label={sync.state === 'drift' ? 'Out of sync' : 'Settling'} />}
      </span>
    </button>
  )
}

export function BankHome() {
  const nav = useNavigate()
  const sum = useSummary()
  const [hidden] = useHideBalances()
  const [opening, setOpening] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [how, setHow] = useState(false)
  const s = sum.data
  const all = s?.accounts ?? []
  // Escrow / claim-link / pool accounts are shown under "Held", never as spendable accounts.
  const list = all.filter((a) => a.bucket !== 'held')
  const none = sum.isSuccess && all.length === 0
  const has = list.length > 0
  const names = new Map(all.map((a) => [a.id, a.displayName || a.name] as const))
  const initial = firstName()?.charAt(0).toUpperCase()
  const month = s?.earn.earnedThisMonthMinor
  const earned = isMinor(month) && BigInt(month) > 0n
  const excluded = s ? excludedLine(s) : null
  const heroMeta = s && (
    <>
      {(s.held?.items.length ?? 0) > 0 && <span className="block text-[var(--bk-ink-2)]">Held money is not included</span>}
      {s.total.assumedPegAssets.length > 0 && <span className="block text-[var(--bk-ink-2)]">{s.total.assumedPegAssets.join(', ')} valued 1:1 with the dollar (assumed)</span>}
      {excluded && <span className="block text-[var(--bk-ink-2)]">{excluded}</span>}
      {earned
        ? <span className="block text-[var(--bk-ink-2)]"><span className="text-[var(--bk-in)] font-medium">{hidden ? '+••••' : `+${usd(month)}`}</span> yield accrued this month · not cash</span>
        : s.earn.positions > 0 && month === null && s.earn.monthReason ? <span className="block text-[var(--bk-ink-3)]">Yield this month: {MONTH_REASON[s.earn.monthReason] ?? s.earn.monthReason}</span> : null}
      <UpdatedLine asOf={s.freshness.asOf} dataUpdatedAt={sum.dataUpdatedAt} fetching={sum.isFetching} />
    </>
  )
  const viewed = !!s
  const issues = !!s && s.accounts.some((a) => { const o = syncOf(s, a.id).state; return o === 'drift' || o === 'unknown' })
  useEffect(() => { if (viewed) track({ e: 'bank_home_viewed', p: { stale: !!s?.freshness.stale, syncIssues: issues } }) }, [viewed]) // eslint-disable-line react-hooks/exhaustive-deps
  const shown = showAll ? list : list.slice(0, 4)
  return (
    <BankShell home>
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full">
        <div className="@min-[820px]:grid @min-[820px]:grid-cols-2 @min-[820px]:gap-x-12 @min-[820px]:items-start">
        <div className="min-w-0">
        <div className="flex items-center justify-between px-4 pt-5 pb-4">
          <h1 className="bk-display text-[22px] leading-7 min-w-0 truncate">{greeting()}</h1>
          <button type="button" aria-label="Settings" onClick={() => nav('/bank/settings')} className="bk-press bk-focus -mr-1 grid place-items-center w-11 h-11"><Avatar text={initial} icon={initial ? undefined : 'user'} /></button>
        </div>

        {sum.isLoading && <BalanceHero label="Total" loading />}
        {sum.isError && !s && <BalanceHero label="Total in US dollars" error={<span aria-hidden> </span>} />}
        {s && has && <BalanceHero label="Total in US dollars" minor={s.total.totalMinor} decimals={2} asset="USD" meta={heroMeta} />}
        {s && has && <div className="px-5 pt-1"><Button variant="text" onClick={() => { track({ e: 'bank_calc_sheet_opened' }); setHow(true) }} className="!-ml-2 !text-[13px] !font-medium !text-[var(--bk-ink-2)]">Show exact amount and how this is calculated</Button></div>}
        {s?.freshness.stale && <StaleBanner reason={s.freshness.staleReason} onRetry={() => void sum.refetch()} busy={sum.isFetching} />}
        {s?.partial && !s.freshness.stale && <p className="px-5 pt-2 text-[13px] leading-[18px] text-[var(--bk-ink-3)]">Some details couldn't be loaded, so parts of this may be missing.</p>}
        {none && (
          <>
            <EmptyState icon="bank" title="Your bank starts with one account" body="Open a US dollar account to receive money from anyone on Telegram." />
            <div className="px-4"><Button block onClick={() => setOpening(true)}>Open account</Button></div>
          </>
        )}
        {sum.isError && <ErrorState what={s ? "Couldn't refresh your balances." : "Couldn't load your balances."} error={sum.error} onRetry={() => void sum.refetch()} />}

        <div className="mt-5">
          <ActionRow actions={[
            { label: 'Send', icon: 'send', onClick: () => nav('/bank/send'), disabled: !has },
            { label: 'Receive', icon: 'receive', onClick: () => nav('/bank/receive') },
            { label: 'Convert', icon: 'convert', onClick: () => nav('/bank/convert'), disabled: !has },
            { label: 'More', icon: 'more', onClick: () => nav('/bank/more') },
          ]} />
        </div>

        </div>
        <div className="min-w-0 @min-[820px]:pt-6">
        <span hidden />
        <NeedsYou mode="critical" />

        {has && (
          <Section title="Accounts" action={<Button variant="text" onClick={() => setOpening(true)}>Open account</Button>}>
            {shown.map((a) => <AccountRow key={a.id} a={a} s={s as BankSummary} hidden={hidden} onOpen={() => nav(`/bank/accounts/${a.id}`)} />)}
            {list.length > 4 && <div className="px-2"><Button variant="text" onClick={() => setShowAll((x) => !x)}>{showAll ? 'Show fewer' : `Show all ${list.length}`}</Button></div>}
          </Section>
        )}

        {s && <HeldSection s={s} hidden={hidden} />}

        <NeedsYou mode="rest" />
        </div>
        </div>

        {!none && <Section title="Recent activity" action={<Button variant="text" onClick={() => nav('/bank/activity')}>All activity</Button>}>
          <FeedList preview={3} accountNames={names} />
        </Section>}
      </div>
      {how && s && <HowCalculatedSheet s={s} onClose={() => setHow(false)} />}
      {opening && <OpenAccount onClose={() => setOpening(false)} />}
    </BankShell>
  )
}
