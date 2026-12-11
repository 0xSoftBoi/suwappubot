import { useEffect, useState } from 'react'
import { useConnect } from 'wagmi'
import type { Connector } from 'wagmi'
import { readLastWallet, rememberWallet } from './walletUtil'

/** The last-used injected wallet, when it is still authorised for this site (eth_accounts, which never prompts). Null otherwise. */
export function useRememberedWallet(): { connector: Connector; address: string } | null {
  const { connectors } = useConnect()
  const [r, setR] = useState<{ connector: Connector; address: string } | null>(null)
  useEffect(() => {
    let live = true
    const run = async () => {
      const last = readLastWallet()
      const c = last ? connectors.find((x) => x.id === last.id && x.type === 'injected') : undefined
      if (!c) return
      try { const a = await c.getAccounts(); if (live) setR((p) => (a[0] ? (p?.connector === c && p.address === a[0] ? p : { connector: c, address: a[0] }) : null)) } catch { if (live) setR(null) }
    }
    void run(); const t = setTimeout(run, 700) // EIP-6963 wallets announce a moment after load
    return () => { live = false; clearTimeout(t) }
  }, [connectors])
  return r
}

/** Connect (user-initiated) and remember the wallet for next time. */
export function useBankConnect() {
  const { connectAsync } = useConnect()
  return async (connector: Connector) => { const res = await connectAsync({ connector }); rememberWallet({ id: connector.id, name: connector.name }); return res }
}
