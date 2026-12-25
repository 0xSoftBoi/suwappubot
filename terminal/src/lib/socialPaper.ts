/**
 * Paper trading over /webapp/social/paper, and the note of a tap on a card.
 *
 * Amounts travel as decimal strings both ways and are turned into numbers only to
 * be shown. The server prices everything, so nothing here works out a price.
 */
import { request } from './api'
import {
  errorStatus,
  type CardRisk,
  type SocialAction,
  type SocialCard,
} from './socialApi'

export type PaperSide = 'buy' | 'sell'

/** What a preview, a fill and a line of the history have in common. */
export interface PaperTradeDetails {
  mode: 'paper'
  eventId: string | null
  market: { chain: string; token: string }
  side: PaperSide
  units: string
  /** Paid for a buy, received from a sell, with every cost taken off. */
  amountUsd: string
  fillPriceUsd: string
  price: { usd: string; source: string; at: string; liquidityUsd: string | null }
  costs: {
    platformFeeUsd: string
    priceImpactUsd: string
    priceImpactPercent: string
    /** Null when no source gave one. It is then not charged either. */
    networkFeeUsd: string | null
    basis: 'quote' | 'model'
    quoteSource: string | null
    note: string
  }
  risk: Pick<CardRisk, 'status' | 'flags'>
  cashAfterUsd: string
}

export interface PaperPreview extends PaperTradeDetails {
  previewId: string
  requiresAcknowledgement: boolean
  acknowledgement: string | null
  expiresInSeconds: number
}

export interface PaperFill extends PaperTradeDetails {
  fillId: string
  accountNumber: number
  source: 'card' | 'market' | 'copy'
  riskAcknowledged: boolean
  realizedPnlUsd: string | null
  filledAt: string
}

export interface PaperPosition {
  market: { chain: string; token: string }
  units: string
  averageCostUsd: string
  costUsd: string
  price: { usd: string; source: string; at: string } | null
  valueUsd: string | null
  unrealizedPnlUsd: string | null
}

export interface PaperAccount {
  mode: 'paper'
  account: { number: number; startingUsd: string; openedAt: string | null }
  cashUsd: string
  positionsValueUsd: string
  equityUsd: string
  unrealizedPnlUsd: string
  realizedPnlUsd: string
  unpricedPositions: number
  positions: PaperPosition[]
}

export type PaperSize = { amountUsd: string } | { percent: number }
export type PaperPreviewRequest = { side: PaperSide } & PaperSize &
  ({ eventId: string } | { chain: string; token: string })

export interface TapNote {
  eventId: string
  kind: 'live' | 'paper'
  riskShown: 'unchecked' | CardRisk['status']
}

const BASE = '/webapp/social'
const post = <T>(path: string, body: unknown) =>
  request<T>(`${BASE}${path}`, { method: 'POST', body: JSON.stringify(body) })

export const socialPaperApi = {
  preview: (body: PaperPreviewRequest) => post<PaperPreview>('/paper/preview', body),
  fill: (body: { previewId: string; idempotencyKey: string; acknowledgeRisk: boolean }) =>
    post<PaperFill>('/paper/fills', body),
  account: () => request<PaperAccount>(`${BASE}/paper/account`),
  fills(cursor: string | null, limit = 20) {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return request<{ items: PaperFill[]; nextCursor: string | null }>(`${BASE}/paper/fills?${params}`)
  },
  reset: (accountNumber: number) =>
    post<{ reset: boolean; account: PaperAccount['account'] }>('/paper/reset', { accountNumber }),
  noteTap: (body: TapNote) =>
    post<{ eligible: boolean; reasonCode: string | null; reason: string | null }>('/actions', body),
}

/** One per confirmed preview, sent again on every retry of it. */
export function newIdempotencyKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

/**
 * The card's buttons once its token was checked. Answers are shared by all cards
 * for one token, so only what the warnings change is taken from them. Another
 * card's age says nothing about this one.
 */
export function actionAfterRisk(card: SocialCard, risk: CardRisk | undefined): SocialAction {
  const { action } = card
  if (risk?.status !== 'high') return action
  const reasonCode = 'high_risk'
  const said = [risk.action, risk.action?.paper].find((part) => part?.reasonCode === reasonCode)
  const reason = said?.reason ?? 'Token checks found serious warnings'
  return {
    ...(action.eligible ? { eligible: false, reasonCode, reason, market: null } : action),
    paper: action.paper?.eligible
      ? { eligible: true, reasonCode, reason, requiresAcknowledgement: true }
      : action.paper,
  }
}

// ── Refusals ─────────────────────────────────────────────────────────────

export interface PaperProblem {
  code: string | null
  text: string
  /** False when the request may have gone through after all. */
  sure: boolean
}

/** What a person can do about a refusal, where that isn't obvious from its words. */
const NEXT_STEPS: Record<string, string> = {
  paused: 'Try again later.',
  stale: 'You can still sell what you hold from your paper account.',
  unlisted_token: 'It has to be listed before it can be paper traded.',
  event_gone: 'You can still sell what you hold from your paper account.',
  price_unavailable: 'Try again in a minute.',
  liquidity_unknown: 'Try again in a minute.',
  price_unreliable: 'Try again in a minute.',
  low_liquidity: 'You can still sell it if you hold it.',
  costs_exceed_amount: 'Try a larger one.',
  not_enough_cash: 'Lower the amount, or sell something in your paper account.',
  not_enough_held: 'Your paper account shows what you hold.',
  too_many_positions: 'Sell one in your paper account first.',
  risk_not_acknowledged: 'Get a new price to see them.',
  idempotency_key_reused: 'Get a new price and try again.',
}

/** The preview is still good after these, so the same tap can be repeated. */
const PASSING = new Set([
  'too_many_requests',
  'off',
  'signed_out',
  'price_unavailable',
  'liquidity_unknown',
  'price_unreliable',
])
export const isPassing = (problem: PaperProblem) => !!problem.code && PASSING.has(problem.code)

/** Answers given before the server looked at the trade. They don't say what became of it. */
const UNREAD = new Set(['too_many_requests', 'off', 'signed_out', 'paper_off'])
export const isUnread = (problem: PaperProblem) => !!problem.code && UNREAD.has(problem.code)

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`)

/** The API's own words where it gave some, and never a raw error. */
export function paperProblem(error: unknown, fallback: string): PaperProblem {
  const status = errorStatus(error) ?? 0
  const detail = (error as { detail?: unknown } | null)?.detail
  const refusal = detail as { reasonCode?: unknown; reason?: unknown } | null | undefined
  if (refusal && typeof refusal === 'object' && typeof refusal.reason === 'string') {
    const code = String(refusal.reasonCode)
    const next = NEXT_STEPS[code]
    return { code, text: `${sentence(refusal.reason)}${next ? ` ${next}` : ''}`, sure: true }
  }
  const words = typeof detail === 'string' ? detail : ''
  // The operator switch. It answers before anything is done.
  if (/^The feed is /.test(words)) return { code: 'off', text: `${sentence(words)} Try again later.`, sure: true }
  if (status === 401) return { code: 'signed_out', text: words, sure: true }
  if (status === 404) return { code: 'paper_off', text: "Paper trading isn't available right now.", sure: true }
  if (status === 429) return { code: 'too_many_requests', text: 'Wait a moment and try again.', sure: true }
  if (status >= 400 && status < 500) return { code: null, text: fallback, sure: true }
  return { code: null, text: status === 0 && words ? words : fallback, sure: false }
}

// ── Reading and showing amounts ──────────────────────────────────────────

/** A typed dollar amount as the API wants it, or null if it isn't one. */
export function parseUsd(typed: string): string | null {
  let text = typed.trim().replace(/^\$\s*/, '')
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text)) text = text.replaceAll(',', '')
  if (!/^(\d+(\.\d{0,6})?|\.\d{1,6})$/.test(text)) return null
  const value = Number(text)
  if (!(value > 0) || value > 1_000_000_000) return null
  return text.replace(/^\./, '0.').replace(/\.$/, '')
}

const dollars = (value: number, options: Intl.NumberFormatOptions) =>
  value.toLocaleString('en-US', { style: 'currency', currency: 'USD', ...options })

export function paperUsd(amount: string): string {
  const value = Number(amount)
  // Rounding a real cost to $0.00 would say that there was none.
  const tiny = value !== 0 && Math.abs(value) < 0.01
  return dollars(value, tiny ? { maximumSignificantDigits: 2 } : {})
}

/** A result, with its sign, so that it never depends on colour. */
export function paperResult(amount: string): string {
  return `${Number(amount) > 0 ? '+' : ''}${paperUsd(amount)}`
}

export const resultTone = (amount: string) =>
  Number(amount) > 0 ? 'text-bull' : Number(amount) < 0 ? 'text-bear' : 'text-terminal-text'

export const paperPrice = (amount: string) => dollars(Number(amount), { maximumSignificantDigits: 6 })
export const paperLiquidity = (amount: string) =>
  dollars(Number(amount), { notation: 'compact', maximumFractionDigits: 1 })

export function paperUnits(units: string): string {
  const value = Number(units)
  return value.toLocaleString(
    'en-US',
    value >= 1000 ? { maximumFractionDigits: 2 } : { maximumSignificantDigits: 6 },
  )
}

/** A few listed tokens have no symbol that can be looked up, only an address. */
export const tokenLabel = (token: string) =>
  token.length > 20 ? `${token.slice(0, 6)}…${token.slice(-4)}` : token

const SOURCES: Record<string, string> = {
  dexscreener: 'DexScreener',
  kyberswap: 'KyberSwap',
  jupiter: 'Jupiter',
}
export const sourceLabel = (source: string) => SOURCES[source] ?? source

export const clockTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export const dayAndTime = (iso: string) =>
  new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
