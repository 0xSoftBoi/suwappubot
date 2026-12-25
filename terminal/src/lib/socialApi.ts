import { request } from './api'

export type FeedKind = 'for-you' | 'following' | 'latest'

export interface SocialActor {
  traderId: string
  name: string
  emoji: string | null
  trades: number
  winRate: number | null
  // Only whole cards say how the viewer relates to the trader. Stream events do not.
  isFollowed?: boolean
  isYou?: boolean
}

export interface SocialTrade {
  side: 'buy' | 'sell' | 'swap'
  token: string
  chain: string
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amountUsd: number | null
  receivedUsd: number | null
}

export type SocialEventType =
  | 'swap.completed'
  | 'copy.completed'
  | 'swap.corrected'
  | 'swap.retracted'
  | 'token.momentum'
  | 'actor.withdrawn'
  | 'card.removed'

/** What the live stream sends. */
export interface SocialEvent {
  id: string
  cursor: string
  type: SocialEventType
  rootId: string
  revision: number
  occurredAt: string
  publishedAt: string
  /** `actor.withdrawn` carries the trader id alone, `card.removed` nobody. */
  actor: SocialActor | null
  trade: SocialTrade | null
  copiedFrom: { traderId: string; name: string } | null
  momentum: { token: string; chain: string; traderCount: number; windowMinutes: number } | null
}

export interface SocialAction {
  eligible: boolean
  reasonCode: string | null
  reason: string | null
  market: { chain: string; token: string } | null
  paper?: {
    eligible: boolean
    reasonCode: string | null
    reason: string | null
    requiresAcknowledgement: boolean
  }
}

/** What the feeds return: an event plus everything needed to act on it. */
export interface SocialCard extends SocialEvent {
  action: SocialAction
  /** `notices` are neutral remarks about activity in the feed, in the API's own words. */
  risk: { status: string; href: string; notices?: { code: string; text: string }[] }
}

export interface FeedPage {
  items: SocialCard[]
  nextCursor: string | null
  emptyReason: 'not_following_anyone' | 'no_activity' | null
  /** First page only. Everything up to here is already reflected in `items`. */
  liveCursor: string | null
}

export interface CardRisk {
  status: 'no_warnings' | 'caution' | 'high' | 'unknown'
  flags: { label: string; level: 'danger' | 'warn' | 'ok' }[]
  sources: string[]
  checkedAt: string | null
  /** The action of the card that was asked about, now that the warnings are known. */
  action?: SocialAction
}

export interface SharingState {
  shareTrades: boolean
  showAmounts: boolean
  profilePublic: boolean
  traderId: string | null
  publicName: string | null
  /** An operator took this person's trades off the feed. */
  suspended?: boolean
  /** Null while suspended means that no end is set. */
  suspendedUntil?: string | null
  /** False while trades signed in the person's own wallet are left out. */
  sharesWebWalletTrades?: boolean
}

export interface SharingUpdate {
  shareTrades?: boolean
  showAmounts?: boolean
  publicName?: string
  makeProfilePublic?: boolean
}

export type SignalRequest =
  | { kind: 'mute_trader'; traderId: string }
  | { kind: 'mute_token'; chain: string; token: string }
  | { kind: 'not_interested'; eventId: string }

export interface MutedSignal {
  id: string
  kind: 'mute_trader' | 'mute_token'
  label: string | null
  createdAt: string
}

/** Which parts of the feed are on. An operator can change `readOnly` at any time. */
export interface SocialConfig {
  feed?: boolean
  readOnly?: boolean
  notifications?: boolean
  paper?: boolean
  metrics?: boolean
  /** True while an operator has the feed turned off, unlike `feed`. */
  installed?: boolean
  paperCopyUsd?: number
}

const BASE = '/webapp/social'

export const socialApi = {
  config: () => request<SocialConfig>(`${BASE}/config`),

  feed(kind: FeedKind, cursor?: string | null, limit = 20) {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return request<FeedPage>(`${BASE}/feed/${kind}?${params}`)
  },

  event: (id: string) => request<SocialCard>(`${BASE}/events/${encodeURIComponent(id)}`),
  risk: (href: string) => request<CardRisk>(href),

  setFollow: (traderId: string, follow: boolean) =>
    request<{ following: boolean; copying: boolean }>(`${BASE}/follows/${traderId}`, {
      method: follow ? 'PUT' : 'DELETE',
    }),

  signals: () => request<{ items: MutedSignal[] }>(`${BASE}/signals`),
  addSignal: (body: SignalRequest) =>
    request<{ id: string }>(`${BASE}/signals`, { method: 'POST', body: JSON.stringify(body) }),
  removeSignal: (id: string) =>
    request<{ removed: boolean }>(`${BASE}/signals/${id}`, { method: 'DELETE' }),

  sharing: () => request<SharingState>(`${BASE}/me/sharing`),
  updateSharing: (body: SharingUpdate) =>
    request<SharingState>(`${BASE}/me/sharing`, { method: 'PUT', body: JSON.stringify(body) }),
}

export type SocialApi = typeof socialApi

export function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : undefined
}

/** The operator switch refused this. A database outage also answers 503, but names no wait. */
export function isSwitchedOff(error: unknown): boolean {
  return errorStatus(error) === 503 && (error as { retryAfter?: unknown }).retryAfter !== undefined
}

export function errorMessage(error: unknown, fallback: string): string {
  const detail = (error as { detail?: unknown } | null)?.detail
  return typeof detail === 'string' && detail ? detail : fallback
}
