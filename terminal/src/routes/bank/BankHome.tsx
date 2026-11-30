import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, formatMinor, isMinor } from '../../lib/bankApi'
import { useBankAssets } from '../../hooks/bank/useBankCore'
import { useSummary } from '../../hooks/bank/useBankData'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { FeedList } from '../../components/bank/activity'
import { HowCalculatedSheet, NeedsYou, StaleBanner, UpdatedLine, driftIds, excludedLine, usd } from '../../components/bank/overview'
import {
  ActionRow, AmountDisplay, Avatar, BalanceHero, Button, EmptyState, ErrorState, Field, Icon, ListRow, Section, Sheet, SkeletonList, StatusPill, chainName, inputClass, useHideBalances, useMainButton,
} from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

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

export function BankHome() {
  const nav = useNavigate()
  const sum = useSummary()
  const [hidden] = useHideBalances()
  const [opening, setOpening] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [how, setHow] = useState(false)
  const s = sum.data
  const list = s?.accounts ?? []
  const none = sum.isSuccess && list.length === 0
  const has = list.length > 0
  const drift = s ? driftIds(s) : new Set<string>()
  const names = new Map(list.map((a) => [a.id, a.name] as const))
  const initial = firstName()?.charAt(0).toUpperCase()
  const month = s?.earn.earnedThisMonthMinor
  const earned = isMinor(month) && BigInt(month) > 0n
  const excluded = s ? excludedLine(s) : null
  const heroMeta = s && (
    <>
      {earned
        ? <span className="block text-[var(--bk-in)] font-medium">+{usd(month)} earned this month</span>
        : s.earn.positions > 0 && month === null && s.earn.monthReason ? <span className="block text-[var(--bk-ink-3)]">{s.earn.monthReason}</span> : null}
      {excluded && <span className="block text-[var(--bk-ink-2)]">{excluded}</span>}
      <UpdatedLine asOf={s.freshness.asOf} dataUpdatedAt={sum.dataUpdatedAt} fetching={sum.isFetching} />
    </>
  )
  const shown = showAll ? list : list.slice(0, 4)
  return (
    <BankShell home>
      <div className="pb-24 max-w-xl mx-auto w-full">
        <div className="flex items-center justify-between px-4 pt-5 pb-4">
          <h1 className="bk-display text-[22px] leading-7 min-w-0 truncate">{greeting()}</h1>
          <button type="button" aria-label="Settings" onClick={() => nav('/bank/settings')} className="bk-press bk-focus -mr-1 grid place-items-center w-11 h-11"><Avatar text={initial} icon={initial ? undefined : 'user'} /></button>
        </div>

        {sum.isLoading && <BalanceHero label="Total" loading />}
        {sum.isError && !s && <BalanceHero label="Total in US dollars" error={<span aria-hidden> </span>} />}
        {s && has && <BalanceHero label="Total in US dollars" minor={s.total.totalMinor} decimals={2} asset="USD" meta={heroMeta} />}
        {s && has && <div className="px-5 pt-1"><Button variant="text" onClick={() => setHow(true)} className="!-ml-2 !text-[13px] !font-medium !text-[var(--bk-ink-2)]">Show exact amount and how this is calculated</Button></div>}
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

        <NeedsYou />

        {has && (
          <Section title="Accounts" action={<Button variant="text" onClick={() => setOpening(true)}>Open account</Button>}>
            {shown.map((a) => {
              const held = isMinor(a.holdsMinor) && BigInt(a.holdsMinor) > 0n && a.availableMinor !== a.balanceMinor
              const off = drift.has(a.id)
              return (
                <ListRow key={a.id} onClick={() => nav(`/bank/accounts/${a.id}`)} leading={<Avatar text={a.name} />} title={a.name}
                  meta={off ? <span className="text-[var(--bk-pending)]">Balance may not match the network</span> : held ? <span>{formatMinor(a.availableMinor, a.decimals)} available · {formatMinor(a.holdsMinor, a.decimals)} on hold</span> : `${a.asset} on ${chainName(a.chain)}`}
                  trailing={<><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hidden} />{a.status !== 'active' && <StatusPill status={a.status} />}{off && <Icon name="alert" size={16} className="text-[var(--bk-pending)]" label="Out of sync" />}</>} />
              )
            })}
            {list.length > 4 && <div className="px-2"><Button variant="text" onClick={() => setShowAll((x) => !x)}>{showAll ? 'Show fewer' : `Show all ${list.length}`}</Button></div>}
          </Section>
        )}

        {!none && <Section title="Activity" action={<Button variant="text" onClick={() => nav('/bank/activity')}>See all</Button>}>
          <FeedList preview={6} accountNames={names} />
        </Section>}
      </div>
      {how && s && <HowCalculatedSheet s={s} onClose={() => setHow(false)} />}
      {opening && <OpenAccount onClose={() => setOpening(false)} />}
    </BankShell>
  )
}
