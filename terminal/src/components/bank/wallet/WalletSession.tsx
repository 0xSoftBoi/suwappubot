import { useContext, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { WagmiContext, useAccount } from 'wagmi'
import { disconnect } from 'wagmi/actions'
import { BankApiError, bankSession } from '../../../lib/bankApi'
import { markWalletChanged } from '../../../lib/bankAuth'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { sameAddr, shortAddr } from './walletUtil'

/** Disconnects the BANK's wagmi session (its own config + storage). No-op without the bank provider; never touches the trading terminal's wallet state. */
export function useDisconnectBankWallet(): () => Promise<void> {
  const config = useContext(WagmiContext)
  return async () => { if (config) { try { await disconnect(config) } catch { /* already gone */ } } }
}

/**
 * Session <-> wallet consistency. While signed in with a wallet: the connected account changing or the wallet disconnecting ends the
 * bank session (server logout + local reset + "Wallet changed — sign in again"), so account A's data is never shown under wallet B.
 * A chain change alone does NOT sign out (signing steps re-check the chain themselves).
 */
export function WalletSessionGuard() {
  const s = useBankSession()
  const qc = useQueryClient()
  const { address, status } = useAccount()
  const ending = useRef(false)
  const active = s.status === 'authed' && s.authMethod === 'wallet' && !!s.walletAddress
  const end = async () => {
    if (ending.current) return
    ending.current = true
    markWalletChanged() // local first: nothing of the old session stays on screen
    qc.clear()
    try { await bankSession.logout() } catch (e) { void (e instanceof BankApiError) }
    ending.current = false
  }
  const mismatch = active && status === 'connected' && !sameAddr(address, s.walletAddress)
  useEffect(() => { if (mismatch) void end() }, [mismatch]) // eslint-disable-line react-hooks/exhaustive-deps
  // Disconnected: wait out the reconnect-on-load window before treating it as final.
  const gone = active && status === 'disconnected'
  useEffect(() => {
    if (!gone) return
    const t = setTimeout(() => { void end() }, 3000)
    return () => clearTimeout(t)
  }, [gone]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

/** Short address + wallet name (+ Telegram name if linked) for the session bar. */
export function WalletChip({ compact = false }: { compact?: boolean }) {
  const s = useBankSession()
  const { connector } = useAccount()
  if (s.authMethod !== 'wallet' || !s.walletAddress) return null
  const name = connector?.name
  return (
    <span className={compact ? 'text-[13px] leading-[18px]' : 'text-[12px] leading-4 text-[var(--bk-ink-2)]'} data-testid="wallet-chip">
      <span className="bk-mono" title={s.walletAddress}>{shortAddr(s.walletAddress)}</span>{name ? ` · ${name}` : ''}{s.telegramName ? ` · Telegram ${s.telegramName}` : ''}
    </span>
  )
}
