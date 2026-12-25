import { BANK_CHAIN_IDS, BANK_CHAIN_NAMES } from '../../../lib/bankWalletConfig'

export const shortAddr = (a: string | null | undefined) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '')
export const sameAddr = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
export const isSupportedChain = (id?: number | null): id is number => typeof id === 'number' && BANK_CHAIN_IDS.includes(id)
export const networkName = (id?: number | null) => (id == null ? 'Unknown network' : BANK_CHAIN_NAMES[id] ?? `Unsupported network (${id})`)

/** The user closed or refused the prompt in their wallet (EIP-1193 4001, viem UserRejectedRequestError, or a wallet's own wording). */
export function isRejection(e: unknown): boolean {
  let x: unknown = e
  for (let i = 0; i < 4 && x; i++) {
    const o = x as { code?: number; name?: string; message?: string; cause?: unknown }
    if (o.code === 4001 || o.name === 'UserRejectedRequestError') return true
    if (typeof o.message === 'string' && /user (rejected|denied|cancel)|rejected the request|request rejected|denied (message|transaction)|user closed/i.test(o.message)) return true
    x = o.cause
  }
  return false
}

/** Last-used bank wallet (id + name only, no address, no secrets). Lets the sign-in screen offer "Continue with ..." and the session reconnect silently. */
const LAST_KEY = 'suwappu-bank.last-wallet'
export type LastWallet = { id: string; name: string }
export function readLastWallet(): LastWallet | null {
  try { const j = JSON.parse(localStorage.getItem(LAST_KEY) ?? 'null'); return j && typeof j.id === 'string' && typeof j.name === 'string' ? { id: j.id, name: j.name } : null } catch { return null }
}
export function rememberWallet(w: LastWallet) { try { localStorage.setItem(LAST_KEY, JSON.stringify(w)) } catch { /* private mode */ } }
export function forgetWallet() { try { localStorage.removeItem(LAST_KEY) } catch { /* private mode */ } }
