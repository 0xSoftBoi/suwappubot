import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Receivables, UnsecuredLine } from '../../components/bank/CreditExtra'
import { bank, transferIdOf, formatMinor, parseToMinor, type CreditLineView, type CreditMarket } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useCreditEvents, useCreditLines, useCreditMarkets, useCreditScore } from '../../hooks/bank/useBankDomains'
import { BankPage, Field, Input } from '../../components/bank/BankUI'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanizeKey } from '../../components/bank/humanError'
import { AmountSheet, QState } from '../../components/bank/GrowSpend'
import { accountName, longDate, moneyText, exactMoneyText } from '../../components/bank/format'
import { Meter } from '../../components/bank/ui'
import { agoText } from '../../hooks/bank/useBankQuery'
import { isMinor } from '../../lib/bankApi'

const ageMin = (iso: string) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000))
import { AccountSelect } from '../../components/bank/AccountSelect'
import { AmountDisplay, Avatar, Button, DateHeader, EmptyState, Icon, ListRow, ReviewRow, Section, Sheet, StatusPill, TabBar, chainName, groupByDate, rowTime, useMainButton } from '../../components/bank/ui'

const bpsPct = (n: unknown) => (typeof n === 'number' ? `${(n / 100).toFixed(2).replace(/\.00$/, '')}%` : '--')
const pctN = (n: number) => `${n.toFixed(2)}%`
type Act = 'draw' | 'repay' | 'withdraw'

/** Loan-asset decimals from the asset registry, else a matching account; null (never a guess) when neither is known. */
function useLoanDecimals(asset: string, chain: string): number | null {
  const assets = useBankAssets()
  const accounts = useBankAccounts()
  const d = assets.data?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? accounts.data?.find((a) => a.asset === asset && a.chain === chain)?.decimals
  return typeof d === 'number' && Number.isInteger(d) && d >= 0 ? d : null
}

type Level = 'ok' | 'warn' | 'critical'
const LEVEL_TONE = { ok: 'in', warn: 'pending', critical: 'fail' } as const
const LEVEL_WORD: Record<Level, string> = { ok: 'Healthy', warn: 'Watch closely', critical: 'At risk' }
const lineName = (v: CreditLineView) => `${v.line.loanAsset} line on ${chainName(v.line.chain)}`

/** Max loan-to-value (the liquidation threshold) in bps: from the health payload if the API sends it, else from the market list. */
function maxLtvBps(v: CreditLineView, markets: CreditMarket[] | undefined): number | null {
  const h = (v.health ?? {}) as Record<string, unknown>
  for (const k of ['lltvBps', 'maxLtvBps', 'liquidationLtvBps']) if (typeof h[k] === 'number') return h[k] as number
  const m = markets?.find((x) => x.marketId === v.line.marketId)
  return m ? m.lltvBps : null
}

function LineBlock({ v, markets, onAct }: { v: CreditLineView; markets: CreditMarket[] | undefined; onAct: (a: Act) => void }) {
  const dec = useLoanDecimals(v.line.loanAsset, v.line.chain)
  const h = v.health
  const level: Level = h?.level ?? 'ok'
  const ltv = h?.ltvBps
  const max = maxLtvBps(v, markets)
  const ratio = typeof ltv === 'number' ? ltv / (max ?? 10000) : 0
  const tok = v.line.collateralToken ?? 'your collateral'
  const price = h?.liquidationPriceHuman
  const room = v.owed && typeof ltv === 'number' && ltv > 0 && max !== null && max > ltv && /^\d+$/.test(v.owed.totalMinor)
    ? ((BigInt(v.owed.totalMinor) * BigInt(max - ltv)) / BigInt(ltv)).toString() : null
  const lead = level === 'critical' ? 'Close to the limit.' : level === 'warn' ? 'Getting close to the limit.' : 'Comfortably inside the limit.'
  return (
    <div className="mx-4 rounded-[var(--bk-r-surface)] bg-[var(--bk-raised)] shadow-[inset_0_1px_0_var(--bk-line-strong)] p-5">
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">You owe</p>
      <AmountDisplay size="lg" minor={v.owed?.totalMinor} decimals={dec} asset={v.line.loanAsset} />
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">{v.owed ? `Includes ${moneyText(v.owed.accruedInterestMinor, dec, v.line.loanAsset)} interest` : 'Nothing borrowed yet'}{v.line.aprBps != null && ` · ${bpsPct(v.line.aprBps)} a year`}</p>

      {isMinor(h?.suggestedMaxBorrowMinor) && (
        <div className="mt-4 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] px-3.5 py-3">
          <p className="text-[15px] leading-5 font-semibold">You can safely borrow about {moneyText(h?.suggestedMaxBorrowMinor, dec, v.line.loanAsset, true)}</p>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">
            {typeof h?.bufferBps === 'number' ? `This stays ${bpsPct(h.bufferBps)} below the liquidation limit, so a small price drop will not put your collateral at risk.` : 'This stays below the liquidation limit as a safety margin.'}
            {h?.asOf && <span className={ageMin(h.asOf) >= 5 ? 'text-[var(--bk-pending)]' : ''}> Checked {agoText(h.asOf)}.</span>}
          </p>
        </div>
      )}

      <div className="mt-5">
        <div className="flex items-center justify-between mb-2"><span className="text-[15px] leading-5 font-semibold">{h ? LEVEL_WORD[level] : "Can't check right now"}</span><span className="bk-num text-[13px] text-[var(--bk-ink-2)]">Loan is {bpsPct(ltv)}{max !== null && ` of ${bpsPct(max)} allowed`}</span></div>
        <Meter ratio={ratio} tone={LEVEL_TONE[level]} label="Loan compared to the liquidation limit" />
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-2.5">{h ? lead : "We can't check the health of this loan right now, so borrowing and collateral changes are paused. You can still repay."} {max !== null ? `If your loan reaches ${bpsPct(max)} of what ${tok} is worth, ` : 'If you reach the limit, '}some of your collateral is sold automatically to repay it.{price && ` With ${tok} that would happen near $${price}.`}</p>
        {room && <p className="text-[13px] leading-[18px] text-[var(--bk-ink)] mt-2">Until liquidation risk: about {moneyText(room, dec, v.line.loanAsset)} more. Borrowing that much would put your collateral at risk, so borrow well below it. A price drop shrinks this room.</p>}
      </div>

      <div className="mt-4 -mb-1">
        <ReviewRow label="Health factor" value={typeof h?.healthFactorBps === 'number' ? (h.healthFactorBps / 10000).toFixed(2) : '--'} />
        <ReviewRow label="Backed by" value={v.line.collateralToken ?? '--'} />
      </div>
      <div className="grid grid-cols-3 mt-4 h-11 rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-sunk)] overflow-hidden divide-x divide-[var(--bk-line-strong)]">
        {([['draw', 'Borrow more'], ['repay', 'Repay'], ['withdraw', 'Collateral']] as const).map(([m, t]) => <button key={m} type="button" disabled={!h && m !== 'repay'} onClick={() => onAct(m)} className="bk-press bk-focus text-[14px] font-medium px-1 disabled:text-[var(--bk-ink-3)]">{t}</button>)}
      </div>
    </div>
  )
}

function LineRow({ v, onOpen }: { v: CreditLineView; onOpen: () => void }) {
  const dec = useLoanDecimals(v.line.loanAsset, v.line.chain)
  return <ListRow onClick={onOpen} leading={<Avatar icon="borrow" />} title={lineName(v)} meta={v.owed ? `You owe ${moneyText(v.owed.totalMinor, dec, v.line.loanAsset)}` : 'Nothing borrowed'} trailing={<StatusPill status={v.health?.level ?? v.line.status} />} chevron />
}

/** Amount entry then review then result for borrow, repay and collateral withdrawal. Requests unchanged; idempotency intent is the explicit pre-redesign fingerprint. */
function LineAction({ v, mode, onClose }: { v: CreditLineView; mode: Act; onClose: () => void }) {
  const loanDec = useLoanDecimals(v.line.loanAsset, v.line.chain)
  const dec = mode === 'withdraw' ? v.line.collateralDecimals ?? null : loanDec
  const [amount, setAmount] = useState('')
  const [all, setAll] = useState(false)
  const [review, setReview] = useState(false)
  const submitted = useRef(false)
  const minor = dec !== null ? parseToMinor(amount, dec) : null
  const sym = mode === 'withdraw' ? v.line.collateralToken ?? 'collateral' : v.line.loanAsset
  const title = mode === 'draw' ? 'Borrow' : mode === 'repay' ? 'Repay' : 'Withdraw collateral'
  const owed = v.owed?.totalMinor
  const knownAll = mode === 'repay' && owed ? owed : null
  const shown = all ? knownAll : minor
  const amountNode = all && !knownAll
    ? <span className="bk-num text-[36px] leading-[40px] font-medium tracking-[-0.02em]">All {sym}</span>
    : <AmountDisplay size="lg" minor={shown} decimals={dec} asset={sym} />

  if (!review) {
    return (
      <AmountSheet
        title={title} asset={sym} decimals={dec} value={amount} onChange={(x) => { setAmount(x); setAll(false) }}
        availableMinor={mode === 'repay' ? owed : undefined}
        context={all && !knownAll ? 'All of your collateral will be withdrawn.' : mode === 'draw' ? 'Borrowing raises your loan-to-value and moves the liquidation price closer.' : mode === 'repay' ? `You owe ${moneyText(owed, dec, sym)}.` : `Backed by ${sym}. Withdrawing raises your loan-to-value.`}
        allLabel={mode === 'repay' ? `Repay everything owed (${moneyText(owed, dec, sym)})` : mode === 'withdraw' ? 'Withdraw all collateral' : undefined}
        onAll={mode === 'draw' ? undefined : () => { setAll(true); setAmount(knownAll && dec !== null ? formatMinor(knownAll, dec, { minFrac: 0, maxFrac: dec }).replace(/,/g, '') : '') }}
        canReview={all || !!minor} onReview={() => setReview(true)} onClose={onClose}
      />
    )
  }
  return (
    <MoneyAction
      intent={['credit', mode, v.line.id, v.line.loanAsset, v.line.chain, all ? 'all' : minor]}
      title={`Review: ${title.toLowerCase()}`}
      lead={mode === 'draw' ? 'You borrow' : mode === 'repay' ? 'You repay' : 'You withdraw'}
      amount={amountNode}
      rows={[
        { label: 'Credit line', value: lineName(v) },
        { label: 'Loan now', value: `${bpsPct(v.health?.ltvBps)} of collateral value` },
        { label: 'Interest', value: v.line.aprBps != null ? `${bpsPct(v.line.aprBps)} a year` : 'Market rate' },
      ]}
      note={mode === 'draw' ? 'Borrowing raises your loan-to-value and moves your liquidation price closer.' : mode === 'withdraw' ? 'Taking collateral out raises your loan-to-value.' : undefined}
      confirmLabel={all && !knownAll ? 'Withdraw all collateral' : `${mode === 'draw' ? 'Borrow' : mode === 'repay' ? 'Repay' : 'Withdraw'} ${exactMoneyText(shown, dec, sym)}`}
      run={(k): Promise<unknown> => {
        const b = { lineId: v.line.id, ...(all ? { all: true } : { amountMinor: minor as string }) }
        const p = mode === 'draw' ? bank.draw({ lineId: v.line.id, amountMinor: minor as string }, k) : mode === 'repay' ? bank.repay(b, k) : bank.withdrawCollateral(b, k)
        return p.then((r) => { submitted.current = true; return r })
      }}
      trackId={(r) => (r && typeof r.transferId === 'string' ? transferIdOf.credit({ transferId: r.transferId }) : null)}
      successText={mode === 'draw' ? 'Borrowed. The money is in your account.' : mode === 'repay' ? 'Repaid. Your loan is updated.' : 'Collateral withdrawn.'}
      onClose={() => { if (submitted.current) onClose(); else setReview(false) }}
    />
  )
}

const mLabel = (m: CreditMarket) => `Borrow ${m.loanAsset.symbol} against ${m.collateralAsset.symbol}`

function MarketPicker({ markets, value, onPick, onClose }: { markets: CreditMarket[]; value: string; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <Sheet title="Choose a market" onClose={onClose}>
      <div className="-mx-5">
        {markets.map((m) => <ListRow key={m.marketId} onClick={() => { onPick(m.marketId); onClose() }} leading={<Avatar text={m.collateralAsset.symbol} />} title={mLabel(m)} meta={`${chainName(m.chain)} · up to ${bpsPct(m.lltvBps)} of collateral`} trailing={<><span className="bk-num text-[15px] font-semibold">{pctN(m.borrowApy)}</span>{m.marketId === value && <Icon name="check" size={16} className="text-[var(--bk-accent)]" />}</>} />)}
      </div>
    </Sheet>
  )
}

/** Setup (account, market), collateral amount, review, result. */
function OpenLine({ markets, initialMarket = '', onClose }: { markets: CreditMarket[]; initialMarket?: string; onClose: () => void }) {
  const accounts = useBankAccounts()
  const [step, setStep] = useState<'setup' | 'amount' | 'review'>('setup')
  const [accountId, setAccountId] = useState('')
  const [marketId, setMarketId] = useState(initialMarket)
  const [amount, setAmount] = useState('')
  const [pick, setPick] = useState(false)
  const submitted = useRef(false)
  const mk = markets.find((x) => x.marketId === marketId)
  const minor = mk ? parseToMinor(amount, mk.collateralAsset.decimals) : null
  const eligible = (accounts.data ?? []).filter((a) => !mk || (a.chain === mk.chain && a.asset === mk.loanAsset.symbol))
  const acct = accounts.data?.find((a) => a.id === accountId)
  const ready = !!accountId && !!mk
  const native = useMainButton(step === 'setup' ? { text: 'Continue', onClick: () => setStep('amount'), enabled: ready } : null)

  if (step === 'setup') {
    return (
      <Sheet title="Open a credit line" onClose={onClose} footer={native ? undefined : <Button block disabled={!ready} onClick={() => setStep('amount')}>Continue</Button>}>
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-4">Put up crypto as collateral, then borrow against it. You keep the collateral as long as the loan stays healthy.</p>
        <div className="space-y-4">
          <div>
            <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Market</span>
            <button type="button" onClick={() => setPick(true)} className="bk-focus w-full min-h-12 px-3.5 py-2 rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)] flex items-center gap-3 text-left">
              <span className="flex-1 min-w-0">{mk ? <><span className="block truncate text-[15px] leading-5 font-medium">{mLabel(mk)}</span><span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{pctN(mk.borrowApy)} a year · {chainName(mk.chain)}</span></> : <span className="text-[15px] text-[var(--bk-ink-3)]">Choose a market</span>}</span>
              <Icon name="down" size={16} className="shrink-0 text-[var(--bk-ink-3)]" />
            </button>
          </div>
          <AccountSelect label="Borrow into" accounts={eligible} value={accountId} onChange={setAccountId} placeholder={mk ? 'Choose an account' : 'Choose a market first'} />
        </div>
        {pick && <MarketPicker markets={markets} value={marketId} onPick={(id) => { setMarketId(id); setAccountId('') }} onClose={() => setPick(false)} />}
      </Sheet>
    )
  }
  if (step === 'amount' && mk) {
    return (
      <AmountSheet title="Collateral" asset={mk.collateralAsset.symbol} decimals={mk.collateralAsset.decimals} value={amount} onChange={setAmount}
        context={`How much ${mk.collateralAsset.symbol} to put up from your wallet.`} canReview={!!minor} onReview={() => setStep('review')} onClose={() => setStep('setup')} />
    )
  }
  if (!mk) return null
  return (
    <MoneyAction
      intent={['credit-open', accountId, marketId, mk.collateralAsset.symbol, minor]}
      conflictIsDefinitive
      title="Review credit line"
      lead="You put up as collateral"
      amount={<AmountDisplay size="lg" minor={minor} decimals={mk.collateralAsset.decimals} asset={mk.collateralAsset.symbol} />}
      rows={[
        { label: 'You can borrow', value: mk.loanAsset.symbol },
        { label: 'Into', value: acct ? accountName(acct) : accountId },
        { label: 'Up to', value: `${bpsPct(mk.lltvBps)} of collateral value` },
        { label: 'Borrow rate', value: `${pctN(mk.borrowApy)} a year` },
        { label: 'Network', value: chainName(mk.chain) },
      ]}
      warning="Collateral moves from your wallet into the lending market. If your loan grows too large compared to it, it can be sold."
      confirmLabel="Open credit line"
      run={(k) => bank.openLine({ accountId, marketId, collateral: { source: 'wallet', amountMinor: minor as string } }, k).then((r) => { submitted.current = true; return r })}
      successText="Your credit line is open."
      onClose={() => { if (submitted.current) onClose(); else setStep('amount') }}
    />
  )
}

const EVENT: Record<string, string> = {
  draw: 'Borrowed', borrow: 'Borrowed', repay: 'Repaid', open: 'Line opened', opened: 'Line opened', collateral_withdraw: 'Collateral withdrawn', withdraw_collateral: 'Collateral withdrawn',
  health_warning: 'Health warning', ltv_warning: 'Health warning', health_critical: 'Close to liquidation', liquidation: 'Collateral sold', liquidated: 'Collateral sold', interest: 'Interest added',
}

function plain(val: unknown): string {
  if (val === null || val === undefined) return '--'
  if (typeof val === 'boolean') return val ? 'Yes' : 'No'
  if (typeof val === 'number') return Number.isInteger(val) ? String(val) : val.toFixed(2)
  if (typeof val === 'object') return Object.entries(val as Record<string, unknown>).map(([k, x]) => `${humanizeKey(k)} ${plain(x)}`).join(', ')
  return String(val)
}

export function Credit() {
  const qc = useQueryClient()
  const [tab, setTab] = useState<'lines' | 'markets' | 'score' | 'recv'>('lines')
  const [chain, setChain] = useState('base')
  const [asset, setAsset] = useState('USDC')
  const lines = useCreditLines()
  const markets = useCreditMarkets(chain, asset)
  const events = useCreditEvents()
  const score = useCreditScore(asset, chain)
  const [act, setAct] = useState<{ v: CreditLineView; mode: Act } | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const current = (lines.data ?? []).find((l) => l.line.id === openId) ?? lines.data?.[0]
  return (
    <BankPage title="Borrow" flush>
      <TabBar label="Borrow sections" value={tab} onChange={setTab} tabs={[{ id: 'lines', label: 'My lines' }, { id: 'markets', label: 'Markets' }, { id: 'score', label: 'Credit score' }, { id: 'recv', label: 'Invoices' }]} />

      {tab === 'lines' && (
        <>
          <div className="pt-5">
            <QState query={lines} what="Couldn't load your credit lines." rows={2}
              isEmpty={(d) => d.length === 0}
              empty={<EmptyState icon="borrow" title="No credit lines yet" body="Put up crypto as collateral and borrow against it. You pay interest only on what you borrow." action={<Button variant="text" onClick={() => setOpening('')}>Open a credit line</Button>} />}>
              {(list) => (
                <div className="space-y-3">
                  {list.map((v) => v.line.id === current?.line.id
                    ? <LineBlock key={v.line.id} v={v} markets={markets.data} onAct={(mode) => setAct({ v, mode })} />
                    : <LineRow key={v.line.id} v={v} onOpen={() => setOpenId(v.line.id)} />)}
                  <div className="px-2"><Button variant="text" onClick={() => setOpening('')}>Open another line</Button></div>
                </div>
              )}
            </QState>
          </div>
          <Section title="Recent activity">
            <QState query={events} what="Couldn't load credit activity." rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="activity" title="No activity yet" body="Borrowing, repaying and health warnings will be listed here." />}>
              {(list) => <>{groupByDate(list, (e) => e.createdAt).map((g) => (
                <div key={g.label}>
                  <DateHeader>{g.label}</DateHeader>
                  {g.items.map((e) => <ListRow key={e.id} leading={<Avatar icon={e.type === 'repay' ? 'addMoney' : e.type === 'draw' || e.type === 'borrow' ? 'cashOut' : 'alert'} />} title={EVENT[e.type] ?? humanizeKey(e.type)} meta={rowTime(e.createdAt)} trailing={<StatusPill status={e.level} />} />)}
                </div>
              ))}</>}
            </QState>
          </Section>
        </>
      )}

      {tab === 'markets' && (
        <>
          <div className="px-4 pt-5 grid grid-cols-2 gap-3">
            <Field label="Network"><Input value={chain} onChange={(e) => setChain(e.target.value.toLowerCase())} autoCapitalize="none" /></Field>
            <Field label="Borrow asset"><Input value={asset} onChange={(e) => setAsset(e.target.value.toUpperCase())} autoCapitalize="characters" /></Field>
          </div>
          <Section>
            <div className="mt-4" />
            <QState query={markets} what="Couldn't load markets." rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="borrow" title="No markets for this pair" body="Try another network or borrow asset." />}>
              {(list) => <>{list.map((x) => (
                <ListRow key={x.marketId} onClick={() => setOpening(x.marketId)} leading={<Avatar text={x.collateralAsset.symbol} />} title={mLabel(x)}
                  meta={`Up to ${bpsPct(x.lltvBps)} of collateral · ${x.liquidityUsd === null ? 'liquidity unknown' : `$${Math.round(x.liquidityUsd).toLocaleString()} available`}`}
                  trailing={<><span className="bk-num text-[17px] leading-5 font-semibold">{pctN(x.borrowApy)}</span><span className="text-[12px] leading-4 text-[var(--bk-ink-2)]">a year</span></>} />
              ))}
              <div className="px-4 pt-4"><Button block variant="secondary" onClick={() => setOpening('')}>Open a credit line</Button></div></>}
            </QState>
          </Section>
        </>
      )}

      {tab === 'score' && (
        <>
          <div className="pt-5">
            <QState query={score} what="Couldn't load your credit score." rows={2}>
              {(s) => (
                <div className="px-4">
                  <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Your credit score</p>
                  <p className="bk-num text-[44px] leading-[48px] font-medium tracking-[-0.03em] text-[var(--bk-cream)]">{s.score}</p>
                  <p className="text-[15px] leading-5 mt-1"><span className="font-semibold">{humanizeKey(s.tier)}</span>{s.aprBps != null && <span className="text-[var(--bk-ink-2)]"> · about {bpsPct(s.aprBps)} a year on an unsecured line</span>}</p>
                  {s.factors && Object.keys(s.factors).length > 0 && (
                    <div className="mt-6">
                      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)] mb-1">What moves it</p>
                      {Object.entries(s.factors).map(([k, val]) => <ReviewRow key={k} label={humanizeKey(k)} value={plain(val)} />)}
                    </div>
                  )}
                  {s.computedAt && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] mt-3">Updated {longDate(s.computedAt)}</p>}
                </div>
              )}
            </QState>
          </div>
          <UnsecuredLine asset={asset} chain={chain} />
        </>
      )}

      {tab === 'recv' && <Receivables />}

      {act && <LineAction v={act.v} mode={act.mode} onClose={() => setAct(null)} />}
      {opening !== null && (markets.data
        ? <OpenLine markets={markets.data} initialMarket={opening} onClose={() => { setOpening(null); void qc.invalidateQueries({ queryKey: ['bank'] }) }} />
        : <Sheet title="Open a credit line" onClose={() => setOpening(null)}>{markets.isLoading ? <div className="py-6"><p className="text-[15px] text-[var(--bk-ink-2)]">Loading markets</p></div> : <p className="py-4 text-[15px] text-[var(--bk-ink-2)]">Couldn&apos;t load markets. <button type="button" className="text-[var(--bk-accent)] font-semibold min-h-[44px]" onClick={() => void markets.refetch()}>Try again</button></p>}</Sheet>)}
    </BankPage>
  )
}
