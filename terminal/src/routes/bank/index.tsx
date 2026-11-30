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
        <Route path="earn" element={<Earn />} />
        <Route path="credit" element={<Credit />} />
        <Route path="add" element={<Ramps />} />
        <Route path="cashout" element={<Ramps />} />
        <Route path="cards" element={<Cards />} />
        <Route path="payments" element={<Payments />} />
        <Route path="payroll" element={<Payroll />} />
        <Route path="business" element={<Business />} />
        <Route path="agents" element={<Agents />} />
        <Route path="privacy" element={<Privacy />} />
        <Route path="developers" element={<Developers />} />
        <Route path="settings" element={<BankSettings />} />
        <Route path="*" element={<Navigate to="/bank" replace />} />
      </Routes>
    </Suspense>
  )
}
