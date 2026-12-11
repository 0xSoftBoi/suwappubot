import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { decodeFunctionData, erc20Abi, isAddress } from 'viem'
import { BankApiError, bankWalletTx, type WalletBalancesRes, type WalletUnsignedTx } from '../../../lib/bankApi'
import { bankMode } from '../../../lib/bankAuth'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { humanError } from '../humanError'
import { sameAddr } from './walletUtil'
import { TOKEN_REGISTRY, registryToken } from './tokenRegistry'

export const MISMATCH = "This transaction doesn't match what you reviewed. Nothing was sent."

/** Plain decimal text for a base-unit amount (no grouping), bigint math only. Used for Max. */
export function minorToPlain(minor: string, decimals: number): string {
  const s = BigInt(minor).toString().padStart(decimals + 1, '0')
  const w = s.slice(0, s.length - decimals); const f = s.slice(s.length - decimals).replace(/0+$/, '')
  return f ? `${w}.${f}` : w
}

/**
 * Defence in depth against a tampered/buggy response: the unsigned tx is decoded HERE and must be exactly
 * ERC-20 transfer(recipient, amount) on the token contract, for what the user reviewed. Returns null when it matches, else a reason.
 */
export function assertTransfer(res: WalletUnsignedTx, expect: { recipient: string; amountMinor: string; chainId: number; asset: string }, wallet: string | null, connected?: string | null): string | null {
  try {
    const { tx, summary } = res
    const reg = registryToken(expect.chainId, expect.asset) // pinned client-side: chain and token NEVER come from the response
    if (!reg) return 'registry'
    if (tx.chainId !== expect.chainId || !(tx.chainId in TOKEN_REGISTRY)) return 'chain'
    if (!isAddress(tx.to, { strict: false }) || !/^0x[0-9a-fA-F]*$/.test(tx.data)) return 'bad_shape'
    if (!sameAddr(tx.to, reg.address)) return 'token'
    if (tx.value !== '0') return 'value'
    if (tx.from != null && (!sameAddr(tx.from, wallet) || (connected != null && !sameAddr(tx.from, connected)))) return 'from'
    if (tx.data.length !== 10 + 128) return 'length' // transfer(address,uint256): selector + 2 words, no trailing bytes
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data })
    if (d.functionName !== 'transfer') return 'fn'
    const [to, amount] = d.args as readonly [string, bigint]
    if (!sameAddr(to, expect.recipient)) return 'recipient'
    if (!/^\d+$/.test(expect.amountMinor) || amount !== BigInt(expect.amountMinor)) return 'amount'
    if (summary.tokenAddress && !sameAddr(summary.tokenAddress, reg.address)) return 'summary'
    if (!sameAddr(summary.recipient, expect.recipient) || summary.amountMinor !== expect.amountMinor) return 'summary'
    return null
  } catch { return 'decode' }
}

/** Balances must agree with the static registry for every known asset: a different token address or decimals means a tampered response. */
export function balancesIssue(b: WalletBalancesRes | undefined): string | null {
  for (const c of b?.chains ?? []) for (const a of c.assets) {
    const reg = registryToken(c.chainId, a.asset)
    if (!reg) continue // assets outside the pinned registry (BRZ, XSGD, ...) are never offered for sending; they must not disable the pinned ones
    if (!sameAddr(a.tokenAddress, reg.address) || a.decimals !== reg.decimals) return "Your balances didn't match the token list this app trusts, so sending is switched off. Nothing was sent. Try again later."
  }
  return null
}

export function walletTxError(e: unknown, network?: string): string {
  if (e instanceof BankApiError) {
    switch (e.code) {
      case 'RECIPIENT_REFUSED': return "You can't send to this address. It is the zero address or a token contract. Nothing was sent."
      case 'INVALID_ADDRESS': return "That isn't a valid wallet address."
      case 'AMOUNT_INVALID': return "That amount isn't valid."
      case 'ASSET_UNSUPPORTED': return "That asset isn't supported on this network."
      case 'CHAIN_UNAVAILABLE': return `Can't read ${network ?? 'that network'} right now, so we can't build this. Nothing was sent. Try again in a moment.`
      case 'RATE_LIMITED': return 'Too many requests. Wait a moment and try again.'
      case 'WALLET_SESSION_REQUIRED': return 'Sign in with your wallet to use this.'
      case 'NOT_FOUND': return "We couldn't find that."
    }
  }
  return humanError(e)
}

export function useWalletBalances() {
  const s = useBankSession()
  return useQuery({ queryKey: ['wallet', 'balances'], queryFn: () => bankWalletTx.balances(), enabled: bankMode() === 'web' && s.status === 'authed' && s.authMethod === 'wallet', refetchInterval: 30_000, staleTime: 10_000, retry: 1 })
}

export { useWalletMode } from './useWalletMode'

export function useNow(ms = 5000) {
  const [n, setN] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setN(Date.now()), ms); return () => clearInterval(t) }, [ms])
  return n
}
export function ageText(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
