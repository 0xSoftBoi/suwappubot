import { sameAddr } from './walletUtil'
import { BANK_CHAIN_IDS } from '../../../lib/bankWalletConfig'

export const SIWE_STATEMENT = 'Sign in to Suwappu Bank. This does not move funds or approve any transaction.'
export const SIWE_REFUSED = "This sign-in request doesn't look right, so your wallet was not asked to sign. Nothing was signed."

/** Strict EIP-4361 check against the PAGE'S OWN origin; returns a reason or null. No extra lines, resources or fields are accepted. */
export function checkSiwe(message: string, ctx: { address: string; chainId: number; host: string; origin: string; nowMs?: number }): string | null {
  const L = message.split('\n')
  if (L.length !== 11) return 'shape'
  const m0 = /^(\S+) wants you to sign in with your Ethereum account:$/.exec(L[0])
  if (!m0 || m0[1] !== ctx.host) return 'domain'
  if (!sameAddr(L[1], ctx.address) || !/^0x[0-9a-fA-F]{40}$/.test(L[1])) return 'address'
  if (L[2] !== '' || L[3] !== SIWE_STATEMENT || L[4] !== '') return 'statement'
  const uri = /^URI: (\S+)$/.exec(L[5])?.[1]
  if (!uri || !(uri === `${ctx.origin}/bank` || uri.startsWith(`${ctx.origin}/`))) return 'uri'
  if (L[6] !== 'Version: 1') return 'version'
  const cid = /^Chain ID: (\d+)$/.exec(L[7])?.[1]
  if (!cid || Number(cid) !== ctx.chainId || !BANK_CHAIN_IDS.includes(Number(cid))) return 'chain'
  if (!/^Nonce: [A-Za-z0-9]{8,}$/.test(L[8])) return 'nonce'
  const iat = /^Issued At: (\S+)$/.exec(L[9])?.[1]; const exp = /^Expiration Time: (\S+)$/.exec(L[10])?.[1]
  if (!iat || !exp) return 'times'
  const now = ctx.nowMs ?? Date.now(); const e = Date.parse(exp)
  if (!Number.isFinite(e) || Number.isNaN(Date.parse(iat)) || e <= now || e > now + 10 * 60_000) return 'expiry'
  return null
}
