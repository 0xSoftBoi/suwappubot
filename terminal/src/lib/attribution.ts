// Launch attribution. A landing URL can carry ?ref=<source> (sign_url sets
// ref=mcp, launches use ref=producthunt, swap links use ref=<product>). We keep
// the first ref seen in this tab and send it with the swap record, so every
// micro product and launch can be measured by the swaps it actually drove.
//
// Privacy: the value is a short campaign label, never a user identifier.
// Storage can throw (private mode, blocked site data), so every access is
// guarded and attribution silently degrades to "none".

const KEY = 'suwappu_ref'
const VALID = /^[a-z0-9_-]{1,32}$/

export function normalizeRef(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const ref = raw.trim().toLowerCase()
  return VALID.test(ref) ? ref : undefined
}

/** Remember the ref from a query string. First touch wins within a tab session. */
export function captureRef(search: string): void {
  const ref = normalizeRef(new URLSearchParams(search).get('ref'))
  if (!ref) return
  try {
    if (!window.sessionStorage.getItem(KEY)) window.sessionStorage.setItem(KEY, ref)
  } catch {
    // storage unavailable: attribution is best-effort
  }
}

export function getRef(): string | undefined {
  try {
    return normalizeRef(window.sessionStorage.getItem(KEY))
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// First-touch record (`suwappu_ft`), same shape as the showcase's. Write-once,
// 90-day expiry, localStorage (no cookies). UTM tags, the external referrer
// HOST (never a URL), landing path and a timestamp: no personal data. Skipped
// under Do Not Track / Global Privacy Control. Sent as OPTIONAL fields on
// account-creation / login requests so signups can be tied to a channel.

const FT_KEY = 'suwappu_ft'
const FT_TTL_MS = 90 * 24 * 60 * 60 * 1000

export interface FirstTouch {
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  referrer?: string
  landing: string
  ts: number
}

export type FirstTouchFields = Partial<Omit<FirstTouch, 'ts'>>

const clip = (v: string | null, n = 64): string | undefined => {
  const s = (v ?? '').trim().slice(0, n)
  return s || undefined
}

export function getFirstTouch(): FirstTouch | null {
  try {
    const raw = window.localStorage.getItem(FT_KEY)
    if (!raw) return null
    const ft = JSON.parse(raw) as FirstTouch
    if (!ft || typeof ft.ts !== 'number' || Date.now() - ft.ts > FT_TTL_MS) {
      window.localStorage.removeItem(FT_KEY)
      return null
    }
    return ft
  } catch {
    return null
  }
}

export function captureFirstTouch(): void {
  try {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
    if (nav.doNotTrack === '1' || nav.globalPrivacyControl) return
    if (getFirstTouch()) return // write-once
    const q = new URLSearchParams(window.location.search)
    let referrer: string | undefined
    try {
      if (document.referrer) {
        const host = new URL(document.referrer).hostname
        if (host && host !== window.location.hostname) referrer = host
      }
    } catch { /* malformed referrer */ }
    const ft: FirstTouch = {
      utm_source: clip(q.get('utm_source')),
      utm_medium: clip(q.get('utm_medium')),
      utm_campaign: clip(q.get('utm_campaign')),
      referrer,
      landing: window.location.pathname.slice(0, 128),
      ts: Date.now(),
    }
    window.localStorage.setItem(FT_KEY, JSON.stringify(ft))
  } catch {
    // storage unavailable: attribution is best-effort
  }
}

/** First-touch as optional request fields; {} when none. */
export function firstTouchFields(): FirstTouchFields {
  const ft = getFirstTouch()
  if (!ft) return {}
  const out: FirstTouchFields = { landing: ft.landing }
  if (ft.utm_source) out.utm_source = ft.utm_source
  if (ft.utm_medium) out.utm_medium = ft.utm_medium
  if (ft.utm_campaign) out.utm_campaign = ft.utm_campaign
  if (ft.referrer) out.referrer = ft.referrer
  return out
}
