import { request } from './api'

export type ReportReason =
  | 'scam'
  | 'impersonation'
  | 'market_manipulation'
  | 'abusive_content'
  | 'undisclosed_promotion'
  | 'spam'
  | 'threat_or_illegal'
  | 'other'

export interface ReportRequest {
  /** One of the two: a card, or the trader behind it. */
  eventId?: string
  traderId?: string
  reason: ReportReason
  details?: string
}

export interface OwnReport {
  id: string
  target: { type: 'event' | 'trader'; eventId?: string; traderId: string | null; name: string | null }
  reason: ReportReason
  status: 'open' | 'in_review' | 'closed'
  createdAt: string
}

export interface BlockState {
  traderId: string
  blocked: boolean
  /** The viewer still follows this trader in copy trading. Blocking never changes that. */
  copying: boolean
}

export interface BlockedTrader {
  traderId: string
  name: string
  blockedAt: string
}

interface Page<T> {
  items: T[]
  nextCursor: string | null
}

const BASE = '/webapp/social'
const page = (cursor: string | null) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '')

export const socialSafetyApi = {
  /** Blocks by card, which works even if the trader took the card down a moment ago. */
  blockByCard: (eventId: string) =>
    request<BlockState>(`${BASE}/blocks`, { method: 'POST', body: JSON.stringify({ eventId }) }),
  unblock: (traderId: string) =>
    request<BlockState>(`${BASE}/blocks/${traderId}`, { method: 'DELETE' }),
  blocks: (cursor: string | null) => request<Page<BlockedTrader>>(`${BASE}/blocks${page(cursor)}`),

  report: (body: ReportRequest) =>
    request<{ received: boolean }>(`${BASE}/reports`, { method: 'POST', body: JSON.stringify(body) }),
  reports: (cursor: string | null) => request<Page<OwnReport>>(`${BASE}/reports${page(cursor)}`),
}
