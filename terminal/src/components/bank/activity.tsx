import { useState } from 'react'
import { a11yToast } from '@/lib/a11yToast'
import type { BankAccount, BankAsset, BankTransfer, LedgerEntry } from '../../lib/bankApi'
import { AmountDisplay, Button, ReviewRow, Sheet, TransactionRow, amountParts, chainName, rowTime, shortAddress, statusLabel, type Direction, type IconName } from './ui'

/** Decimals for a transfer's asset, from the user's accounts first, then the asset catalogue. null when unknown (renders "--"). */
export function decimalsFor(asset: string, chain: string, accounts?: BankAccount[], assets?: BankAsset[]): number | null {
  return accounts?.find((a) => a.asset === asset && a.chain === chain)?.decimals ?? assets?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? null
}

const TITLES: Record<string, [out: string, inn: string, icon?: IconName]> = {
  internal: ['Sent', 'Received'], send: ['Sent', 'Received'], receive: ['Sent', 'Received'],
  onchain: ['Sent to address', 'Received', 'link'], remittance: ['Sent by link', 'Claimed'], earn: ['Moved to savings', 'Moved from savings', 'earn'],
  credit: ['Repaid', 'Borrowed', 'borrow'], card: ['Card payment', 'Card refund', 'card'], fx: ['Converted', 'Converted', 'convert'],
  payout: ['Payout', 'Payout'], payroll: ['Payroll', 'Payroll', 'people'], escrow: ['Held in escrow', 'Released from escrow'], virtual: ['Sent', 'Added from a bank', 'bank'],
}

export interface TransferView { title: string; direction: Direction; icon?: IconName; own: boolean }

/** Human title and direction from the real transfer + the user's account ids. */
export function describeTransfer(t: BankTransfer, mine: Set<string>): TransferView {
  const from = !!t.fromAccount && mine.has(t.fromAccount)
  const to = !!t.toAccount && mine.has(t.toAccount)
  const own = from && to
  const direction: Direction = own ? (t.type === 'receive' ? 'in' : 'out') : to ? 'in' : 'out'
  if (own) return { title: 'Between your accounts', direction, icon: 'convert', own }
  const row = TITLES[t.type] ?? ['Sent', 'Received']
  const addr = t.toExternal?.address
  const title = direction === 'out' && addr && t.type !== 'card' ? `To ${shortAddress(addr)}` : direction === 'out' ? row[0] : row[1]
  return { title, direction, icon: row[2], own }
}

export function TransferRow({ t, mine, decimals, onOpen }: { t: BankTransfer; mine: Set<string>; decimals: number | null; onOpen: () => void }) {
  const v = describeTransfer(t, mine)
  return (
    <TransactionRow title={v.title} meta={`${rowTime(t.createdAt)} · ${chainName(t.chain)}`} minor={t.amountMinor} decimals={decimals} asset={t.asset} direction={v.direction} status={t.status} icon={v.icon} onClick={onOpen} />
  )
}

const TECHNICAL = /_|minor|upstream|undefined|\[|\{/i
const when = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

/** Detail sheet: the amount at full precision on demand, status in words, and the references. */
export function TransferDetail({ t, mine, decimals, accounts, onClose }: { t: BankTransfer; mine: Set<string>; decimals: number | null; accounts?: BankAccount[]; onClose: () => void }) {
  const [exact, setExact] = useState(false)
  const v = describeTransfer(t, mine)
  const label = (id?: string | null) => (id ? accounts?.find((a) => a.id === id)?.label || undefined : undefined)
  const copy = async (s: string) => { try { await navigator.clipboard.writeText(s); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the text and copy it manually.') } }
  return (
    <Sheet title={v.title} onClose={onClose}>
      <div className="pb-3 flex flex-col items-start gap-1">
        <AmountDisplay size="lg" minor={t.amountMinor} decimals={decimals} asset={t.asset} full={exact} />
        <Button variant="text" onClick={() => setExact((x) => !x)} className="!-ml-2 !min-h-[36px]">{exact ? 'Show rounded amount' : 'Show exact amount'}</Button>
      </div>
      <ReviewRow label="Status" value={statusLabel(t.status) ?? 'Complete'} />
      <ReviewRow label="Date" value={when(t.createdAt)} />
      <ReviewRow label="Network" value={chainName(t.chain)} />
      {label(t.fromAccount) && <ReviewRow label="From" value={label(t.fromAccount)} />}
      {label(t.toAccount) && <ReviewRow label="To" value={label(t.toAccount)} />}
      {t.toExternal?.address && <ReviewRow label="To address" value={<span className="bk-mono text-[13px] break-all">{t.toExternal.address}</span>} />}
      {t.memo && !TECHNICAL.test(t.memo) && <ReviewRow label="Note" value={t.memo} />}
      {t.status === 'failed' && t.failureReason && !TECHNICAL.test(t.failureReason) && <ReviewRow label="Reason" value={t.failureReason} />}
      {t.txHash && <ReviewRow label="Transaction" value={<button type="button" onClick={() => void copy(t.txHash as string)} className="bk-focus bk-mono text-[13px] min-h-[24px]">{shortAddress(t.txHash)}</button>} />}
    </Sheet>
  )
}

/** Statement entry row (ledger leg) with a human title. */
export function LedgerRow({ e, decimals, onOpen }: { e: LedgerEntry; decimals: number | null; onOpen?: () => void }) {
  const credit = e.direction === 'credit'
  const phase = e.phase === 'fee' ? 'Fee' : null
  const title = phase ?? (credit ? 'Money in' : 'Money out')
  const bal = e.balanceAfter ? ` · Balance ${balanceText(e.balanceAfter, decimals, e.asset)}` : ''
  return <TransactionRow title={title} meta={`${rowTime(e.createdAt)}${bal}`} minor={e.amountMinor} decimals={decimals} asset={e.asset} direction={credit ? 'in' : 'out'} avatar={credit ? 'In' : 'Out'} icon={credit ? 'receive' : 'send'} onClick={onOpen} />
}

export function balanceText(minor: string, decimals: number | null, asset: string): string {
  const p = amountParts(minor, decimals, asset)
  return p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : '--'
}
