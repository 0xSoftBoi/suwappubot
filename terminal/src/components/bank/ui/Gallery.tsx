/** Local-only primitives gallery. Served by Vite dev at /src/components/bank/ui/gallery.html; not part of the production build. */
import { useState } from 'react'
import {
  ActionRow, AmountDisplay, AmountInput, BalanceHero, Button, ConfirmSheet, DateHeader, EmptyState, ErrorState, ListRow, Avatar,
  QRBlock, RecipientPicker, ResultView, ReviewRow, Section, Segmented, SkeletonList, StatusPill, Stepper, TabBar, Toast, TransactionRow, groupByDate, rowTime,
} from './index'
import { BankApiError } from '../../../lib/bankApi'

const h = (n: number) => new Date(Date.now() - n * 3600e3).toISOString()
const TX = [
  { id: '1', title: 'From @mika', minor: '125000000', dir: 'in' as const, status: 'confirmed', at: h(1), meta: 'Base' },
  { id: '2', title: 'Card at Figma', minor: '15000000', dir: 'out' as const, status: 'confirmed', at: h(3), meta: 'Card ····4242', icon: 'card' as const },
  { id: '3', title: 'To @oren.k', minor: '25500000', dir: 'out' as const, status: 'pending', at: h(5), meta: 'Tempo' },
  { id: '4', title: 'Yield from Steakhouse Prime', minor: '4123456', dir: 'in' as const, status: 'confirmed', at: h(27), meta: 'Savings', icon: 'earn' as const },
  { id: '5', title: 'To 0x12ab…9f3c', minor: '300000000', dir: 'out' as const, status: 'failed', at: h(30), meta: 'Base' },
  { id: '6', title: 'Card at Cloudflare', minor: '2499000', dir: 'out' as const, status: 'confirmed', at: h(80), meta: 'Card ····4242', icon: 'card' as const },
]

function Label({ children }: { children: string }) {
  return <p className="px-4 pt-10 pb-2 text-[11px] uppercase tracking-[0.08em] text-[var(--bk-ink-3)] bk-mono">{children}</p>
}

export function Gallery() {
  const view = new URLSearchParams(location.search).get('v') ?? 'home'
  const [amt, setAmt] = useState('25.5')
  const [seg, setSeg] = useState<'vaults' | 'positions' | 'sweep'>('vaults')
  const [tab, setTab] = useState('treasury')
  const [toast, setToast] = useState<string | null>(null)

  if (view === 'home') return (
    <div className="pb-16">
      <div className="flex items-center justify-between px-4 pt-5 pb-4">
        <h1 className="bk-display text-[22px] leading-7">Good evening, Mika</h1>
        <Avatar text="Mika" />
      </div>
      <BalanceHero label="Total in US dollars" minor="14814814746" decimals={6} asset="USDC" meta={<span><span className="text-[var(--bk-in)]">+$12.40</span> earned this month</span>} />
      <div className="mt-5"><ActionRow actions={[{ label: 'Send', icon: 'send', onClick: () => {} }, { label: 'Receive', icon: 'receive', onClick: () => {} }, { label: 'Convert', icon: 'convert', onClick: () => {} }, { label: 'More', icon: 'more', onClick: () => {} }]} /></div>
      <Section title="Needs you">
        <ListRow leading={<Avatar icon="inbox" />} title="Payroll run for November" meta="1 of 2 approvals" trailing={<><AmountDisplay minor="1000000000" decimals={6} asset="USDC" /><StatusPill status="needs_approval" /></>} onClick={() => {}} />
        <ListRow leading={<Avatar text="Lumen Studio" />} title="Invoice to Lumen Studio" meta="Due 15 Dec" trailing={<><AmountDisplay minor="1250000000" decimals={6} asset="USDC" /><StatusPill status="overdue" /></>} onClick={() => {}} />
      </Section>
      <Section title="Accounts" action={<Button variant="text">Open account</Button>}>
        <ListRow leading={<Avatar text="Main" />} title="Main" meta="USDC on Base" trailing={<AmountDisplay minor="9214560000" decimals={6} asset="USDC" />} onClick={() => {}} />
        <ListRow leading={<Avatar text="Savings" />} title="Savings" meta="USDC on Base · earning 4.1%" trailing={<AmountDisplay minor="5600254746" decimals={6} asset="USDC" />} onClick={() => {}} />
      </Section>
      <Section title="Activity" action={<Button variant="text">See all</Button>}>
        {groupByDate(TX, (t) => t.at).map((g) => (
          <div key={g.label}>
            <DateHeader>{g.label}</DateHeader>
            {g.items.map((t) => <TransactionRow key={t.id} title={t.title} meta={`${rowTime(t.at)} · ${t.meta}`} minor={t.minor} decimals={6} asset="USDC" direction={t.dir} status={t.status} icon={t.icon} onClick={() => {}} />)}
          </div>
        ))}
      </Section>
    </div>
  )

  if (view === 'send') return (
    <div className="pt-5 pb-10">
      <div className="mb-5"><Stepper step={2} total={3} title="Amount" /></div>
      <div className="px-4 pb-4 flex items-center gap-3"><Avatar text="oren" /><div><p className="text-[15px] font-medium">@oren.k</p><p className="text-[13px] text-[var(--bk-ink-2)]">Oren Kaspi · on Suwappu</p></div></div>
      <AmountInput value={amt} onChange={setAmt} asset="USDC" decimals={6} availableMinor="9214560000" account={{ label: 'Main', onPick: () => {} }} helper="Fee about $0.01 · arrives in about 10 seconds" />
    </div>
  )

  if (view === 'confirm') return (
    <div className="h-[100dvh]">
      <ConfirmSheet title="Review" lead="You send" amount={<AmountDisplay size="lg" minor="25500000" decimals={6} asset="USDC" />}
        recipient={<div className="flex items-center gap-3 py-2"><Avatar text="oren" /><div><p className="text-[15px] font-medium">@oren.k</p><p className="text-[13px] text-[var(--bk-ink-2)]">First time sending to Oren</p></div></div>}
        warning="You haven't sent to this person before. Check the username." confirmLabel="Send $25.50" onConfirm={() => {}} onEdit={() => {}}>
        <ReviewRow label="Fee" value={<AmountDisplay minor="12000" decimals={6} asset="USDC" />} />
        <ReviewRow label="They get" value={<AmountDisplay minor="25488000" decimals={6} asset="USDC" />} strong />
        <ReviewRow label="Network" value="Tempo" />
        <ReviewRow label="Arrives" value="About 10 seconds" />
      </ConfirmSheet>
    </div>
  )

  if (view === 'result') return (
    <ResultView outcome="done" amount={<AmountDisplay size="lg" minor="25500000" decimals={6} asset="USDC" />} sentence="Sent to @oren.k. It arrived on Tempo in 4 seconds." onDone={() => {}} secondary={<><Button variant="text">Share receipt</Button><Button variant="text">View details</Button></>} />
  )

  if (view === 'receive') return (
    <div className="pt-5 pb-10">
      <div className="px-4 pb-5"><Segmented label="Receive" options={[{ id: 'vaults', label: 'Crypto' }, { id: 'positions', label: 'Bank transfer' }]} value={seg === 'sweep' ? 'vaults' : seg} onChange={(v) => setSeg(v)} /></div>
      <QRBlock value="ethereum:0x8a3F21c0D9e4b7a6F0c2E1d5B3a9C7e4F6d2B1a0@8453" address="0x8a3F21c0D9e4b7a6F0c2E1d5B3a9C7e4F6d2B1a0" network="Only send USDC on Base to this address." onCopy={() => setToast('Address copied')} onShare={() => {}} />
      <Toast message={toast} onDone={() => setToast(null)} />
    </div>
  )

  if (view === 'picker') return <div className="pt-5"><RecipientPicker recent={[{ id: 'a', name: 'Oren Kaspi', handle: '@oren.k' }, { id: 'b', name: 'Lumen Studio', address: '0x12ab34cd56ef7890a1b2c3d4e5f60718293a9f3c' }]} saved={[{ id: 'c', name: 'Ines Duarte', handle: '@ines' }]} onPick={() => {}} onClaimLink={() => {}} /></div>

  // states
  return (
    <div className="pb-16">
      <Label>TabBar (5+ sections)</Label>
      <TabBar label="Business" tabs={[{ id: 'treasury', label: 'Treasury' }, { id: 'send', label: 'Send' }, { id: 'approvals', label: 'Approvals' }, { id: 'members', label: 'Members' }, { id: 'bills', label: 'Bills' }, { id: 'vendors', label: 'Vendors' }]} value={tab} onChange={setTab} />
      <Label>Segmented (2-4)</Label>
      <div className="px-4"><Segmented label="Earn" options={[{ id: 'vaults', label: 'Vaults' }, { id: 'positions', label: 'My positions' }, { id: 'sweep', label: 'Auto-sweep' }]} value={seg} onChange={setSeg} /></div>
      <Label>Status pills (done renders nothing)</Label>
      <div className="px-4 flex flex-wrap gap-2">{['pending', 'needs_approval', 'failed', 'funded', 'frozen', 'overdue', 'partial', 'draft', 'confirmed'].map((s) => <StatusPill key={s} status={s} />)}</div>
      <Label>Buttons</Label>
      <div className="px-4 flex flex-col gap-2"><Button block>Send $25.50</Button><Button block disabled>Review</Button><Button block loading>Sending</Button><Button block variant="secondary">Add money</Button><div className="flex gap-2"><Button variant="text">See all</Button><Button variant="destructive">Cancel card</Button></div></div>
      <Label>Loading</Label>
      <SkeletonList rows={3} />
      <Label>Empty</Label>
      <EmptyState icon="card" title="No cards yet" body="Issue a virtual card that spends from Main. You set the limits." action={<Button variant="text">Issue a card</Button>} />
      <Label>Error</Label>
      <ErrorState what="Couldn't load your cards." error={new BankApiError('upstream unavailable', 502, 'UPSTREAM')} onRetry={() => {}} />
      <Label>Amount precision</Label>
      <div className="px-4 flex flex-col gap-1">
        <AmountDisplay size="md" minor="1234567891" decimals={6} asset="USDC" />
        <AmountDisplay size="md" minor="41234567890000000" decimals={18} asset="ETH" />
        <AmountDisplay size="md" minor="1234567891" decimals={6} asset="USDC" full />
      </div>
    </div>
  )
}
