import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAccount, useDisconnect, useSignMessage, useSwitchChain } from 'wagmi'
import { BankApiError, bankSession, bankWalletLogin } from '../../../lib/bankApi'
import { markSignedIn } from '../../../lib/bankAuth'
import { BANK_CHAINS, WALLETCONNECT_CONFIGURED } from '../../../lib/bankWalletConfig'
import { Button } from '../ui'
import { humanError } from '../humanError'
import { SIWE_REFUSED, checkSiwe } from './siwe'
import { forgetWallet, isRejection, isSupportedChain, networkName } from './walletUtil'

/** Network to switch to, from the server's provenChainId (WALLET_CHAIN_MISMATCH), else a generic phrase. */
const networkOf = (x: BankApiError) => { const id = (x as { provenChainId?: number }).provenChainId; return typeof id === 'number' ? networkName(id) : 'the network you first signed in on' }
const PROOF_MISMATCH = 'This wallet is registered differently on Suwappu Bank, so it cannot sign in this way. Use the wallet you first signed in with, or contact support.'

const WalletPicker = lazy(() => import('./WalletPicker'))

type Phase = 'idle' | 'switching' | 'challenge' | 'signing' | 'verifying' | 'rejected' | 'invalid' | 'unavailable' | 'limited' | 'expired' | 'error'

/** Short note under "Connect wallet": where Anchorage Digital / Ledger Live / mobile wallets connect, and the honest WalletConnect state. */
export function WalletHelp() {
  return (
    <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
      {WALLETCONNECT_CONFIGURED
        ? 'Anchorage Digital and mobile wallets connect through WalletConnect. Ledger works with Ledger Live or its extension.'
        : "WalletConnect isn't set up for this site yet, so Anchorage Digital and phone-wallet QR codes can't connect here for now. Wallets installed in this browser work."}
    </p>
  )
}

/**
 * Wallet sign-in. SECURITY: nothing is ever signed automatically. Each signature is one deliberate click, over the message the server
 * returned, passed to the wallet byte for byte. The session cookie is HttpOnly; nothing secret lives in JS.
 */
export function WalletSignIn({ onBack, autoOpen = false }: { onBack: () => void; autoOpen?: boolean }) {
  const { address, chainId, connector, status } = useAccount()
  const [pickerOpen, setPickerOpen] = useState(autoOpen && status !== 'connected' && status !== 'connecting')
  const { disconnect } = useDisconnect()
  const { switchChainAsync } = useSwitchChain()
  const { signMessageAsync } = useSignMessage()
  const qc = useQueryClient()
  const [phase, setPhase] = useState<Phase>('idle')
  const [message, setMessage] = useState('')
  const [note, setNote] = useState('')
  const pending = useRef<{ message: string; signature: string } | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // The wallet or account changed under an in-flight attempt: drop it, never sign for a different account than the one shown.
  const seen = useRef(address)
  useEffect(() => { if (seen.current !== address) { seen.current = address; pending.current = null; setMessage(''); setPhase('idle'); setNote('') } }, [address])

  const connected = status === 'connected' && !!address
  const supported = isSupportedChain(chainId)
  const busy = phase === 'switching' || phase === 'challenge' || phase === 'signing' || phase === 'verifying'

  const finish = useCallback(async () => {
    qc.clear()
    markSignedIn(await bankSession.get())
  }, [qc])

  const verify = useCallback(async (m: string, signature: string) => {
    setPhase('verifying')
    try {
      await bankWalletLogin.verify(m, signature)
      pending.current = null
      await finish()
    } catch (e) {
      if (!alive.current) return
      const x = e instanceof BankApiError ? e : null
      pending.current = null // the server burns the nonce on any verify attempt: every retry needs a NEW challenge
      if (x && (x.status === 429 || x.code === 'RATE_LIMITED' || x.code === 'LOGIN_BUSY')) setPhase('limited')
      else if (x && (x.status === 503 || x.code === 'WALLET_VERIFY_UNAVAILABLE')) setPhase('unavailable')
      else if (x && x.code === 'WALLET_SIGNATURE_INVALID') setPhase('invalid')
      else if (x && x.code === 'WALLET_CHAIN_MISMATCH') { setNote(`This wallet's account is on another network. Switch your wallet to ${networkOf(x)} and try again.`); setPhase('error') }
      else if (x && x.code === 'WALLET_PROOF_MISMATCH') { setNote(PROOF_MISMATCH); setPhase('error') }
      else if (x && (x.code === 'WALLET_LOGIN_BINDING' || x.code === 'WALLET_LOGIN_ORIGIN')) { setNote('This sign-in was not started from this page and browser. Start again here.'); setPhase('error') }
      else if (x && x.code === 'WALLET_LOGIN_INVALID') setPhase('expired') // unknown / replayed / expired message
      else if (x && x.status >= 400 && x.status < 500) setPhase('invalid')
      else { setNote(humanError(e)); setPhase('error') }
    }
  }, [finish])

  /** One click = one challenge + one signature request. */
  const signIn = useCallback(async () => {
    if (!address || chainId == null) return
    setNote(''); pending.current = null
    let useChain = chainId
    try {
      if (!isSupportedChain(chainId)) { setPhase('switching'); const c = await switchChainAsync({ chainId: BANK_CHAINS[1].id }); useChain = c.id } // never ask for a challenge on an unsupported network
      setPhase('challenge')
      const ch = await bankWalletLogin.challenge(address, useChain)
      if (!alive.current) return
      const bad = checkSiwe(ch.message, { address, chainId: useChain, host: window.location.host, origin: window.location.origin })
      if (bad) { setNote(SIWE_REFUSED); setPhase('error'); return } // refuse WITHOUT prompting the wallet
      setMessage(ch.message); setPhase('signing')
      const signature = await signMessageAsync({ message: ch.message }) // exactly as returned: no trim, no re-encoding
      if (!alive.current) return
      pending.current = { message: ch.message, signature }
      await verify(ch.message, signature)
    } catch (e) {
      if (!alive.current) return
      if (isRejection(e)) { setPhase('rejected'); return }
      const x = e instanceof BankApiError ? e : null
      if (x && (x.status === 429 || x.code === 'RATE_LIMITED' || x.code === 'LOGIN_BUSY')) setPhase('limited')
      else if (x && x.status === 503) setPhase('unavailable')
      else if (x && x.code === 'WALLET_CHAIN_MISMATCH') { setNote(`This wallet's account is on another network. Switch your wallet to ${networkOf(x)} and try again.`); setPhase('error') }
      else if (x && x.code === 'WALLET_PROOF_MISMATCH') { setNote(PROOF_MISMATCH); setPhase('error') }
      else { setNote(humanError(e)); setPhase('error') }
    }
  }, [address, chainId, switchChainAsync, signMessageAsync, verify])

  const switchTo = async (id: number) => { try { await switchChainAsync({ chainId: id }) } catch (e) { if (!isRejection(e)) setNote("Couldn't switch network. Switch it in your wallet and try again.") } }

  return (
    <div className="mt-6" data-testid="wallet-signin">
      {!connected && (
        <div>
          <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">{status === 'connecting' || status === 'reconnecting' ? 'Connecting to your wallet…' : 'Connect the wallet you want to bank with.'}</p>
          <Button block className="mt-4" loading={status === 'connecting' || status === 'reconnecting'} onClick={() => setPickerOpen(true)}>Connect wallet</Button>
          <WalletHelp />
        </div>
      )}

      {connected && (
        <div>
          <div className="rounded-[var(--bk-r-surface)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] p-4" data-testid="wallet-connected">
            <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Connected wallet</p>
            <p className="mt-1 text-[15px] leading-[22px] font-medium">{connector?.name ?? 'Wallet'}</p>
            <p className="bk-mono mt-0.5 text-[14px] leading-5 break-all" title={address}>{address}</p>
            <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Network: <span className={supported ? 'text-[var(--bk-ink)]' : 'text-[var(--bk-pending)]'}>{networkName(chainId)}</span></p>
          </div>

          {!supported && (
            <div role="alert" className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3 py-2.5 text-[var(--bk-pending)]">
              <p className="text-[14px] leading-5">Suwappu Bank works on Ethereum, Base, Polygon, Arbitrum and Optimism. Switch network to continue.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {BANK_CHAINS.map((c) => <Button key={c.id} variant="secondary" className="!h-9 !px-3 !text-[13px]" onClick={() => void switchTo(c.id)}>Switch to {c.name}</Button>)}
              </div>
            </div>
          )}

          {(phase === 'idle' || phase === 'switching' || phase === 'challenge') && (
            <>
              <Button block className="mt-4" disabled={!supported} loading={phase === 'switching' || phase === 'challenge'} onClick={() => void signIn()}>Sign in</Button>
              <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Signing in is free and does not move funds. Your wallet will ask you to sign a message.</p>
            </>
          )}

          {(phase === 'signing' || phase === 'verifying') && (
            <div className="mt-4" role="status" aria-live="polite">
              <p className="flex items-center gap-2 text-[14px] leading-5 font-medium text-[var(--bk-pending)]"><span aria-hidden className="w-3.5 h-3.5 shrink-0 rounded-full border-2 border-current border-r-transparent animate-spin" />{phase === 'signing' ? 'Check your wallet' : 'Checking your signature…'}</p>
              {phase === 'signing' && <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">Approve the sign-in request in {connector?.name ?? 'your wallet'}. It says: <em>Sign in to Suwappu Bank. This does not move funds.</em></p>}
              {phase === 'verifying' && <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Smart wallets can take a few seconds to check.</p>}
              {message && <details className="mt-2"><summary className="cursor-pointer text-[13px] text-[var(--bk-ink-2)]">Show the exact message</summary><pre className="bk-mono mt-1 whitespace-pre-wrap break-words text-[12px] leading-4 text-[var(--bk-ink-2)]">{message}</pre></details>}
            </div>
          )}

          {phase === 'rejected' && <Problem tone="pending" text="You declined in your wallet. Nobody was signed in." action="Try again" onAction={() => void signIn()} />}
          {phase === 'invalid' && <Problem tone="fail" text="That signature didn't check out, so nobody was signed in. Try again with the same wallet." action="Try again" onAction={() => void signIn()} />}
          {phase === 'expired' && <Problem tone="pending" text="That sign-in request expired. Get a new one." action="Get a new request" onAction={() => void signIn()} />}
          {phase === 'limited' && <Problem tone="pending" text="Too many sign-in attempts. Wait a few minutes and try again." action="Try again" onAction={() => void signIn()} />}
          {phase === 'unavailable' && <Problem tone="pending" text="Checking your wallet's signature is slow or unavailable right now. Nothing was lost. Try again to get a fresh sign-in request." action="Try again" onAction={() => void signIn()} />}
          {phase === 'error' && <Problem tone="fail" text={note || "Couldn't reach Suwappu Bank. Check your connection and try again."} action="Try again" onAction={() => void signIn()} />}
          {note && phase !== 'error' && <p role="alert" className="mt-2 text-[13px] text-[var(--bk-fail)]">{note}</p>}

          <div className="mt-4 flex flex-wrap gap-x-4">
            <button type="button" disabled={busy} onClick={() => { disconnect(); forgetWallet(); setPhase('idle'); setPickerOpen(true) }} className="bk-focus min-h-[44px] text-[14px] font-semibold text-[var(--bk-accent)] disabled:opacity-50">Use a different wallet</button>
          </div>
        </div>
      )}

      {pickerOpen && !connected && <Suspense fallback={null}><WalletPicker onClose={() => setPickerOpen(false)} onConnected={() => setPickerOpen(false)} /></Suspense>}
      <button type="button" disabled={busy} onClick={onBack} className="bk-focus mt-1 min-h-[44px] text-[14px] text-[var(--bk-ink-2)] disabled:opacity-50">Back</button>
    </div>
  )
}

function Problem({ tone, text, action, onAction }: { tone: 'fail' | 'pending'; text: string; action: string; onAction: () => void }) {
  return (
    <div className="mt-4">
      <p role="alert" className={`rounded-[var(--bk-r-control)] px-3 py-2.5 text-[14px] leading-5 ${tone === 'fail' ? 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]' : 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]'}`}>{text}</p>
      <Button block className="mt-3" onClick={onAction}>{action}</Button>
    </div>
  )
}
