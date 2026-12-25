import { request } from './api'
import { errorStatus, type SocialCard } from './socialApi'

export type FollowMode = 'notify' | 'off' | 'paper'
export type AlertChannel = 'telegram' | 'push'

export interface SocialAlert {
  id: string
  /** Position in the inbox. Not a position in the event stream. */
  cursor: string
  createdAt: string
  readAt: string | null
  /** False once the trade may no longer be shown. Then there is no card and no event id. */
  available: boolean
  unavailableReason: string | null
  why: { code: string; text: string }
  eventId: string | null
  card: SocialCard | null
}

export interface AlertsPage {
  items: SocialAlert[]
  nextCursor: string | null
  unread: number
}

export interface QuietHours {
  start: string
  end: string
  timeZone: string
}

export interface AlertSettings {
  /** In the order they are tried. An alert goes out on one of them. */
  channels: AlertChannel[]
  available: Record<AlertChannel, boolean>
  /** The account-wide switch. While it is off nothing is sent outside the app. */
  accountNotifications: boolean
  quietHours: QuietHours | null
  hourlyCap: number
  overCap: 'digest' | 'drop'
}

/** Only the fields that are sent change. `quietHours: null` switches them off. */
export type AlertSettingsUpdate = Partial<
  Pick<AlertSettings, 'channels' | 'quietHours' | 'hourlyCap' | 'overCap'>
>

export interface TraderAlerts {
  traderId: string
  name: string
  following: boolean
  mode: FollowMode | null
  /** Copy trading, for information. It is set up on its own screen, never here. */
  copy: { mode: string } | null
}

export interface TokenAlert {
  id: string
  chain: string
  token: string
  mode: 'notify' | 'off'
  minTraders: number | null
  minUsd: number | null
}

export type TokenAlertUpdate = Pick<TokenAlert, 'chain' | 'token' | 'minTraders' | 'minUsd'>

/** The parts of GET /webapp/social/config these screens depend on. */
export interface AlertFlags {
  notifications?: boolean
  paper?: boolean
  /** Dollars of paper money per copied trade, when the server says how much. */
  paperCopyUsd?: number | string | null
}

const BASE = '/webapp/social/notifications'
const send = <T>(method: string, path: string, body?: unknown) =>
  request<T>(BASE + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

export const alertsApi = {
  inbox(cursor: string | null) {
    const params = new URLSearchParams({ limit: '20' })
    if (cursor) params.set('cursor', cursor)
    return request<AlertsPage>(`${BASE}?${params}`)
  },
  unread: () => request<{ unread: number }>(`${BASE}/unread`),
  read: (id: string) => send<{ unread: number }>('POST', `/${encodeURIComponent(id)}/read`),
  /** `upTo` keeps an alert that arrives meanwhile unread. */
  readAll: (upTo: string) => send<{ unread: number }>('POST', '/read-all', { upTo }),

  settings: () => request<AlertSettings>(`${BASE}/settings`),
  updateSettings: (body: AlertSettingsUpdate) => send<AlertSettings>('PUT', '/settings', body),

  traders: () => request<{ items: TraderAlerts[] }>(`${BASE}/traders`),
  trader: (id: string) => request<TraderAlerts>(`${BASE}/traders/${id}`),
  setTrader: (id: string, mode: FollowMode) => send<TraderAlerts>('PUT', `/traders/${id}`, { mode }),

  tokens: () => request<{ items: TokenAlert[] }>(`${BASE}/tokens`),
  saveToken: (body: TokenAlertUpdate) =>
    send<TokenAlert>('PUT', '/tokens', { ...body, mode: 'notify' }),
  removeToken: (id: string) => send<{ removed: boolean }>('DELETE', `/tokens/${id}`),
}

/** The API stops counting at 99, so 99 can mean more. */
const UNREAD_LIMIT = 99

export function unreadLabel(unread: number): string {
  return unread >= UNREAD_LIMIT ? `${UNREAD_LIMIT}+` : String(unread)
}

/** What to tell the person. Only answers written for them are passed on. */
export function alertsError(error: unknown, fallback: string): string {
  const status = errorStatus(error)
  const detail = (error as { detail?: unknown } | null)?.detail
  if (status === 401) return 'Your session ended. Sign in again.'
  if (status === 404) return "This isn't available anymore."
  if (status === 429) return 'Too many tries. Wait a moment and try again.'
  if (status === 503) return "This can't be changed right now. Try again later."
  if ((status === 409 || status === 422) && typeof detail === 'string' && detail) return detail
  return fallback
}

/** The alert routes answer 404 when the feature is off and 503 while it is paused. */
export function alertsAreOff(error: unknown): boolean {
  const status = errorStatus(error)
  return status === 404 || status === 503
}

/** Matches how the server tells tokens apart: only addresses off EVM keep their case. */
function tokenKey({ chain, token }: { chain: string; token: string }): string {
  const isCaseSensitive = token.length > 20 && !token.startsWith('0x')
  return `${chain.toLowerCase()}:${isCaseSensitive ? token : token.toLowerCase()}`
}

export function isSameToken(
  a: { chain: string; token: string },
  b: { chain: string; token: string },
): boolean {
  return tokenKey(a) === tokenKey(b)
}

/** Long token names are addresses, which nobody reads in full. */
export function tokenLabel(token: string): string {
  return token.length > 20 ? `${token.slice(0, 6)}...${token.slice(-4)}` : token
}

export function dollars(value: number): string {
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  })
}

const MAX_MIN_USD = 1e12

/** An optional dollar amount as typed. `null` is empty, `undefined` is not an amount. */
export function parseMinUsd(text: string): number | null | undefined {
  const typed = text.trim().replace(/^\$\s*/, '')
  if (!typed) return null
  // A comma only between thousands, so that "1,5" is refused and not read as 15.
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(typed)) return undefined
  const value = Number(typed.replace(/,/g, ''))
  return value > 0 && value <= MAX_MIN_USD ? value : undefined
}

export function paperCopyAmount(flags: AlertFlags): string {
  const usd = Number(flags.paperCopyUsd ?? 0)
  return usd > 0 ? dollars(usd) : 'a small fixed paper amount'
}

/** Copy trading as text. The word "real" matters: it is the only one that spends money. */
export function copyTradingText(mode: string): string {
  if (mode === 'auto') return 'Copy trading is on for this trader and uses real money.'
  if (mode === 'paper') return 'Copy trading makes paper copies of this trader.'
  if (mode === 'notify') return 'Copy trading also tells you about this trader. It copies nothing.'
  return 'Copy trading is set up for this trader.'
}

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** Zones to pick from, always with the saved one and this device's. */
export function timeZones(saved: string): string[] {
  const listed = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
  const all = listed ? listed('timeZone') : []
  return [...new Set([...all, 'UTC', deviceTimeZone(), saved])].sort()
}
