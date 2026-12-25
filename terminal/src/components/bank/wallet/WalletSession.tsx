import { useContext, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { WagmiContext, useAccount, useConnect } from 'wagmi'
import { disconnect } from 'wagmi/actions'
import { BankApiError, bankSession } from '../../../lib/bankApi'
import { markWalletChanged } from '../../../lib/bankAuth'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { readLastWallet, sameAddr, shortAddr } from './walletUtil'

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
  // After a page load the wallet is not connected yet. Silently reconnect the SAME injected wallet when it still reports the session's address
  // (eth_accounts never prompts); a different address ends the session; an unavailable wallet leaves the session readable and signing steps ask to reconnect.
  const { connectors, connectAsync } = useConnect()
  const tried = useRef(new Set<string>())
  useEffect(() => {
    if (!active || status !== 'disconnected') return
    const last = readLastWallet()
    const c = last ? connectors.find((x) => x.id === last.id && x.type === 'injected') : undefined
    if (!c || tried.current.has(c.id)) return
    tried.current.add(c.id)
    void (async () => {
      let accounts: readonly string[] = []
      try { accounts = await c.getAccounts() } catch { /* wallet unavailable */ }
      if (!accounts.length) return
      if (accounts.some((a) => sameAddr(a, s.walletAddress))) { try { await connectAsync({ connector: c }) } catch { /* stays readable; reconnect on demand */ } } else void end()
    })()
  }, [active, status, connectors]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

/** Short address + wallet name (+ Telegram name if linked) for the session bar. */
export function WalletChip({ compact = false }: { compact?: boolean }) {
  const s = useBankSession()
  const { connector } = useAccount()
  if (s.authMethod !== 'wallet' || !s.walletAddress) return null
  const name = connector?.name ?? readLastWallet()?.name
  return (
    <span className={compact ? 'text-[13px] leading-[18px]' : 'text-[12px] leading-4 text-[var(--bk-ink-2)]'} data-testid="wallet-chip">
      <span className="bk-mono" title={s.walletAddress}>{shortAddr(s.walletAddress)}</span>{name ? ` · ${name}` : ''}{s.telegramName ? ` · Telegram ${s.telegramName}` : ''}
    </span>
  )
}

/** Reconnect the remembered wallet on demand (one deliberate click). */
export function useReconnectBankWallet(): () => Promise<void> {
  const { connectors, connectAsync } = useConnect()
  return async () => {
    const last = readLastWallet()
    const c = last ? connectors.find((x) => x.id === last.id) : undefined
    if (!c) throw new Error('No wallet to reconnect')
    await connectAsync({ connector: c })
  }
}
