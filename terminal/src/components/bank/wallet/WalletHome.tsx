import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useAccount } from 'wagmi'
import { formatMinor, type WalletChainBalances } from '../../../lib/bankApi'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { BankShell } from '../BankShell'
import { Icon, Skeleton, ErrorState } from '../ui'
import { Card, Notice } from './WalletKit'
import { ageText, useNow, useWalletBalances, useWalletMode } from './walletTx'
import { networkName, shortAddr } from './walletUtil'

/** Native balance: no fiat-style padding, up to 6 decimals, trimmed; dust shown as "<0.000001". */
function nativeAmt(wei: string): string {
  const f = formatMinor(wei, 18, { minFrac: 0, maxFrac: 6 })
  return f === '0' && /^[1-9]/.test(wei) ? '<0.000001' : f
}

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false)
  return <button type="button" className="bk-focus min-h-[44px] px-2 text-[14px] font-semibold text-[var(--bk-accent)]" onClick={() => { void navigator.clipboard?.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }) }}>{done ? 'Copied' : 'Copy'}</button>
}
const act = 'bk-press bk-focus flex-1 min-w-[120px] h-12 rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] hover:bg-[var(--bk-sunk)] inline-flex items-center justify-center gap-2 text-[15px] font-semibold'

function ChainBlock({ c }: { c: WalletChainBalances }) {
  const name = networkName(c.chainId)
  if (c.status === 'unavailable') return (
    <div className="py-3 border-t border-[var(--bk-line)]" data-testid={`chain-${c.chainId}-unavailable`}>
      <p className="text-[14px] leading-5 font-semibold">{name}</p>
      <p role="status" className="text-[13px] leading-[18px] text-[var(--bk-pending)]">Can't read {name} right now. Balances on {name} are not shown, and are not zero.</p>
    </div>
  )
  const rows = c.assets.filter((a) => BigInt(a.balanceMinor) > 0n)
  return (
    <div className="py-3 border-t border-[var(--bk-line)]" data-testid={`chain-${c.chainId}`}>
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-[14px] leading-5 font-semibold">{name}</p>
        {c.blockNumber && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] bk-num">block {BigInt(c.blockNumber).toLocaleString('en-US')}</p>}
      </div>
      {rows.map((a) => (
        <div key={a.tokenAddress} className="mt-2 flex items-start justify-between gap-3" data-testid={`bal-${c.chainId}-${a.asset}`}>
          <div className="min-w-0"><p className="text-[15px] leading-5 font-medium">{a.asset}</p><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">{name}</p></div>
          <div className="text-right min-w-0">
            <p className="bk-num text-[15px] leading-5 font-semibold break-all" data-minor={a.balanceMinor}>{formatMinor(a.balanceMinor, a.decimals, { maxFrac: a.decimals })} {a.asset}</p>
            <p className="bk-num text-[12px] leading-4 text-[var(--bk-ink-2)]">{a.reporting ? `$${formatMinor(a.reporting.valueMinor, 2, { minFrac: 2, maxFrac: 2 })}${a.reporting.assumedPeg ? ' (assumed $1)' : ''}` : 'No price'}</p>
          </div>
        </div>
      ))}
      {rows.length === 0 && <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">No supported tokens here.</p>}
      {c.native && <p className="mt-2 text-[12px] leading-4 text-[var(--bk-ink-2)]">For fees: <span className="bk-num">{nativeAmt(c.native.balanceWei)} {c.native.nativeAsset}</span>{c.native.lowForSend && <span className="font-semibold text-[var(--bk-pending)]"> · Needs {c.native.nativeAsset} to send</span>}</p>}
    </div>
  )
}

/** "Your wallet" home: the wallet's own balances (read from the network), kept apart from the optional Suwappu account. */
export function WalletHome() {
  const s = useBankSession()
  const { connector } = useAccount()
  const { hasAccount } = useWalletMode()
  const q = useBalancesView()
  const now = useNow()
  const b = q.data
  const block = b?.chains.find((c) => c.chainId === s.walletChainId)?.blockNumber
  return (
    <BankShell home>
      <div className="px-4 py-8 min-[900px]:px-0 max-w-[560px] mx-auto" data-testid="wallet-home">
        <h1 className="bk-display text-[26px] leading-8">Your wallet</h1>
        <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Non-custodial. Suwappu holds nothing here; only your wallet can move these funds.</p>
        <div className="mt-4"><Card label="Your wallet">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0"><p className="text-[15px] leading-5 font-medium">{connector?.name ?? 'Your wallet'}</p><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">Signed in on {networkName(s.walletChainId)}</p></div>
            <div className="flex items-center shrink-0"><span className="bk-mono text-[14px]" title={s.walletAddress ?? ''}>{shortAddr(s.walletAddress)}</span>{s.walletAddress && <CopyButton value={s.walletAddress} />}</div>
          </div>
          <div className="mt-3 border-t border-[var(--bk-line)] pt-3">
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Total in your wallet</p>
            {q.isLoading ? <Skeleton className="h-9 w-40 mt-1" /> : b ? <p className="bk-num text-[34px] leading-10 font-semibold" data-testid="wallet-total">${formatMinor(b.total.totalMinor, 2, { minFrac: 2, maxFrac: 2 })}</p> : null}
            {b && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)]" data-testid="wallet-asof">Read from the network · updated {ageText(b.asOf, now)}{block ? ` · block ${BigInt(block).toLocaleString('en-US')}` : ''}</p>}
            {b?.total.incomplete && <Notice tone="warn">Some networks couldn't be read, so this total is incomplete.</Notice>}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link className={act} to="/bank/wallet/send"><Icon name="send" size={18} />Send</Link>
            <Link className={act} to="/bank/wallet/receive"><Icon name="receive" size={18} />Receive</Link>
            <Link className={act} to="/bank/wallet/pay"><Icon name="invoice" size={18} />Pay an invoice</Link>
            {hasAccount && <Link className={act} to="/bank/wallet/deposit"><Icon name="bank" size={18} />Deposit to Suwappu</Link>}
          </div>
          {q.isError && <div className="mt-3"><ErrorState what="Couldn't read your wallet balances." error={q.error} onRetry={() => void q.refetch()} /></div>}
          {b && <div className="mt-3">{b.chains.map((c) => <ChainBlock key={c.chainId} c={c} />)}</div>}
        </Card></div>
        <div className="mt-2 text-right"><Link className="bk-focus text-[14px] font-semibold text-[var(--bk-accent)] inline-flex min-h-[44px] items-center" to="/bank/wallet/activity">Wallet activity</Link></div>

        <h2 className="mt-6 mb-2 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Suwappu account</h2>
        {hasAccount ? (
          <Card tone="plain" label="Suwappu account">
            <div className="flex items-center gap-2"><p className="text-[16px] leading-6 font-semibold">Your Suwappu account</p><span className="rounded-full bg-[var(--bk-sunk)] px-2 py-0.5 text-[12px] leading-4 text-[var(--bk-ink-2)]">Held by Suwappu</span></div>
            <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">Separate from your wallet above. Money here is held for you by Suwappu; earn, cards, payroll and claim links use it.</p>
            <Link to="/bank" className="bk-press bk-focus mt-3 inline-flex h-11 items-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] px-4 text-[15px] font-semibold text-[var(--bk-on-accent)]">Open Suwappu account</Link>
          </Card>
        ) : (
          <Card tone="dashed" label="Open a Suwappu account">
            <h3 className="text-[16px] leading-6 font-semibold">Open a Suwappu account</h3>
            <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">Optional. It adds earn, payroll, cards, claim links and approvals by wallet signature. Money in a Suwappu account is held for you by Suwappu, unlike your wallet. Your wallet keeps its own funds either way.</p>
            <Link to="/bank/wallet/open" className="bk-press bk-focus mt-3 inline-flex h-11 items-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] px-4 text-[15px] font-semibold text-[var(--bk-on-accent)]">Open a Suwappu account</Link>
          </Card>
        )}
      </div>
    </BankShell>
  )
}
const useBalancesView = useWalletBalances
