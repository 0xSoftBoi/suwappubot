import { formatUnits, isAddress, parseUnits } from 'viem'
import type { RecentSend, WalletBalance } from '../types/api'

/**
 * Pure rules for sending a custodial balance to an outside address.
 *
 * Amounts stay decimal strings or bigint units from the server to the form and
 * back; the server repeats every check, these only make mistakes visible early.
 */

export interface SendParams {
  chain: string
  token: string
  /** Exact plain decimal string, never a number. */
  amount: string
  toAddress: string
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export function checkAmount(
  text: string,
  balance: WalletBalance
): { amount: string; error: null } | { amount: null; error: string } {
  const value = text.trim()
  const fail = (error: string) => ({ amount: null, error })
  if (value.includes(',')) return fail('Use a dot for decimals and leave out commas.')
  if (!/^(\d+\.?\d*|\.\d+)$/.test(value)) return fail('Enter a valid amount.')
  if (balance.decimals == null || !balance.amountText) return fail('This balance can’t be sent from here.')
  const fraction = (value.split('.')[1] ?? '').replace(/0+$/, '')
  if (fraction.length > balance.decimals) {
    return fail(`${balance.token} has at most ${balance.decimals} decimal places on this network.`)
  }
  const units = parseUnits(value, balance.decimals)
  if (units <= 0n) return fail('Enter an amount greater than zero.')
  if (units > parseUnits(balance.amountText, balance.decimals)) return fail('More than your balance.')
  return { amount: formatUnits(units, balance.decimals), error: null }
}

/** Why this destination must not be used, or null when it looks fine. */
export function addressProblem(
  address: string,
  balance: WalletBalance,
  depositAddress: string | null,
  balances: WalletBalance[]
): string | null {
  const a = address.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return 'Not a valid address for this network.'
  const digits = a.slice(2)
  const mixedCase = digits !== digits.toLowerCase() && digits !== digits.toUpperCase()
  // Rootstock uses its own checksum scheme, so the standard one doesn't apply.
  if (mixedCase && balance.chain !== 'rootstock' && !isAddress(a, { strict: true })) {
    return 'This address has a typo: its checksum doesn’t match. Copy it again.'
  }
  const lower = a.toLowerCase()
  if (lower === ZERO_ADDRESS) return 'That’s the zero address. Anything sent there is lost.'
  if (depositAddress && lower === depositAddress.toLowerCase()) {
    return 'That’s your own Suwappu deposit address. Enter an outside address.'
  }
  if (balances.some((b) => b.chain === balance.chain && b.tokenAddress?.toLowerCase() === lower)) {
    return 'That’s a token contract, not a wallet. Tokens sent there are lost.'
  }
  return null
}

const FIELD_LABELS: Record<string, string> = {
  amount: 'Amount',
  toAddress: 'Address',
  token: 'Token',
  chain: 'Network',
}

/** Turn any API `detail` (string, coded object, or validation array) into text. */
export function detailText(detail: unknown, fallback: string): string {
  if (typeof detail === 'string' && detail.trim()) return detail
  if (Array.isArray(detail)) {
    const parts = detail.flatMap((item) => {
      if (typeof item === 'string') return [item]
      const { msg, loc } = (item ?? {}) as { msg?: unknown; loc?: unknown }
      if (typeof msg !== 'string') return []
      const field = Array.isArray(loc) ? FIELD_LABELS[String(loc[loc.length - 1])] : undefined
      return [field ? `${field}: ${msg}` : msg]
    })
    return parts.length > 0 ? parts.join('. ') : fallback
  }
  if (detail && typeof detail === 'object') {
    const { message } = detail as { message?: unknown }
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}

/** A send that definitely did not happen. */
export interface SendFailure {
  message: string
  code?: string
  field?: 'amount' | 'toAddress' | 'token'
}

/** `checking` means the outcome is unknown: never call it failed. */
export interface SendOutcome {
  kind: 'submitted' | 'checking'
  key: string
  params: SendParams
  txHash: string | null
  at: number
}

export type SendErrorVerdict =
  | { kind: 'failed'; failure: SendFailure; forgetKey: boolean }
  | { kind: 'submitted' | 'checking'; txHash: string | null }

/**
 * Decide what a thrown API error says about the money. Only an answer the send
 * route itself gave (it carries a `code`) or a plain 4xx is final. A timeout,
 * dropped connection or gateway error may have arrived after the send went out.
 */
export function classifySendError(error: unknown): SendErrorVerdict {
  const { status = 0, detail } = (error ?? {}) as { status?: number; detail?: unknown }
  const coded =
    detail && typeof detail === 'object' && !Array.isArray(detail)
      ? (detail as { code?: string; field?: SendFailure['field']; status?: string | null; txHash?: string | null })
      : null

  if (coded?.code === 'duplicate') {
    if (coded.status === 'failed' || coded.status === 'cancelled') {
      return {
        kind: 'failed',
        forgetKey: true,
        failure: {
          code: 'previous_failed',
          message: 'The earlier try of this send didn’t go through and was refunded. Check it and send again.',
        },
      }
    }
    return { kind: coded.status === 'completed' ? 'submitted' : 'checking', txHash: coded.txHash ?? null }
  }
  if (!coded?.code && (status === 0 || status === 408 || status >= 500)) {
    return { kind: 'checking', txHash: null }
  }
  return {
    kind: 'failed',
    forgetKey: coded?.code === 'key_reused',
    failure: {
      code: coded?.code,
      field: coded?.field,
      message: detailText(detail, 'This send didn’t go through. Your balance is unchanged.'),
    },
  }
}

// --- Idempotency keys -------------------------------------------------------
// One key per exact send. It outlives the modal and a page reload, so repeating
// a send whose outcome is unknown can only ever reach the original one.

const STORE_KEY = 'suwappu:send-intents:v1'
const INTENT_TTL_MS = 24 * 60 * 60 * 1000

interface SendIntent {
  userId: number | null
  key: string
  params: SendParams
  at: number
  /** Set before the request leaves; cleared only by a definite answer. */
  unknown: boolean
}

let memory: Record<string, SendIntent> | null = null

function intents(): Record<string, SendIntent> {
  if (memory === null) {
    try {
      memory = (JSON.parse(sessionStorage.getItem(STORE_KEY) ?? '{}') ?? {}) as Record<string, SendIntent>
    } catch {
      memory = {}
    }
  }
  const cutoff = Date.now() - INTENT_TTL_MS
  for (const [id, intent] of Object.entries(memory)) if (!(intent?.at > cutoff)) delete memory[id]
  return memory
}

function save() {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify(memory ?? {}))
  } catch {
    // Private mode or quota: the in-memory copy still covers this page.
  }
}

function intentId(userId: number | null, p: SendParams): string {
  return [userId ?? '', p.chain, p.token, p.amount, p.toAddress.toLowerCase()].join('|')
}

/** Start (or repeat) a send: same details, same key. */
export function beginSend(userId: number | null, params: SendParams, newKey: () => string): SendIntent {
  const store = intents()
  const id = intentId(userId, params)
  const intent = { userId, params, key: store[id]?.key ?? newKey(), at: Date.now(), unknown: true }
  store[id] = intent
  save()
  return intent
}

/** A definite answer arrived. Keep the key only if the same send may be retried. */
export function endSend(key: string, { forgetKey }: { forgetKey: boolean }) {
  const store = intents()
  for (const [id, intent] of Object.entries(store)) {
    if (intent.key !== key) continue
    if (forgetKey) delete store[id]
    else intent.unknown = false
  }
  save()
}

/** The latest send whose outcome this browser never learned, if any. */
export function unknownSend(userId: number | null): SendOutcome | null {
  const open = Object.values(intents())
    .filter((i) => i.unknown && i.userId === userId)
    .sort((a, b) => b.at - a.at)[0]
  return open ? { kind: 'checking', key: open.key, params: open.params, txHash: null, at: open.at } : null
}

// Longer than any gateway or server step in the send path.
const NO_RECORD_AFTER_MS = 3 * 60 * 1000

export type SendProgress = 'checking' | 'confirming' | 'complete' | 'refunded' | 'not_found'

/** Where a send stands, from the server's own record of it. */
export function sendProgress(
  send: SendOutcome,
  record: RecentSend | undefined,
  /** When a summary with a trustworthy send list last loaded, or 0. */
  recordsLoadedAt: number
): SendProgress {
  if (record?.status === 'completed') return 'complete'
  if (record?.status === 'failed' || record?.status === 'cancelled') return 'refunded'
  if (send.kind === 'submitted') return 'confirming'
  if (!record && recordsLoadedAt > send.at + NO_RECORD_AFTER_MS) return 'not_found'
  return 'checking'
}
