import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { bank, transferIdOf, formatMinor, parseToMinor, type EarnPosition, type Vault } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useEarnHistory, useEarnPositions, useEarnSettings, useVaults } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, Field, Input } from '../../components/bank/BankUI'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanizeKey } from '../../components/bank/humanError'
import { AmountSheet, QState } from '../../components/bank/GrowSpend'
import { accountName, moneyText, exactMoneyText } from '../../components/bank/format'
import { Switch } from '../../components/bank/ui'
import { AccountSelect } from '../../components/bank/AccountSelect'
import { AmountDisplay, Avatar, Button, DateHeader, EmptyState, Icon, ListRow, ReviewRow, Section, Segmented, Sheet, Skeleton, StatusPill, chainName, groupByDate, rowTime, shortAddress, useHideBalances } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

const pct = (n: number | null | undefined) => (n === null || n === undefined ? '--' : `${n.toFixed(2)}%`)
/** Vault names lead with the curator ("Steakhouse USDC"), which is what tells vaults apart. */
const curatorOf = (name: string) => name.split(/\s+/)[0] ?? name
const trimNum = (minor: string, dec: number) => formatMinor(minor, dec, { minFrac: 0, maxFrac: dec }).replace(/,/g, '')

type Mode = 'deposit' | 'withdraw'

/** Server (BankEarnService) accepts only checking/treasury source accounts. */
const isEarnSource = (a: { kind: string }) => a.kind === 'checking' || a.kind === 'treasury'

/** Signed money text: yield can be negative (value below principal). `plus` prefixes gains with "+". */
function signedMoney(minor: string, dec: number | null | undefined, asset?: string | null, plus = false): string {
  if (minor.startsWith('-')) return `-${moneyText(minor.slice(1), dec, asset)}`
  return `${plus ? '+' : ''}${moneyText(minor, dec, asset)}`
}

/** Enter amount, review (MoneyAction), result. Same requests as before; idempotency intent is the explicit fingerprint ['earn', mode, accountId, vault.address, chain, asset, all ? 'all' : minor] restored from the pre-redesign code. */
function MoveFlow({ mode, vault, accountId, position, onClose }: { mode: Mode; vault: Vault; accountId: string; position?: EarnPosition; onClose: () => void }) {
  const accounts = useBankAccounts()
  const acct = accounts.data?.find((a) => a.id === accountId)
  const [amount, setAmount] = useState('')
  const [all, setAll] = useState(false)
  const [review, setReview] = useState(false)
  const submitted = useRef(false)
  const minor = parseToMinor(amount, vault.decimals)
  const label = mode === 'deposit' ? 'Deposit' : 'Withdraw'
  const shownMinor = all ? position?.valueMinor ?? null : minor
  const where = acct ? `${accountName(acct)} · ${acct.asset} on ${chainName(acct.chain)}` : accountId

  if (!review) {
    return (
      <AmountSheet
        title={label} asset={vault.asset} decimals={vault.decimals} value={amount}
        onChange={(v) => { setAmount(v); setAll(false) }}
        availableMinor={mode === 'deposit' ? acct?.balanceMinor : position?.valueMinor}
        context={<><span className="text-[var(--bk-ink)] font-medium break-words">{vault.name}</span>{' · '}{pct(vault.netApy)} a year</>}
        allLabel={mode === 'withdraw' && position ? `Withdraw everything (${moneyText(position.valueMinor, vault.decimals, vault.asset)})` : undefined}
        onAll={mode === 'withdraw' && position ? () => { setAll(true); setAmount(trimNum(position.valueMinor, vault.decimals)) } : undefined}
        canReview={all || !!minor} onReview={() => setReview(true)} onClose={onClose}
      />
    )
  }
  return (
    <MoneyAction
      intent={['earn', mode, accountId, vault.address, vault.chain, vault.asset, all ? 'all' : minor]}
      title={`Review ${label.toLowerCase()}`}
      lead={mode === 'deposit' ? 'You deposit' : 'You withdraw'}
      amount={<AmountDisplay size="lg" minor={shownMinor} decimals={vault.decimals} asset={vault.asset} />}
      rows={[
        { label: 'Vault', value: vault.name },
        { label: 'Network', value: chainName(vault.chain) },
        { label: 'Net rate', value: `${pct(vault.netApy)} a year` },
        { label: 'Vault fee', value: `${vault.feePct}%` },
        { label: mode === 'deposit' ? 'From' : 'To', value: where },
      ]}
      note={mode === 'deposit' ? 'The rate is paid by borrowers and changes over time. It is not guaranteed.' : undefined}
      confirmLabel={`${label} ${exactMoneyText(shownMinor, vault.decimals, vault.asset)}`}
      run={(k) => {
        const p = mode === 'deposit'
          ? bank.earnDeposit({ accountId, vault: vault.address, amountMinor: minor as string }, k)
          : bank.earnWithdraw({ accountId, vault: vault.address, ...(all ? { all: true } : { amountMinor: minor as string }) }, k)
        return p.then((r) => { submitted.current = true; return r })
      }}
      trackId={transferIdOf.earn}
      renderResult={(r) => (r?.operation?.failureReason ? <p className="px-4 text-[13px] text-[var(--bk-ink-2)]">The vault could not complete this. Your money has not moved.</p> : null)}
      successText={mode === 'deposit' ? `Deposited into ${vault.name}. It shows under Positions.` : `Withdrawn from ${vault.name}.`}
      onClose={() => { if (submitted.current) onClose(); else setReview(false) }}
    />
  )
}

function VaultSheet({ vault, position, onMove, onClose }: { vault: Vault; position?: EarnPosition; onMove: (m: Mode) => void; onClose: () => void }) {
  const d = vault.decimals
  return (
    <Sheet
      title={vault.name} onClose={onClose}
      footer={<div className="grid grid-cols-2 gap-2"><Button block onClick={() => onMove('deposit')}>Deposit</Button><Button block variant="secondary" onClick={() => onMove('withdraw')}>Withdraw</Button></div>}
    >
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{vault.asset} on {chainName(vault.chain)}</p>
      <p className="mt-4 bk-num text-[44px] leading-[48px] font-medium tracking-[-0.03em]">{pct(vault.netApy)}</p>
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">a year, after the vault takes {vault.feePct}%. Paid by borrowers, so it can go down. Not guaranteed.</p>
      <div className="mt-4">
        {position && <ReviewRow label="Your balance" value={<AmountDisplay minor={position.valueMinor} decimals={d} asset={vault.asset} />} strong />}
        {position && <ReviewRow label="Earned so far" value={<span className={position.yieldMinor.startsWith('-') ? undefined : 'text-[var(--bk-in)]'}>{signedMoney(position.yieldMinor, d, vault.asset)}</span>} />}
        {position && <ReviewRow label="You put in" value={<AmountDisplay minor={position.principalMinor} decimals={d} asset={vault.asset} />} />}
        <ReviewRow label="Gross rate" value={`${pct(vault.apy)} a year`} />
        <ReviewRow label="Vault fee" value={`${vault.feePct}%`} />
        <ReviewRow label="Held in this vault" value={moneyText(vault.totalAssetsMinor, d, vault.asset, true)} />
      </div>
    </Sheet>
  )
}

function VaultPicker({ vaults, value, onPick, onClose }: { vaults: Vault[]; value: string; onPick: (a: string) => void; onClose: () => void }) {
  return (
    <Sheet title="Choose a vault" onClose={onClose}>
      <div className="-mx-5">
        {vaults.map((v) => <ListRow key={v.address} onClick={() => { onPick(v.address); onClose() }} leading={<Avatar text={curatorOf(v.name)} />} title={v.name} meta={`${curatorOf(v.name)} · ${chainName(v.chain)}`} trailing={<><span className="bk-num text-[15px] font-semibold">{pct(v.netApy)}</span>{v.address === value && <Icon name="check" size={16} className="text-[var(--bk-accent)]" />}</>} />)}
      </div>
    </Sheet>
  )
}

const OP: Record<string, string> = { deposit: 'Deposit', withdraw: 'Withdrawal', withdrawal: 'Withdrawal', sweep: 'Auto-sweep', auto_sweep: 'Auto-sweep' }

export function Earn() {
  const qc = useQueryClient()
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const [hidden] = useHideBalances()
  const [accountId, setAccountId] = useState('')
  const [tab, setTab] = useState<'vaults' | 'positions' | 'auto'>('vaults')
  const acct = accounts.data?.find((a) => a.id === accountId)
  const vaults = useVaults(acct?.asset, acct?.chain)
  const positions = useEarnPositions()
  const settings = useEarnSettings()
  const history = useEarnHistory()
  const [sel, setSel] = useState<{ vault: Vault; position?: EarnPosition } | null>(null)
  const [move, setMove] = useState<{ mode: Mode; vault: Vault; position?: EarnPosition } | null>(null)
  const [pickVault, setPickVault] = useState(false)
  const [sweepVault, setSweepVault] = useState('')
  const [floor, setFloor] = useState('')

  // Only checking/treasury accounts can fund Earn (the API rejects savings, credit, pool, escrow).
  const earnable = useMemo(() => (accounts.data ?? []).filter(isEarnSource), [accounts.data])
  // First usable account is preselected so Earn never opens on a dead end; none usable leaves it unset.
  useEffect(() => {
    if (!accountId && earnable.length) setAccountId(earnable[0].id)
  }, [earnable, accountId])
  // The vault list is per account (asset + chain): a vault chosen for another account must not be submitted for this one.
  useEffect(() => {
    const s = settings.data?.find((x) => x.accountId === accountId)
    const list = vaults.data ?? []
    setSweepVault((prev) => (prev && list.some((v) => v.address === prev) ? prev : list.find((v) => s && v.address.toLowerCase() === s.vault.toLowerCase())?.address ?? ''))
  }, [accountId, settings.data, vaults.data])

  const floorMinor = acct?.decimals != null ? (floor === '0' || floor === '0.0' ? '0' : parseToMinor(floor, acct.decimals)) : null
  const save = useMutation({
    mutationFn: (enabled: boolean) => bank.setEarnSettings({ accountId, vault: sweepVault, enabled, floorMinor: floorMinor as string }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'earn-settings'] }); a11yToast.success('Auto-sweep settings saved') },
  })

  const list = vaults.data ?? []
  const vaultByAddr = useMemo(() => new Map(list.map((v) => [v.address.toLowerCase(), v])), [list])
  const accDec = (id: string) => accounts.data?.find((a) => a.id === id)?.decimals
  const posDec = (p: EarnPosition) => accDec(p.checkingAccountId) ?? vaultByAddr.get(p.vault.toLowerCase())?.decimals ?? null
  const posOf = (v: Vault) => positions.data?.find((p) => p.vault.toLowerCase() === v.address.toLowerCase())
  const nameOf = (addr: string) => vaultByAddr.get(addr.toLowerCase())?.name ?? `Vault ${shortAddress(addr)}`

  // Totals per asset (never added across assets).
  const totals = useMemo(() => {
    const g = new Map<string, { asset: string; dec: number; value: bigint; yld: bigint; weighted: number }>()
    for (const p of positions.data ?? []) {
      const dec = posDec(p)
      if (dec === null || dec === undefined || !/^\d+$/.test(p.valueMinor) || !/^-?\d+$/.test(p.yieldMinor)) continue
      const e = g.get(p.asset) ?? { asset: p.asset, dec, value: 0n, yld: 0n, weighted: 0 }
      e.value += BigInt(p.valueMinor); e.yld += BigInt(p.yieldMinor)
      if (p.apy != null) e.weighted += p.apy * Number(p.valueMinor)
      g.set(p.asset, e)
    }
    return [...g.values()]
  }, [positions.data, accounts.data, vaults.data]) // eslint-disable-line react-hooks/exhaustive-deps
  const best = list.reduce<number | null>((m, v) => (v.netApy != null && (m === null || v.netApy > m) ? v.netApy : m), null)

  return (
    <BankPage title="Earn" flush>
      <div className="px-4 pb-2">
        {positions.isLoading && <div className="space-y-2 pt-2"><Skeleton className="h-3.5 w-24" /><Skeleton className="h-7 w-40" /></div>}
        {totals.map((t) => (
          <div key={t.asset} className="pt-2 pb-3">
            <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Earning now</p>
            <AmountDisplay size="hero" minor={t.value.toString()} decimals={t.dec} asset={t.asset} hidden={hidden} />
            <p className="mt-1 text-[13px] leading-[18px]"><span className={t.yld < 0n ? 'text-[var(--bk-ink-2)] font-medium' : 'text-[var(--bk-in)] font-medium'}>{signedMoney(t.yld.toString(), t.dec, t.asset, true)} {t.yld < 0n ? 'so far' : 'earned so far'}</span>{t.value > 0n && t.weighted > 0 && <span className="text-[var(--bk-ink-2)]"> · {(t.weighted / Number(t.value)).toFixed(2)}% a year</span>}</p>
          </div>
        ))}
        {positions.isSuccess && totals.length === 0 && (
          <div className="pt-2 pb-3">
            <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{best !== null ? 'Best rate right now' : 'Earn on idle money'}</p>
            {best !== null ? <p className="bk-num text-[44px] leading-[48px] font-medium tracking-[-0.03em]">{pct(best)}<span className="text-[15px] ml-2 text-[var(--bk-ink-2)] tracking-normal">a year</span></p> : <p className="text-[15px] leading-5 text-[var(--bk-ink-2)] mt-1">Pick an account to see the rates on offer.</p>}
          </div>
        )}
      </div>

      <div className="px-4 pb-4">
        {accounts.isLoading ? <Skeleton className="h-12 w-full !rounded-[12px]" /> : (
          <AccountSelect label="Earn from" accounts={earnable} value={accountId} onChange={setAccountId} hideBalance={hidden} />
        )}
        {accounts.isError && <ErrorBox error={accounts.error} onRetry={() => void accounts.refetch()} />}
      </div>

      <div className="px-4"><Segmented label="Earn sections" value={tab} onChange={setTab} options={[{ id: 'vaults', label: 'Vaults' }, { id: 'positions', label: 'Positions' }, { id: 'auto', label: 'Auto-sweep' }]} /></div>

      {tab === 'vaults' && (
        <Section>
          {accounts.isSuccess && accounts.data.length === 0 ? (
            <EmptyState icon="bank" title="Open an account first" body="Vaults are matched to the money in an account." action={<Button variant="text" onClick={() => nav('/bank')}>Go to accounts</Button>} />
          ) : !acct ? null : (
            <QState query={vaults} what="Couldn't load vaults." rows={4} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="earn" title={`No vaults for ${acct.asset} on ${chainName(acct.chain)}`} body="Try an account in another currency or network." />}>
              {(l) => <>{l.map((v) => (
                <ListRow key={v.address} onClick={() => setSel({ vault: v, position: posOf(v) })} leading={<Avatar text={curatorOf(v.name)} />} title={v.name} meta={`${curatorOf(v.name)} · ${chainName(v.chain)}`}
                  trailing={<><span className="bk-num text-[17px] leading-5 font-semibold">{pct(v.netApy)}</span><span className="text-[12px] leading-4 text-[var(--bk-ink-2)]">net of {v.feePct}% fee</span></>} />
              ))}</>}
            </QState>
          )}
        </Section>
      )}

      {tab === 'positions' && (
        <>
          <Section>
            <QState query={positions} what="Couldn't load your positions." rows={2} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="earn" title="Nothing earning yet" body="Money in a vault earns the rate shown, paid by borrowers. It can go down." action={<Button variant="text" onClick={() => setTab('vaults')}>See vaults</Button>} />}>
              {(l) => <>{l.map((p) => {
                const v = vaultByAddr.get(p.vault.toLowerCase())
                const dec = posDec(p)
                return (
                  <ListRow key={p.savingsAccountId + p.vault} onClick={v ? () => setSel({ vault: v, position: p }) : undefined} chevron={false}
                    leading={<Avatar icon="earn" />} title={nameOf(p.vault)}
                    meta={<>Earned <span className={p.yieldMinor.startsWith('-') ? undefined : 'text-[var(--bk-in)]'}>{signedMoney(p.yieldMinor, dec, p.asset)}</span> · {pct(p.apy)} a year</>}
                    trailing={<AmountDisplay minor={p.valueMinor} decimals={dec} asset={p.asset} hidden={hidden} />} />
                )
              })}</>}
            </QState>
          </Section>
          <Section title="Recent activity">
            <QState query={history} what="Couldn't load recent activity." rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="activity" title="No activity yet" body="Deposits and withdrawals will be listed here." />}>
              {(ops) => <>{groupByDate(ops, (o) => o.createdAt ?? new Date().toISOString()).map((g) => (
                <div key={g.label}>
                  <DateHeader>{g.label}</DateHeader>
                  {g.items.map((o) => <ListRow key={o.id} leading={<Avatar icon={o.kind === 'withdraw' ? 'cashOut' : 'addMoney'} />} title={OP[o.kind] ?? humanizeKey(o.kind)} meta={`${nameOf(o.vault)}${o.createdAt ? ' · ' + rowTime(o.createdAt) : ''}`} trailing={<StatusPill status={o.status} />} />)}
                </div>
              ))}</>}
            </QState>
          </Section>
        </>
      )}

      {tab === 'auto' && (
        <>
          <div className="px-4 pt-5">
            <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Keep a minimum in the account. Anything above it moves into your chosen vault automatically, so idle money keeps earning.</p>
          </div>
          {!acct ? <EmptyState icon="earn" title="Choose an account" body="Auto-sweep is set per account." /> : (
            <div className="mt-4">
              <ListRow onClick={() => setPickVault(true)} leading={<Avatar icon="earn" />} title="Vault" meta={sweepVault ? nameOf(sweepVault) : list.length ? 'Choose a vault' : vaults.isLoading ? 'Loading vaults' : 'No vaults for this account'} chevron />
              <div className="px-4 py-3"><Field label={`Keep at least (${acct.asset})`} hint="Only the balance above this amount is swept."><Input inputMode="decimal" autoComplete="off" placeholder="0.00" value={floor} onChange={(e) => setFloor(e.target.value.replace(',', '.'))} className="bk-num" /></Field></div>
              {(() => {
                const on = !!settings.data?.find((s) => s.accountId === accountId && s.enabled)
                const ready = !!sweepVault && !!floorMinor
                return (
                  <>
                    <div className="flex items-center gap-3 px-4 min-h-[60px]">
                      <span className="flex-1 min-w-0"><span className="block text-[15px] leading-5 font-medium">Sweep extra money</span><span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{on ? 'On for this account' : ready ? 'Off. Switch on to start.' : 'Pick a vault and a minimum first.'}</span></span>
                      <Switch on={on} label="Auto-sweep" disabled={!ready || save.isPending} onChange={(v) => save.mutate(v)} />
                    </div>
                    {save.isError && <div className="px-4"><ErrorBox error={save.error} /></div>}
                  </>
                )
              })()}
            </div>
          )}
          <Section title="Where it is on">
            <QState query={settings} what="Couldn't load auto-sweep settings." rows={2} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="earn" title="Auto-sweep is off" body="Set a vault and a minimum above to turn it on." />}>
              {(l) => <>{l.map((s) => {
                const a = accounts.data?.find((x) => x.id === s.accountId)
                return <ListRow key={s.accountId} leading={<Avatar text={a ? accountName(a) : 'A'} />} title={a ? accountName(a) : 'Account'} meta={nameOf(s.vault)} trailing={s.enabled ? <span className="text-[13px] font-medium text-[var(--bk-in)]">On</span> : <StatusPill status="paused" label="Off" />} />
              })}</>}
            </QState>
          </Section>
        </>
      )}

      {sel && !move && <VaultSheet vault={sel.vault} position={sel.position} onClose={() => setSel(null)} onMove={(m) => { setMove({ mode: m, vault: sel.vault, position: sel.position }); setSel(null) }} />}
      {move && acct && <MoveFlow {...move} accountId={accountId} onClose={() => setMove(null)} />}
      {pickVault && <VaultPicker vaults={list} value={sweepVault} onPick={setSweepVault} onClose={() => setPickVault(false)} />}
    </BankPage>
  )
}
