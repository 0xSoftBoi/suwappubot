import { lazy, Suspense, useLayoutEffect } from 'react'
import { Navigate, Route, Routes, useParams } from 'react-router-dom'
import { BankHome } from './BankHome'
import { AccountDetail } from './AccountDetail'
import { Send, Claim, heldClaimToken } from './Send'
import { Convert } from './Convert'
import { More } from './More'
import { Activity } from './Activity'
import { NeedsYou } from './NeedsYou'
import { Receive } from './Receive'
import { ApproveAction, ApproveLogin } from './Approve'
import { bankMode } from '../../lib/bankAuth'
import { OpenInTelegramClaim } from '../../components/bank/WebAuth'
import { Skeleton } from '../../components/bank/ui'
import { BankWalletProvider } from '../../components/bank/wallet/BankWalletProvider'
import { WebGate } from '../../components/bank/TelegramOnly'
import { TELEGRAM_ONLY_AREAS } from '../../lib/bankWebCapabilities'

const lz = <K extends string>(f: () => Promise<Record<K, React.ComponentType>>, k: K) => lazy(() => f().then((m) => ({ default: m[k] })))
const Earn = lz(() => import('./Earn'), 'Earn')
const Credit = lz(() => import('./Credit'), 'Credit')
const Ramps = lz(() => import('./Ramps'), 'Ramps')
const Cards = lz(() => import('./Cards'), 'Cards')
const Payments = lz(() => import('./Payments'), 'Payments')
const Payroll = lz(() => import('./Payroll'), 'Payroll')
const Business = lz(() => import('./Business'), 'Business')
const Agents = lz(() => import('./Agents'), 'Agents')
const Privacy = lz(() => import('./Privacy'), 'Privacy')
const Developers = lz(() => import('./Developers'), 'Developers')
const WalletRoutes = lazy(() => import('../../components/bank/wallet/WalletRoutes'))
const BankSettings = lz(() => import('./BankSettings'), 'BankSettings')

/**
 * The claim token is a bearer secret. It is copied into memory on first render and the address bar is swapped to
 * /bank/claim before paint, so it is not left in history, screenshots, shared URLs, or later Referers. Reloading or
 * going back to /bank/claim finds no token and shows the "open your link again" state (or reuses the in-memory one).
 */
function ClaimGate() {
  const { token: urlToken } = useParams()
  // Current URL token wins (so /claim/A -> /claim/B selects B); the in-memory copy only covers the stripped /bank/claim address.
  const token = urlToken ?? heldClaimToken.value
  useLayoutEffect(() => {
    if (urlToken) heldClaimToken.value = urlToken
    window.history.replaceState(window.history.state, '', '/bank/claim')
  }, [urlToken])
  // Claiming needs Telegram's signature: a browser session can only point the user there.
  if (bankMode() === 'web') return <OpenInTelegramClaim token={token} />
  return <Claim key={token ?? ''} token={token} />
}

export function BankRoutes() {
  return (
    <BankWalletProvider>
    <Suspense fallback={<div className="bk min-h-[100dvh] p-4 space-y-3" role="status" aria-label="Loading"><Skeleton className="h-6 w-1/3" /><Skeleton className="h-28 w-full !rounded-[20px]" /><Skeleton className="h-4 w-1/2" /></div>}>
      <Routes>
        <Route index element={<BankHome />} />
        <Route path="accounts/:id" element={<AccountDetail />} />
        <Route path="more" element={<More />} />
        <Route path="activity" element={<Activity />} />
        <Route path="needs-you" element={<NeedsYou />} />
        <Route path="receive" element={<Receive />} />
        <Route path="send" element={<Send />} />
        <Route path="approve/login/:id" element={<ApproveLogin />} />
        <Route path="approve/:id" element={<ApproveAction />} />
        <Route path="claim/:token" element={<ClaimGate />} />
        <Route path="claim" element={<ClaimGate />} />
        <Route path="convert" element={<Convert />} />
        <Route path="earn" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/earn']}><Earn /></WebGate>} />
        <Route path="credit" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/credit']}><Credit /></WebGate>} />
        <Route path="add" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/add']}><Ramps /></WebGate>} />
        <Route path="cashout" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/cashout']}><Ramps /></WebGate>} />
        <Route path="cards" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/cards']}><Cards /></WebGate>} />
        <Route path="payments" element={<Payments />} />
        <Route path="payroll" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/payroll']}><Payroll /></WebGate>} />
        <Route path="business" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/business']}><Business /></WebGate>} />
        <Route path="agents" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/agents']}><Agents /></WebGate>} />
        <Route path="privacy" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/privacy']}><Privacy /></WebGate>} />
        <Route path="developers" element={<WebGate {...TELEGRAM_ONLY_AREAS['/bank/developers']}><Developers /></WebGate>} />
        {bankMode() === 'web' && <Route path="wallet/*" element={<WalletRoutes />} />}
        <Route path="settings" element={<BankSettings />} />
        <Route path="*" element={<Navigate to="/bank" replace />} />
      </Routes>
    </Suspense>
    </BankWalletProvider>
  )
}
