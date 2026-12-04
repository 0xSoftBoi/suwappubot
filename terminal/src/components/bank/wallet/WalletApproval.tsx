import { useAccount, useSignTypedData, useSwitchChain } from 'wagmi'
import { approvalStore, type ActiveApproval } from '../../../lib/bankApproval'
import { BankApiError, bankWalletApprovals } from '../../../lib/bankApi'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { Button } from '../ui'
import { useReconnectBankWallet } from './WalletSession'
import { humanError } from '../humanError'
import { isRejection, isSupportedChain, networkName, sameAddr, shortAddr } from './walletUtil'
import { buildApprovalSignable } from './approvalTypedData'

/** Status under the server summary while a money action waits for the session wallet's signature. */
export function WalletApprovalBody({ ap, left }: { ap: ActiveApproval; left: number }) {
  const { walletPhase: ph, walletNote: note } = ap
  const text = ap.phase === 'sending' ? 'Approved. Sending now…' : ap.phase === 'cancelling' ? 'Cancelling…'
    : ph === 'signing' ? 'Check your wallet' : ph === 'submitting' ? 'Checking your signature…' : ph === 'rejected' ? 'You declined in your wallet' : 'Waiting for your approval in your wallet'
  const bad = ph === 'rejected' || ph === 'error'
  return (
    <>
      <div className={`mt-3 flex items-center gap-2.5 rounded-[var(--bk-r-control)] px-3 py-2.5 ${bad ? 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]' : 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]'}`} role="status" aria-live="polite">
        {!bad && <span aria-hidden className="w-4 h-4 shrink-0 rounded-full border-2 border-current border-r-transparent animate-spin" />}
        <p className="text-[14px] leading-5 font-medium">{text}</p>
        {ap.phase === 'waiting' && <p className="ml-auto text-[13px] leading-[18px] tabular-nums shrink-0">{left > 0 ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired'}</p>}
      </div>
      {note && <p role="alert" className="mt-2 text-[13px] leading-[18px] text-[var(--bk-fail)]">{note}</p>}
      <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Check this matches what your wallet shows, then approve. Nothing is sent until you do.</p>
    </>
  )
}

/** Primary "Approve in your wallet" (one deliberate click = one signature request) + Cancel. Typed data is rebuilt from client constants after checking it against the summary shown. */
export function WalletApprovalActions({ ap }: { ap: ActiveApproval }) {
  const s = useBankSession()
  const { address, chainId, status } = useAccount()
  const { switchChainAsync } = useSwitchChain()
  const { signTypedDataAsync } = useSignTypedData()
  const reconnect = useReconnectBankWallet()
  const wrongAccount = status === 'connected' && !sameAddr(address, s.walletAddress)
  const away = status !== 'connected'
  const working = ap.walletPhase === 'signing' || ap.walletPhase === 'submitting'
  const busy = ap.phase !== 'waiting' || working

  const approve = async () => {
    approvalStore.patch({ walletPhase: 'signing', walletNote: undefined })
    try {
      const td = await bankWalletApprovals.typedData(ap.id)
      // Everything is checked against client constants and the summary on screen; the server's `types` are never signed.
      const signable = buildApprovalSignable(td, { approvalId: ap.id, summary: ap.summary, sessionWallet: s.walletAddress, connected: address, walletChainId: s.walletChainId })
      const want = signable.domain.chainId
      if (!isSupportedChain(want)) throw new Error(`This approval is for a network the bank sign-in doesn't support (${want}).`)
      if (chainId !== want) await switchChainAsync({ chainId: want }) // the wallet must be on the domain's chain first
      const signature = await signTypedDataAsync(signable as Parameters<typeof signTypedDataAsync>[0])
      approvalStore.patch({ walletPhase: 'submitting' })
      await bankWalletApprovals.approve(ap.id, signature)
      // The transport's poll sees "approved" within a couple of seconds and re-sends the original request with X-Bank-Approval.
    } catch (e) {
      if (isRejection(e)) { approvalStore.patch({ walletPhase: 'rejected', walletNote: 'Nothing was approved. You can try again or cancel this request.' }); return }
      const x = e instanceof BankApiError ? e : null
      const note = x && (x.code === 'APPROVAL_WRONG_WALLET_SESSION' || x.code === 'APPROVAL_NOT_CREATED_HERE') ? 'Approve this where you requested it.'
        : x && x.code === 'APPROVAL_WRONG_WALLET' ? 'Wrong account connected. Switch to the wallet you signed in with.'
        : x && x.status === 409 ? 'This request expired or was already decided. Cancel it and start again.'
        : x && x.status === 429 ? 'Too many attempts. Wait a moment and try again.'
        : x && x.status === 503 ? "Checking your wallet's signature is slow or unavailable. Try again in a moment."
        : x ? humanError(e) : e instanceof Error ? e.message : "Couldn't complete the approval. Try again."
      approvalStore.patch({ walletPhase: 'error', walletNote: note })
    }
  }

  return (
    <div className="flex flex-col gap-1">
      {wrongAccount && <p role="alert" className="text-[13px] leading-[18px] text-[var(--bk-fail)]">Wrong account connected ({shortAddr(address)}). Switch back to {shortAddr(s.walletAddress)} in your wallet.</p>}
      {away && <p role="alert" className="text-[13px] leading-[18px] text-[var(--bk-fail)]">Your wallet isn't connected. Reconnect it to approve.</p>}
      {away && <Button variant="secondary" block onClick={() => void reconnect().catch(() => approvalStore.patch({ walletNote: "Couldn't reconnect. Open your wallet, unlock it and try again." }))}>Reconnect wallet</Button>}
      <Button block loading={working} disabled={busy || wrongAccount || away} onClick={() => void approve()}>{ap.walletPhase === 'rejected' || ap.walletPhase === 'error' ? 'Try again in your wallet' : 'Approve in your wallet'}</Button>
      <Button variant="text" disabled={ap.phase !== 'waiting' || ap.walletPhase === 'submitting'} onClick={() => approvalStore.patch({ cancelRequested: true })} className="self-center">Cancel request</Button>
      <span className="sr-only">{networkName(chainId)}</span>
    </div>
  )
}
