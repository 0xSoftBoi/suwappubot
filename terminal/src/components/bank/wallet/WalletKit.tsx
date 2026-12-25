import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useAccount, useSendTransaction, useSwitchChain } from 'wagmi'
import { bank, bankWalletTx, formatMinor, type WalletTx, type WalletUnsignedTx } from '../../../lib/bankApi'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { BankShell } from '../BankShell'
import { Button, StatusPill } from '../ui'
import { useReconnectBankWallet } from './WalletSession'
import { registryToken } from './tokenRegistry'
import { MISMATCH, assertTransfer, sleep, useWalletBalances, walletTxError } from './walletTx'
import { isRejection, networkName, sameAddr, shortAddr } from './walletUtil'

/** Page frame for every wallet screen: the bank shell + a column. Back always returns to "Your wallet". */
export function WalletPage({ title, back = '/bank/wallet', children }: { title: string; back?: string; children: ReactNode }) {
  const nav = useNavigate()
  return (
    <BankShell title={title} onBack={() => nav(back)}>
      <div className="px-4 py-5 min-[900px]:px-0 max-w-[560px] mx-auto" data-testid="wallet-page">{children}</div>
    </BankShell>
  )
}

export const Card = ({ children, tone = 'plain', label }: { children: ReactNode; tone?: 'plain' | 'warn' | 'bad' | 'dashed'; label?: string }) => (
  <section aria-label={label} className={`rounded-[var(--bk-r-surface)] p-4 ${tone === 'warn' ? 'bg-[var(--bk-pending-wash)]' : tone === 'bad' ? 'bg-[var(--bk-fail-wash)]' : tone === 'dashed' ? 'border border-dashed border-[var(--bk-line-strong)]' : 'border border-[var(--bk-line-strong)] bg-[var(--bk-raised)]'}`}>{children}</section>
)
export const Row = ({ k, v, strong = false, mono = false }: { k: string; v: ReactNode; strong?: boolean; mono?: boolean }) => (
  <div className="flex items-start justify-between gap-4 py-2.5 border-b border-[var(--bk-line)] last:border-b-0">
    <span className="text-[14px] leading-5 text-[var(--bk-ink-2)] shrink-0">{k}</span>
    <span className={`text-right min-w-0 break-all text-[14px] leading-5 ${strong ? 'font-semibold' : 'font-medium'} ${mono ? 'bk-mono' : ''}`}>{v}</span>
  </div>
)
export const Notice = ({ tone, children }: { tone: 'warn' | 'bad' | 'info'; children: ReactNode }) => (
  <p role={tone === 'bad' ? 'alert' : 'status'} className={`mt-3 rounded-[var(--bk-r-control)] px-3 py-2.5 text-[13px] leading-[18px] ${tone === 'bad' ? 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]' : tone === 'warn' ? 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]' : 'bg-[var(--bk-sunk)] text-[var(--bk-ink-2)]'}`}>{children}</p>
)
const LABEL: Record<string, string> = { suwappu_user_wallet: "This is another Suwappu user's wallet", suwappu_deposit_address: 'This is a Suwappu account deposit address' }

type Phase = 'building' | 'review' | 'refused' | 'build_failed' | 'awaiting' | 'rejected' | 'submitted'
export interface TxExpect { recipient: string; amountMinor: string; chainId: number; asset: string }

/**
 * Review -> "Confirm in your wallet" -> record -> status, for ONE unsigned transfer built by the server.
 * Sent EXACTLY as returned ({to, data, value, chainId}); decoded and matched against what the user reviewed first.
 */
export function TxFlow({ build, expect, note, extraRows, onCancel, syncAccountId, doneLead }: {
  build: () => Promise<WalletUnsignedTx>; expect: TxExpect; note?: ReactNode; extraRows?: ReactNode; onCancel: () => void; syncAccountId?: string; doneLead?: string
}) {
  const s = useBankSession()
  const qc = useQueryClient()
  const { address, chainId, status: conn } = useAccount()
  const { switchChainAsync } = useSwitchChain()
  const { sendTransactionAsync } = useSendTransaction()
  const reconnect = useReconnectBankWallet()
  const bal = useWalletBalances()
  const balRef = useRef(bal.data); balRef.current = bal.data
  const [phase, setPhase] = useState<Phase>('building')
  const [res, setRes] = useState<WalletUnsignedTx | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [hash, setHash] = useState<string | null>(null)
  const [rec, setRec] = useState<WalletTx | null>(null)
  const [recFailed, setRecFailed] = useState(false)
  const started = useRef(false)
  const check = (r: WalletUnsignedTx) => assertTransfer(r, expect, s.walletAddress, address)

  // The pay page sits outside the shell's session guard: quietly re-attach the same (already authorised) wallet.
  const triedReconnect = useRef(false)
  useEffect(() => { if (conn === 'disconnected' && !triedReconnect.current) { triedReconnect.current = true; void reconnect().catch(() => undefined) } }, [conn]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (started.current) return
    started.current = true
    build().then((r) => { if (check(r)) { setPhase('refused'); return } setRes(r); setPhase('review') }).catch((e) => { setErr(walletTxError(e)); setPhase('build_failed') })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const poll = useQuery({
    queryKey: ['wallet', 'tx', hash], enabled: !!hash,
    queryFn: async () => (await bankWalletTx.activity(null, 20)).items.find((t) => t.txHash.toLowerCase() === hash!.toLowerCase()) ?? null,
    refetchInterval: (q) => (q.state.data && q.state.data.status !== 'pending' ? false : 4000),
  })
  const tx = poll.data ?? rec
  useEffect(() => { if (tx && tx.status !== 'pending') { void qc.invalidateQueries({ queryKey: ['wallet', 'balances'] }); void qc.invalidateQueries({ queryKey: ['wallet', 'activity'] }) } }, [tx?.status, qc]) // eslint-disable-line react-hooks/exhaustive-deps
  const sync = useDepositSync(syncAccountId, hash, expect.chainId, expect.asset)

  const confirm = async () => {
    if (!res) return
    if (check(res)) { setPhase('refused'); return }
    if (conn !== 'connected' || !sameAddr(address, s.walletAddress)) { setErr(conn !== 'connected' ? "Your wallet isn't connected. Reconnect it, then confirm." : `Wrong account connected (${shortAddr(address)}). Switch back to ${shortAddr(s.walletAddress)} in your wallet.`); return }
    setErr(null); setPhase('awaiting')
    const t = res.tx
    try {
      const reg = registryToken(expect.chainId, expect.asset)
      if (!reg) { setPhase('refused'); return }
      if (chainId !== expect.chainId) await switchChainAsync({ chainId: expect.chainId })
      // Built from the client-pinned chain + registry token; calldata is the checked transfer(address,uint256); value is always 0.
      const h = await sendTransactionAsync({ to: reg.address, data: t.data, value: 0n, chainId: expect.chainId })
      setHash(h); setPhase('submitted')
      for (let i = 0; i < 5; i++) {
        try { const r = await bankWalletTx.record({ chainId: t.chainId, txHash: h }); setRec(r.tx); return } catch { if (i < 4) await sleep(2500); else setRecFailed(true) }
      }
    } catch (e) {
      if (isRejection(e)) { setPhase('rejected'); return }
      setErr(e instanceof Error && e.message.length < 140 && !/0x[0-9a-f]{20,}/i.test(e.message) ? e.message : "Your wallet couldn't send this. Nothing was sent."); setPhase('review')
    }
  }

  if (phase === 'building') return <div role="status" aria-label="Preparing" className="mt-6 flex items-center gap-3 text-[14px] text-[var(--bk-ink-2)]"><span aria-hidden className="w-4 h-4 rounded-full border-2 border-current border-r-transparent animate-spin" />Preparing your transaction…</div>
  if (phase === 'build_failed') return <div className="mt-4"><Notice tone="bad">{err}</Notice><div className="mt-4"><Button variant="secondary" block onClick={onCancel}>Back</Button></div></div>
  if (phase === 'refused') return (
    <div className="mt-4" data-testid="tx-refused">
      <Card tone="bad"><p className="text-[16px] leading-6 font-semibold text-[var(--bk-fail)]">{MISMATCH}</p><p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">The transaction we received didn't match your request, so your wallet was not asked to sign it. Try again; if it keeps happening, contact support.</p></Card>
      <div className="mt-4"><Button variant="secondary" block onClick={onCancel}>Back</Button></div>
    </div>
  )
  if (!res) return null
  const { summary: sm, checks: c } = res
  const blocked = !c.balanceSufficient
  const dec = bal.data?.chains.find((x) => x.chainId === res.tx.chainId)?.assets.find((a) => a.asset === sm.asset)
  void dec

  if (phase === 'submitted') {
    const st = tx?.status ?? 'pending'
    return (
      <div className="mt-2" data-testid="tx-submitted" aria-live="polite">
        <Card label="Transaction status">
          <div className="flex items-center justify-between gap-2"><p className="text-[17px] leading-6 font-semibold">{st === 'confirmed' ? 'Confirmed' : st === 'failed' ? 'Failed on the network' : (doneLead ?? 'Sent to the network, waiting for confirmation')}</p><StatusPill status={st} label={st === "confirmed" ? "Confirmed" : st === "failed" ? "Failed" : "Pending"} /></div>
          <p className="mt-1 bk-num text-[20px] leading-7 font-semibold">{sm.amount}</p>
          <Row k="To" v={shortAddr(sm.recipient)} mono /><Row k="Network" v={sm.network} />
          <Row k="Transaction" v={<span className="bk-mono text-[12px]">{hash}</span>} />
          {tx?.explorerUrl && <p className="mt-2 text-[14px]"><a className="bk-focus font-semibold text-[var(--bk-accent)] underline" href={tx.explorerUrl} target="_blank" rel="noreferrer noopener">View on the explorer</a></p>}
        </Card>
        {recFailed && !tx && <Notice tone="warn">Your wallet sent it, but we couldn't record it here yet. It will not show in Activity until it is. The transaction itself is not affected.</Notice>}
        {st === 'pending' && <Notice tone="info">Waiting for the network. If it is slow, your wallet can speed it up or replace it; this page follows the transaction hash it was sent with.</Notice>}
        {syncAccountId && <DepositSyncNotice sync={sync} explorerUrl={tx?.explorerUrl} hash={hash} />}
        <div className="mt-5"><Button block onClick={onCancel}>Done</Button></div>
      </div>
    )
  }

  const gasMsg = c.gasSufficient === false ? `You may not have enough ${sm.network === 'Polygon' ? 'POL' : 'ETH'} to pay the network fee.` : c.gasSufficient === null ? "We couldn't estimate the network fee. Make sure your wallet has gas." : null
  return (
    <div className="mt-2" data-testid="tx-review">
      <Card label="Review">
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">You are sending</p>
        <p className="bk-num text-[30px] leading-9 font-semibold break-all" data-testid="review-amount">{sm.amount}</p>
        <div className="mt-2">
          <Row k="From" v={`${shortAddr(res.tx.from)} (your wallet)`} mono />
          <Row k="To" v={sm.recipient} mono />
          <Row k="Network" v={sm.network} />
          <Row k="Token contract" v={sm.tokenAddress} mono />
          {extraRows}
        </div>
      </Card>
      {sm.recipientLabel && <Notice tone="info">{LABEL[sm.recipientLabel] ?? ''}</Notice>}
      {c.recipientIsContract === true && <Notice tone="warn">This address is a smart contract. Make sure it can receive and move this token.</Notice>}
      {c.firstTimeRecipient === true && <Notice tone="warn">First time sending to this address from Suwappu Bank. Check every character.</Notice>}
      {blocked && <Notice tone="bad">Your wallet doesn't hold enough {sm.asset} on {sm.network} for this. Nothing was sent.</Notice>}
      {!blocked && gasMsg && <Notice tone="warn">{gasMsg}</Notice>}
      {note}
      {err && <p role="alert" className="mt-3 text-[13px] leading-[18px] text-[var(--bk-fail)]">{err}</p>}
      {phase === 'rejected' && <Notice tone="warn">You declined in your wallet. Nothing was sent.</Notice>}
      <div className="mt-5 flex flex-col gap-1">
        {conn !== 'connected' && <Button variant="secondary" block onClick={() => void reconnect().catch(() => setErr("Couldn't reconnect. Open your wallet, unlock it and try again."))}>Reconnect wallet</Button>}
        <Button block loading={phase === 'awaiting'} disabled={blocked || phase === 'awaiting' || conn !== 'connected'} onClick={() => void confirm()}>{phase === 'awaiting' ? 'Check your wallet…' : phase === 'rejected' ? 'Try again in your wallet' : 'Confirm in your wallet'}</Button>
        <Button variant="text" onClick={onCancel} disabled={phase === 'awaiting'} className="self-center">Cancel</Button>
      </div>
      <p className="mt-2 text-center text-[12px] leading-4 text-[var(--bk-ink-2)]">Your wallet will show this transaction on {networkName(res.tx.chainId)}. Nothing moves until you confirm there.</p>
    </div>
  )
}

type SyncState = 'idle' | 'confirming' | 'crediting' | 'credited' | 'slow' | 'reverted' | 'wrongTo'
const SYNC_WAITS = [0, 2000, 4000, 8000, 15000, 30000, 30000, 30000] // ~2 minutes in total
type SyncTx = { status?: string; toMatchesAccount?: boolean; amountMinor?: string }
const isMinor = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v)

/**
 * MONEY-PATH. After the deposit transaction is sent, ask the server to pick it up (POST /accounts/:id/sync-deposit {txHash}),
 * with backoff. Calls are strictly sequential. Success only when the server reports THIS tx as confirmed, to our account, and a
 * second sync call made after that confirmation has returned (so the credit for this deposit has been taken). A credit seen while
 * the tx is still pending / not_found came from something else and never stops the loop. The amount shown is the server's
 * tx.amountMinor; the only client arithmetic is summing the server's creditedMinor strings as BigInt for a comparison.
 */
function useDepositSync(accountId: string | undefined, hash: string | null, chainId: number, asset: string) {
  const qc = useQueryClient()
  const [state, setState] = useState<SyncState>('idle')
  const [depositMinor, setDeposit] = useState<string | null>(null)
  const [broader, setBroader] = useState(false)
  // The bank's wagmi config has REJECTING read transports (reads never go through the browser), so a browser-side receipt wait can never
  // resolve. The server is the source of truth: start asking as soon as there is a hash.
  useEffect(() => {
    if (!accountId || !hash) { setState('idle'); return }
    let live = true
    setState('confirming'); setDeposit(null); setBroader(false)
    const refresh = () => { void qc.invalidateQueries({ queryKey: ['bank'] }); void qc.invalidateQueries({ queryKey: ['wallet'] }) }
    void (async () => {
      let total = 0n; let confirmedSeen = false
      for (const wait of SYNC_WAITS) {
        await sleep(confirmedSeen ? Math.min(wait, 1500) : wait); if (!live) return
        try {
          const r = (await bank.syncDeposit(accountId, hash)) as { creditedMinor?: string; tx?: SyncTx }
          if (!live) return
          if (isMinor(r.creditedMinor)) total += BigInt(r.creditedMinor)
          const t = r.tx
          if (t?.status === 'reverted') { setState('reverted'); refresh(); return }
          if (t?.status === 'confirmed') {
            if (t.toMatchesAccount !== true) { setState('wrongTo'); refresh(); return }
            if (confirmedSeen) {
              const amt = isMinor(t.amountMinor) ? t.amountMinor : null
              setDeposit(amt ?? (total > 0n ? total.toString() : null))
              setBroader(amt != null && total !== BigInt(amt))
              setState('credited'); refresh(); return
            }
            confirmedSeen = true; setState('crediting'); continue
          }
          confirmedSeen = false
          if (live) setState('confirming')
        } catch { /* retry on the next tick */ }
      }
      if (live) { setState('slow'); void qc.invalidateQueries({ queryKey: ['bank'] }) }
    })()
    return () => { live = false }
  }, [accountId, hash]) // eslint-disable-line react-hooks/exhaustive-deps
  const reg = registryToken(chainId, asset)
  const amount = depositMinor && reg ? `${formatMinor(depositMinor, reg.decimals)} ${asset}` : null
  return { state, amount, broader }
}

function DepositSyncNotice({ sync, explorerUrl, hash }: { sync: { state: SyncState; amount: string | null; broader?: boolean }; explorerUrl?: string | null; hash: string | null }) {
  const { state, amount } = sync
  if (state === 'idle') return null
  const link = <>
    {explorerUrl && <> <a className="bk-focus font-semibold underline" href={explorerUrl} target="_blank" rel="noreferrer noopener">View transaction</a></>}
    {!explorerUrl && hash && <span className="block bk-mono text-[12px] break-all mt-1">{hash}</span>}
  </>
  if (state === 'reverted') return <Notice tone="bad">This transfer failed on the network. Nothing left your wallet except the network fee.{link}</Notice>
  if (state === 'wrongTo') return <Notice tone="warn">This transfer did not go to your Suwappu account's deposit address, so nothing was credited.{link}</Notice>
  if (state === 'credited') return (
    <Notice tone="info">
      {amount ? `${amount} deposited to your Suwappu account.` : 'Deposited to your Suwappu account.'}
      {sync.broader && <span className="block text-[12px] leading-4 mt-1 opacity-80">Your balance was updated with all deposits since the last update.</span>}
    </Notice>
  )
  if (state === 'slow') return (
    <Notice tone="warn">
      We haven't seen this transfer confirm yet. If your wallet shows it as sent, it will be credited when it confirms — check Activity. If your wallet shows it failed or was dropped, nothing was deposited.
      {link}
    </Notice>
  )
  return <Notice tone="info">{state === 'confirming' ? 'Confirming on chain…' : 'Crediting your account…'}</Notice>
}
