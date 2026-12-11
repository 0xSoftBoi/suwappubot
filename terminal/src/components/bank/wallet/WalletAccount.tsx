import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { bank, BankApiError, bankWalletTx, formatMinor, parseToMinor } from '../../../lib/bankApi'
import { applyKey } from '../ui/AmountInput'
import { Button, Skeleton } from '../ui'
import { humanError } from '../humanError'
import { Card, Notice, TxFlow, WalletPage } from './WalletKit'
import { CHAIN_NAME_TO_ID } from './tokenRegistry'
import { balancesIssue, minorToPlain, useWalletBalances, useWalletMode } from './walletTx'

export function WalletOpenAccount() {
  const nav = useNavigate(); const qc = useQueryClient(); const { hasAccount } = useWalletMode()
  const [st, setSt] = useState<'idle' | 'working' | 'unavailable' | 'error'>('idle'); const [msg, setMsg] = useState('')
  const open = async () => {
    setSt('working'); setMsg('')
    try {
      await bankWalletTx.openAccount({ kind: 'checking', asset: 'USDC', chain: 'base' })
      await qc.invalidateQueries({ queryKey: ['wallet', 'has-account'] }); nav('/bank/wallet', { replace: true })
    } catch (e) {
      if (e instanceof BankApiError && e.code === 'CUSTODY_UNAVAILABLE') setSt('unavailable')
      else { setSt('error'); setMsg(humanError(e)) }
    }
  }
  if (hasAccount) return <WalletPage title="Suwappu account"><Notice tone="info">You already have a Suwappu account.</Notice><div className="mt-4"><Button block onClick={() => nav('/bank')}>Open Suwappu account</Button></div></WalletPage>
  if (st === 'unavailable') return (
    <WalletPage title="Suwappu account">
      <div data-testid="custody-unavailable"><Card tone="warn"><h2 className="text-[17px] leading-6 font-semibold">Can't open accounts right now</h2><p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">We couldn't set up custody for a new Suwappu account. Nothing was changed and your wallet is untouched. Try again later.</p></Card>
      <div className="mt-4 space-y-1"><Button block variant="secondary" onClick={() => setSt('idle')}>Try again</Button><Button variant="text" className="w-full" onClick={() => nav('/bank/wallet')}>Back to your wallet</Button></div></div>
    </WalletPage>
  )
  return (
    <WalletPage title="Open a Suwappu account">
      <Card label="What a Suwappu account is">
        <h2 className="text-[17px] leading-6 font-semibold">Money held by Suwappu, next to your wallet</h2>
        <ul className="mt-2 list-disc pl-5 text-[14px] leading-5 text-[var(--bk-ink-2)] space-y-1"><li>Adds earn, payroll, cards and claim links.</li><li>Approvals are signed with your wallet.</li><li>Money you move into the account is <b>held by Suwappu</b>, not by you. You can withdraw it back to your wallet.</li><li>Opening it moves no funds.</li></ul>
      </Card>
      <Notice tone="info">You'll be asked to approve this in your wallet with a signature. The request says plainly that the account is held by Suwappu.</Notice>
      {st === 'error' && <Notice tone="bad">{msg}</Notice>}
      <div className="mt-5 space-y-1"><Button block loading={st === 'working'} onClick={() => void open()}>{st === 'working' ? 'Waiting for your approval…' : 'Open a Suwappu account'}</Button><Button variant="text" className="w-full" onClick={() => nav('/bank/wallet')}>Not now</Button></div>
    </WalletPage>
  )
}

export function WalletDeposit() {
  const nav = useNavigate(); const bal = useWalletBalances(); const { hasAccount } = useWalletMode()
  const accts = useQuery({ queryKey: ['wallet', 'accounts'], queryFn: async () => (await bank.accounts()).accounts.filter((a) => a.selectable !== false && a.status === 'active' && a.address) })
  const [pick, setPick] = useState(''); const [amt, setAmt] = useState(''); const [go, setGo] = useState(false)
  const a = accts.data?.find((x) => x.id === pick) ?? accts.data?.[0]
  const ch = a ? bal.data?.chains.find((c) => c.chain.toLowerCase() === a.chain.toLowerCase() && c.status === 'ok') : undefined
  const tok = balancesIssue(bal.data) ? undefined : ch?.assets.find((t) => t.asset === a?.asset)
  const minor = tok ? parseToMinor(amt, tok.decimals) : null
  const over = !!(tok && minor && BigInt(minor) > BigInt(tok.balanceMinor))
  if (!hasAccount) return <WalletPage title="Deposit to Suwappu"><Notice tone="info">Deposit needs a Suwappu account.</Notice><div className="mt-4"><Button block onClick={() => nav('/bank/wallet/open')}>Open a Suwappu account</Button></div></WalletPage>
  if (go && a && minor && a.address) return (
    <WalletPage title="Review deposit" back="/bank/wallet/deposit">
      <TxFlow expect={{ recipient: a.address, amountMinor: minor, chainId: CHAIN_NAME_TO_ID[a.chain.toLowerCase()] ?? -1, asset: a.asset }} syncAccountId={a.id} build={() => bankWalletTx.deposit({ accountId: a.id, amountMinor: minor })} onCancel={() => setGo(false)}
        note={<Notice tone="warn">This moves money from your wallet into a Suwappu account, where it is held by Suwappu. You can withdraw it back to your wallet from the account.</Notice>} />
    </WalletPage>
  )
  return (
    <WalletPage title="Deposit to Suwappu">
      <p className="text-[14px] leading-5 text-[var(--bk-ink-2)]">Move money from your wallet into your Suwappu account. It becomes held by Suwappu once it arrives.</p>
      {(accts.isLoading || bal.isLoading) && <div className="mt-4"><Skeleton className="h-12 w-full" /></div>}
      {accts.data && accts.data.length === 0 && <Notice tone="warn">None of your Suwappu accounts has a deposit address yet.</Notice>}
      {accts.data && a && (
        <form className="mt-4 space-y-4" onSubmit={(e) => { e.preventDefault(); if (minor && !over) setGo(true) }}>
          <label className="block"><span className="text-[13px] font-semibold text-[var(--bk-ink-2)]">Into</span>
            <select aria-label="Suwappu account" className="mt-1 w-full min-h-[48px] rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] px-3 text-[16px]" value={a.id} onChange={(e) => { setPick(e.target.value); setAmt('') }}>{accts.data.map((x) => <option key={x.id} value={x.id}>{x.label ?? `${x.asset} on ${x.chain}`} · {x.asset} on {x.chain}</option>)}</select></label>
          {!tok && bal.data && <Notice tone="warn">We can't read your wallet's {a.asset} on {a.chain} right now.</Notice>}
          {tok && <label className="block"><span className="flex items-center justify-between text-[13px] font-semibold text-[var(--bk-ink-2)]">Amount ({a.asset})<button type="button" className="bk-focus min-h-[32px] px-2 text-[var(--bk-accent)]" onClick={() => setAmt(minorToPlain(tok.balanceMinor, tok.decimals))}>Max</button></span>
            <input aria-label="Amount" inputMode="decimal" className="mt-1 w-full min-h-[48px] rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] px-3 text-[16px] bk-num" value={amt} placeholder="0.00" onChange={(e) => { let n = ''; for (const c of e.target.value) n = applyKey(n, c, tok.decimals); setAmt(e.target.value === '' ? '' : n) }} />
            <span className="mt-1 block text-[12px] text-[var(--bk-ink-2)]">Your wallet holds {formatMinor(tok.balanceMinor, tok.decimals, { maxFrac: tok.decimals })} {a.asset} on {a.chain}.</span>
            {over && <span role="alert" className="block text-[13px] text-[var(--bk-fail)]">That's more than your wallet holds.</span>}</label>}
          <Button type="submit" block disabled={!minor || over}>Review</Button>
        </form>
      )}
    </WalletPage>
  )
}
