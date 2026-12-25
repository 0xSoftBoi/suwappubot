import { useEffect, useRef } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { useAccount } from 'wagmi'
import { useReconnectBankWallet } from './WalletSession'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { WalletHome } from './WalletHome'
import { WalletSend } from './WalletSend'
import { WalletReceive } from './WalletReceive'
import { WalletActivity } from './WalletActivity'
import { WalletPayPage } from './WalletInvoice'
import { WalletDeposit, WalletOpenAccount } from './WalletAccount'
import { BankShell } from '../BankShell'

/** /bank/wallet/*: only for a wallet session. Telegram web sessions are sent home; the Mini App never mounts this. */
export default function WalletRoutes() {
  const s = useBankSession()
  const { status } = useAccount(); const reconnect = useReconnectBankWallet(); const tried = useRef(false)
  // After a reload the wagmi connection is gone (not persisted): quietly re-attach the same, already authorised wallet once.
  useEffect(() => { if (s.status === 'authed' && s.authMethod === 'wallet' && status === 'disconnected' && !tried.current) { tried.current = true; void reconnect().catch(() => undefined) } }, [status, s.status, s.authMethod]) // eslint-disable-line react-hooks/exhaustive-deps
  if (s.status === 'unknown') return <BankShell home><div /></BankShell>
  if (s.status !== 'authed' || s.authMethod !== 'wallet') return <Navigate to="/bank" replace />
  return (
    <Routes>
      <Route index element={<WalletHome />} />
      <Route path="send" element={<WalletSend />} />
      <Route path="receive" element={<WalletReceive />} />
      <Route path="pay" element={<WalletPayPage />} />
      <Route path="activity" element={<WalletActivity />} />
      <Route path="open" element={<WalletOpenAccount />} />
      <Route path="deposit" element={<WalletDeposit />} />
      <Route path="*" element={<Navigate to="/bank/wallet" replace />} />
    </Routes>
  )
}
