import { captureTerminalEvent, sanitizePath } from './posthog'

/**
 * Typed trading-funnel events for the terminal. Mirrors components/bank/track.ts.
 * Every event goes to PostHog AND to the first-party pipe (api-ts POST /v1/web/event).
 *
 * PRIVACY: properties are enums / booleans / coarse buckets / chain + token SYMBOLS only.
 * Never pass exact amounts, addresses, handles, user or order ids, tx hashes, tokens or free text.
 * Fire-and-forget: never throws, never blocks, never awaited.
 */
export type AuthMethod = 'telegram' | 'siwe' | 'solana' | 'passkey' | 'oauth'
export type SizeBucket = '<10' | '10-100' | '100-1k' | '1k-10k' | '10k+' | 'unknown'
export type Custody = 'custodial' | 'external'
export type Side = 'long' | 'short' | 'buy' | 'sell'

export type TerminalEvent =
  | { e: 'app_opened'; p: { telegram: boolean; ft_source?: string; ft_medium?: string; ft_campaign?: string } }
  | { e: 'auth_started'; p: { method: AuthMethod } }
  | { e: 'auth_completed'; p: { method: AuthMethod } }
  | { e: 'auth_failed'; p: { method: AuthMethod; reason: string } }
  | { e: 'wallet_connected'; p: { provider: string } }
  | { e: 'quote_requested'; p: { chain: string; crossChain: boolean; sizeBucket: SizeBucket } }
  | { e: 'quote_received'; p: { chain: string; crossChain: boolean; sizeBucket: SizeBucket } }
  | { e: 'quote_failed'; p: { chain: string; crossChain: boolean; sizeBucket: SizeBucket; code: string } }
  | { e: 'swap_submitted'; p: { chain: string; crossChain: boolean; sizeBucket: SizeBucket; custody: Custody } }
  | { e: 'swap_result'; p: { status: string; custody: Custody; chain: string } }
  | { e: 'limit_order_created'; p: { orderType: string; sizeBucket: SizeBucket } }
  | { e: 'limit_order_failed'; p: { orderType: string; code: string } }
  | { e: 'dca_created'; p?: undefined }
  | { e: 'perps_order_submitted'; p: { venue: string; side: Side; orderType?: string } }
  | { e: 'perps_order_result'; p: { venue: string; side: Side; ok: boolean } }
  | { e: 'predict_order_submitted'; p: { venue: string; side: Side } }
  | { e: 'predict_order_result'; p: { venue: string; side: Side; ok: boolean } }
  | { e: 'deposit_viewed'; p?: undefined }
  | { e: 'deposit_address_copied'; p: { chain: string } }
  | { e: 'withdraw_submitted'; p: { chain: string; token: string; sizeBucket: SizeBucket } }
  | { e: 'withdraw_result'; p: { chain: string; ok: boolean } }
  | { e: 'error_shown'; p: { area: string; code: string } }

const SESSION_KEY = 'suwappu_sid'
const STABLES = new Set(['USDC', 'USDT', 'DAI', 'USDE', 'USDS', 'USDG', 'PYUSD', 'FDUSD', 'USD'])

/** Coarse USD bucket. NaN / non-positive / missing -> 'unknown'. */
export function usdBucket(usd: number | null | undefined): SizeBucket {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return 'unknown'
  if (usd < 10) return '<10'
  if (usd < 100) return '10-100'
  if (usd < 1000) return '100-1k'
  if (usd < 10000) return '1k-10k'
  return '10k+'
}

/**
 * Best-effort USD size for a token amount. Stablecoins count 1:1; otherwise the price is derived from the
 * token's own balance/balanceUsd ratio when present. Anything else is 'unknown' (never guessed).
 */
export function sizeBucketFor(
  token: { symbol?: string; balance?: string; balanceUsd?: number } | null | undefined,
  amount: string | number | null | undefined,
): SizeBucket {
  const n = typeof amount === 'number' ? amount : parseFloat(String(amount ?? ''))
  if (!token || !Number.isFinite(n) || n <= 0) return 'unknown'
  if (token.symbol && STABLES.has(token.symbol.toUpperCase())) return usdBucket(n)
  const bal = parseFloat(token.balance ?? '')
  if (Number.isFinite(bal) && bal > 0 && typeof token.balanceUsd === 'number') return usdBucket((token.balanceUsd / bal) * n)
  return 'unknown'
}

/** Short, non-identifying error code from a thrown API error (HTTP status or a fixed word). */
export function errCode(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status > 0) return `http_${status}`
  if (typeof status === 'number') return 'network'
  return 'unknown'
}

function sid(): string | null {
  try {
    let s = sessionStorage.getItem(SESSION_KEY)
    if (!s) {
      s = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')
      sessionStorage.setItem(SESSION_KEY, s)
    }
    return s
  } catch {
    return null
  }
}

function recordFirstParty(name: string, props?: Record<string, unknown>): void {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
  if (nav.doNotTrack === '1' || nav.globalPrivacyControl) return
  const s = sid()
  if (!s) return
  let ref = ''
  try {
    if (document.referrer) {
      const host = new URL(document.referrer).hostname
      if (host !== window.location.hostname) ref = host
    }
  } catch { /* malformed referrer */ }
  const q = new URLSearchParams(window.location.search)
  // The server keeps at most 8 props; surface takes one slot.
  const flat: Record<string, string | number | boolean> = { surface: 'terminal' }
  for (const [k, v] of Object.entries(props ?? {})) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') flat[k] = v
  }
  const base = (import.meta.env.VITE_API_URL as string | undefined) || ''
  void fetch(`${base}/v1/web/event`, {
    method: 'POST',
    // text/plain keeps this a simple request (no CORS preflight).
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({
      name,
      path: sanitizePath(window.location.pathname),
      sid: s,
      ref,
      utm: { source: q.get('utm_source') ?? undefined, medium: q.get('utm_medium') ?? undefined, campaign: q.get('utm_campaign') ?? undefined },
      props: flat,
    }),
    credentials: 'omit',
    keepalive: true,
  }).catch(() => { /* analytics never surfaces an error */ })
}

/** Fire-and-forget. The `e`/`p` pairing is checked by the compiler. */
export function track(ev: TerminalEvent): void {
  try {
    if (typeof window === 'undefined') return
    const p = ev.p as Record<string, unknown> | undefined
    captureTerminalEvent(ev.e, { surface: 'terminal', ...p })
    recordFirstParty(ev.e, p)
  } catch {
    /* analytics never blocks a trade */
  }
}

/** Like track(), but at most once per browser tab session per key. */
export function trackOnce(key: string, ev: TerminalEvent): void {
  try {
    const k = `suwappu_t1_${key}`
    if (sessionStorage.getItem(k)) return
    sessionStorage.setItem(k, '1')
  } catch { /* storage blocked: fall through and send */ }
  track(ev)
}
