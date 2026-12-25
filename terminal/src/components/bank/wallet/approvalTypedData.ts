import type { ApprovalSummary } from '../../../lib/bankApproval'
import type { WalletTypedData } from '../../../lib/bankApi'
import { keccak256, toHex } from 'viem'
import { sameAddr } from './walletUtil'

/**
 * SECURITY: the ONLY place an EIP-712 payload is built for signing. The server's `types` are never passed through:
 * the object handed to signTypedData is made of THESE constants + values that were checked against what the page is showing.
 * Mirror of api-ts/src/services/bank/walletAuth.ts APPROVAL_TYPES (public constant). A tampered response therefore cannot
 * turn this into a token Permit / Permit2 / any other structure.
 */
export const APPROVAL_TYPES = {
  Approval: [
    { name: 'approvalId', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'recipient', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'amountMinor', type: 'string' },
    { name: 'asset', type: 'string' },
    { name: 'network', type: 'string' },
    { name: 'payingAccount', type: 'string' },
    { name: 'requestHash', type: 'bytes32' },
    { name: 'expiresAt', type: 'uint256' },
    { name: 'wallet', type: 'address' },
  ],
} as const
export const APPROVAL_MISMATCH = "This approval doesn't match what's shown. Nothing was signed."
const FIELDS = APPROVAL_TYPES.Approval.map((f) => f.name)
const SALT = /^0x[0-9a-fA-F]{64}$/

/** Deployment salt, same derivation as api-ts walletAuth.ts domainSaltFor: keccak256(toHex('suwappu-bank:' + public host, lower-case)). The host is the page's own. */
export function expectedSalt(host: string = typeof window !== 'undefined' ? window.location.host : ''): string | null {
  return host ? keccak256(toHex(`suwappu-bank:${host.trim().toLowerCase()}`)) : null
}

/** "1.00 USDC" exactly as the server renders it (>=2 decimals, trailing zeros beyond trimmed). */
function humanAmount(minor: string, decimals: number, asset: string): string {
  const s = BigInt(minor).toString().padStart(decimals + 1, '0')
  const i = s.slice(0, s.length - decimals); const f = s.slice(s.length - decimals).replace(/0+$/, '').padEnd(2, '0')
  return `${i}.${f} ${asset}`
}
/** What the page shows, in the message's fields. */
export function shownFields(sm: ApprovalSummary): Record<string, string> {
  const a = sm.amount
  return {
    action: String(sm.title ?? ''), recipient: String(sm.to?.display ?? ''),
    amount: a ? humanAmount(a.minor, a.decimals, a.asset) : '', amountMinor: a ? String(a.minor) : '', asset: a ? String(a.asset) : '',
    network: String(sm.to?.chain ?? ''), payingAccount: String(sm.fromAccount ?? ''),
  }
}
const onlyKeys = (o: object, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k))

export type ApprovalCtx = { approvalId: string; summary: ApprovalSummary; sessionWallet: string | null; connected: string | undefined; walletChainId: number | null; host?: string; nowMs?: number }
/** Returns the signable object (client types + validated values) or throws Error(reason). */
export function buildApprovalSignable(td: WalletTypedData, ctx: ApprovalCtx) {
  const bad = (why: string): never => { throw new Error(`${APPROVAL_MISMATCH} (${why})`) }
  if (!td || typeof td !== 'object' || !td.domain || !td.message || !td.types) return bad('shape')
  if (td.primaryType !== 'Approval') bad('primaryType')
  const tk = Object.keys(td.types); if (!onlyKeys(td.types, ['Approval', 'EIP712Domain']) || !tk.includes('Approval')) bad('types')
  const d = td.domain as Record<string, unknown>
  if (!onlyKeys(d, ['name', 'version', 'chainId', 'salt'])) bad('domain keys')
  if (d.name !== 'Suwappu Bank' || d.version !== '1') bad('domain')
  const chainId = Number(d.chainId)
  if (!Number.isSafeInteger(chainId) || ctx.walletChainId == null || chainId !== ctx.walletChainId) bad('chain')
  // REQUIRED: a missing or different salt means the payload was made for another deployment (or tampered). Nothing is signed.
  const want = expectedSalt(ctx.host)
  if (!want || typeof d.salt !== 'string' || !SALT.test(d.salt) || d.salt.toLowerCase() !== want.toLowerCase()) bad('salt')
  const salt = want
  const m = td.message as Record<string, unknown>
  if (!onlyKeys(m, FIELDS) || FIELDS.some((k) => !(k in m))) bad('message keys')
  if (!ctx.sessionWallet || !ctx.connected || typeof m.wallet !== 'string' || !sameAddr(m.wallet, ctx.sessionWallet) || !sameAddr(m.wallet, ctx.connected)) bad('wallet')
  if (m.approvalId !== ctx.approvalId) bad('approvalId')
  const exp = Number(m.expiresAt)
  if (!Number.isSafeInteger(exp) || exp * 1000 <= (ctx.nowMs ?? Date.now())) bad('expiry')
  if (typeof m.requestHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(m.requestHash)) bad('requestHash')
  const shown = shownFields(ctx.summary)
  for (const [k, v] of Object.entries(shown)) if (m[k] !== v) bad(k)
  const message = { ...Object.fromEntries(['approvalId', 'action', 'recipient', 'amount', 'amountMinor', 'asset', 'network', 'payingAccount'].map((k) => [k, m[k] as string])), requestHash: m.requestHash as `0x${string}`, expiresAt: BigInt(exp), wallet: m.wallet as `0x${string}` }
  return { domain: { name: 'Suwappu Bank', version: '1', chainId, salt: salt as `0x${string}` }, types: APPROVAL_TYPES, primaryType: 'Approval' as const, message }
}
