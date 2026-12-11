import { registryToken } from './tokenRegistry'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { isAddress } from 'viem'
import { bankWalletTx, formatMinor, parseToMinor } from '../../../lib/bankApi'
import { applyKey } from '../ui/AmountInput'
import { Button, Skeleton } from '../ui'
import { Notice, TxFlow, WalletPage } from './WalletKit'
import { balancesIssue, minorToPlain, useWalletBalances } from './walletTx'
import { networkName } from './walletUtil'

const field = 'w-full min-h-[48px] rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] px-3 text-[16px] bk-focus'

export function WalletSend() {
  const nav = useNavigate()
  const bal = useWalletBalances()
  const [to, setTo] = useState(''); const [pick, setPick] = useState(''); const [amt, setAmt] = useState('')
  const [go, setGo] = useState(false)
  const issue = balancesIssue(bal.data)
  const opts = useMemo(() => (issue ? [] : bal.data?.chains ?? []).filter((c) => c.status === 'ok').flatMap((c) => c.assets.filter((a) => registryToken(c.chainId, a.asset) && BigInt(a.balanceMinor) > 0n).map((a) => ({ key: `${c.chainId}:${a.asset}`, chainId: c.chainId, ...a }))), [bal.data, issue])
  const sel = opts.find((o) => o.key === (pick || opts[0]?.key))
  const recipient = to.trim()
  const addrOk = isAddress(recipient, { strict: true })
  const looksHandle = recipient !== '' && !recipient.startsWith('0x')
  const zero = /^0x0{40}$/i.test(recipient)
  const minor = sel ? parseToMinor(amt, sel.decimals) : null
  const over = !!(sel && minor && BigInt(minor) > BigInt(sel.balanceMinor))
  const toErr = recipient === '' ? null : looksHandle ? 'Enter a wallet address (0x…). Suwappu usernames can’t be turned into a wallet address here, so sending from your wallet needs the address itself.' : zero ? "That's the zero address. Funds sent there are lost, so this is blocked." : !addrOk ? "That isn't a valid address. Check every character (a wrong capital letter is also rejected)." : null
  const ready = !!sel && addrOk && !zero && !!minor && !over

  if (go && sel && minor) {
    return (
      <WalletPage title="Review and send" back="/bank/wallet/send">
        <TxFlow
          expect={{ recipient, amountMinor: minor, chainId: sel.chainId, asset: sel.asset }}
          build={() => bankWalletTx.transfer({ chainId: sel.chainId, asset: sel.asset, to: recipient, amountMinor: minor })}
          onCancel={() => { setGo(false); void bal.refetch() }}
        />
      </WalletPage>
    )
  }
  return (
    <WalletPage title="Send from your wallet">
      <p className="text-[14px] leading-5 text-[var(--bk-ink-2)]">This sends from your own wallet. You sign it there; Suwappu never holds or moves these funds.</p>
      {bal.isLoading && <div className="mt-4 space-y-3"><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>}
      {issue && <Notice tone="bad">{issue}</Notice>}
      {bal.data && !issue && opts.length === 0 && <Notice tone="warn">Your wallet holds no supported tokens we can read right now, so there's nothing to send.</Notice>}
      {bal.data && opts.length > 0 && sel && (
        <form className="mt-4 space-y-4" onSubmit={(e) => { e.preventDefault(); if (ready) setGo(true) }}>
          <label className="block"><span className="text-[13px] font-semibold text-[var(--bk-ink-2)]">To (wallet address)</span>
            <input aria-label="Recipient address" className={`${field} bk-mono mt-1`} value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" spellCheck={false} autoCapitalize="none" autoCorrect="off" />
            {toErr && <span role="alert" className="mt-1 block text-[13px] leading-[18px] text-[var(--bk-fail)]">{toErr}</span>}
          </label>
          <label className="block"><span className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Asset and network</span>
            <select aria-label="Asset and network" className={`${field} mt-1`} value={sel.key} onChange={(e) => { setPick(e.target.value); setAmt('') }}>
              {opts.map((o) => <option key={o.key} value={o.key}>{o.asset} on {networkName(o.chainId)} · {formatMinor(o.balanceMinor, o.decimals, { maxFrac: o.decimals })} available</option>)}
            </select>
          </label>
          <label className="block"><span className="flex items-center justify-between text-[13px] font-semibold text-[var(--bk-ink-2)]">Amount<button type="button" className="bk-focus min-h-[32px] px-2 text-[var(--bk-accent)]" onClick={() => setAmt(minorToPlain(sel.balanceMinor, sel.decimals))}>Max</button></span>
            <input aria-label="Amount" inputMode="decimal" className={`${field} bk-num mt-1`} value={amt} placeholder="0.00" onChange={(e) => { const v = e.target.value; let next = ''; for (const ch of v) next = applyKey(next, ch, sel.decimals); setAmt(v === '' ? '' : next) }} />
            {amt !== '' && !minor && <span role="alert" className="mt-1 block text-[13px] text-[var(--bk-fail)]">Enter an amount above zero with at most {sel.decimals} decimals.</span>}
            {over && <span role="alert" data-testid="over-balance" className="mt-1 block text-[13px] leading-[18px] text-[var(--bk-fail)]">That's more than your wallet holds ({formatMinor(sel.balanceMinor, sel.decimals, { maxFrac: sel.decimals })} {sel.asset} on {networkName(sel.chainId)}).</span>}
          </label>
          <Button type="submit" block disabled={!ready}>Review</Button>
          <Button variant="text" className="self-center w-full" onClick={() => nav('/bank/wallet')}>Cancel</Button>
        </form>
      )}
    </WalletPage>
  )
}
