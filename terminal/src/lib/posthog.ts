/**
 * PostHog acquisition + product-arrival instrumentation.
 *
 * The project token is intentionally public in a browser SDK. PostHog's
 * cross-subdomain cookie keeps www.suwappu.bot -> terminal.suwappu.bot as one
 * anonymous journey; explicit content/creative IDs ride along as super props.
 */
import { getFirstTouch } from './attribution'

const PROJECT_TOKEN = import.meta.env.VITE_POSTHOG_KEY || "phc_mG2CgVbedj3MpkchVPdmWWPEdReKwcPDTmwXE6efXGYU"

const POSTHOG_LOADER = "!function(t,e){var o,n,p,r;e.__SV||(window.posthog&&window.posthog.__loaded)||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(\".\");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement(\"script\")).type=\"text/javascript\",p.crossOrigin=\"anonymous\",p.async=!0,p.src=s.api_host.replace(\".i.posthog.com\",\"-assets.i.posthog.com\")+\"/static/array.js\",(r=t.getElementsByTagName(\"script\")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a=\"posthog\",u.people=u.people||[],u.toString=function(t){var e=\"posthog\";return\"posthog\"!==a&&(e+=\".\"+a),t||(e+=\" (stub)\"),e},u.people.toString=function(){return u.toString(1)+\".people (stub)\"},o=\"init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagResult isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug\".split(\" \"),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);";

/** Segments under /bank that are static routes; anything else after /bank/ is treated as an id. */
const BANK_SECTIONS = new Set(['accounts', 'more', 'activity', 'needs-you', 'receive', 'send', 'claim', 'convert', 'earn', 'credit', 'add', 'cashout', 'cards', 'payments', 'payroll', 'business', 'agents', 'privacy', 'developers', 'settings'])

/** Rewrite a path (no query/hash) so no slug, token or id survives. */
export function sanitizePath(path: string): string {
  const seg = path.split('/')
  // seg[0] is '' for absolute paths
  const out = seg.map((s, i) => {
    const prev = seg[i - 1]
    if (prev === 'pay' && seg[i - 2] === '' && i === 2) return ':slug'
    if (prev === 'claim' && seg[i - 2] === 'bank') return ':token'
    if (prev === 'accounts' && seg[i - 2] === 'bank') return ':id'
    if (seg[1] === 'bank' && i >= 2 && s && !BANK_SECTIONS.has(s) && !s.startsWith(':')) return ':id'
    return s
  })
  return out.join('/')
}

/** Central URL sanitiser: drops ALL query strings and hashes (Telegram puts signed tgWebAppData in the hash). */
export function sanitizeUrl(value: string): string {
  if (typeof value !== 'string' || !value || value === '$direct') return value
  let origin = ''
  let rest = value
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/i.exec(value)
  if (m) { origin = m[1]; rest = m[2] }
  const cut = rest.search(/[?#]/)
  const path = cut === -1 ? rest : rest.slice(0, cut)
  return origin + sanitizePath(path)
}

const URL_KEY = /url|path|referrer|href|origin/i
const DROP_KEYS = new Set(['$el_text', '$elements', '$elements_chain', '$elements_chain_texts', '$elements_chain_href', '$elements_chain_elements', '$elements_chain_ids', '$selected_content', '$session_recording_start_reason'])

function scrub(v: unknown, key = '', depth = 0): unknown {
  if (depth > 8) return undefined
  if (typeof v === 'string') {
    if (URL_KEY.test(key)) return sanitizeUrl(v)
    // Defence in depth for any other string that happens to embed a URL/hash.
    return v
      .replace(/(\/pay\/)[^/?#"'\s]+/g, '$1:slug')
      .replace(/(\/bank\/claim\/)[^/?#"'\s]+/g, '$1:token')
      .replace(/(\/bank\/accounts\/)[^/?#"'\s]+/g, '$1:id')
      .replace(/tgWebApp[A-Za-z]*=[^&\s"']*/g, 'tgWebApp=redacted')
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, key, depth + 1))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (DROP_KEYS.has(k)) continue
      out[k] = scrub(x, k, depth + 1)
    }
    return out
  }
  return v
}

/** posthog-js before_send hook (exists in the CDN build: config.before_send). Runs on every event incl. $set/$set_once. */
export function sanitizeEvent<T>(event: T): T {
  try { return scrub(event) as T } catch { return null as unknown as T }
}

type PostHogInit = { init: (token: string, config: Record<string, unknown>) => void; capture: (e: string, p?: Record<string, unknown>) => void; register: (p: Record<string, unknown>) => void }

function capturePageview() {
  const ph = (window as Window & { posthog?: Partial<PostHogInit> }).posthog
  try { ph?.capture?.('$pageview', { $current_url: sanitizeUrl(window.location.href), $pathname: sanitizePath(window.location.pathname) }) } catch { /* analytics never blocks */ }
}

export function initPostHog() {
  if (typeof document === 'undefined') return
  if (document.querySelector('script[data-suwappu-posthog]')) return

  const script = document.createElement('script')
  script.dataset.suwappuPosthog = 'true'
  script.textContent = POSTHOG_LOADER
  document.head.appendChild(script)

  const ph = (window as Window & { posthog?: PostHogInit }).posthog
  if (!ph) return
  // PRIVACY: bank/pay screens show balances, names, handles, invoice slugs. Nothing implicit may leave:
  // no autocapture/heatmaps/dead clicks/exceptions/replay, no automatic pageview/pageleave, and every event is URL-sanitised.
  ph.init(PROJECT_TOKEN, {
    // Production goes through the same-origin /ingest proxy in nginx.conf so
    // tracker blockers don't drop events; the loader derives the assets URL
    // (/ingest/static/array.js) from this. Dev has no proxy, so hit PostHog direct.
    api_host: import.meta.env.VITE_POSTHOG_HOST || (import.meta.env.PROD ? '/ingest' : 'https://us.i.posthog.com'),
    ui_host: 'https://us.posthog.com',
    defaults: '2026-05-30',
    cross_subdomain_cookie: true,
    cookie_persisted_properties: ['content_id', 'creative_variant_id'],
    autocapture: false,
    capture_pageview: false,
    capture_pageleave: false,
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    rageclick: false,
    disable_session_recording: true,
    session_recording: { maskAllInputs: true, maskTextSelector: '*' },
    mask_all_text: true,
    mask_all_element_attributes: true,
    advanced_disable_flags: true, // the /flags request carries unsanitised person_properties ($initial_current_url) and bypasses before_send; app uses no flags
    advanced_disable_feature_flags: true,
    disable_surveys: true,
    disable_web_experiments: true,
    disable_capture_url_hashes: true,
    before_send: sanitizeEvent,
  })
  const q = new URLSearchParams(window.location.search)
  const reg: Record<string, string> = {}
  for (const k of ['content_id', 'creative_variant_id']) { const v = q.get(k); if (v) reg[k] = v }
  const ft = getFirstTouch() // campaign tags only, no PII
  if (ft) for (const k of ['utm_source', 'utm_medium', 'utm_campaign'] as const) { if (ft[k]) reg[`ft_${k}`] = ft[k] as string }
  if (ft?.referrer) reg.ft_referrer_host = ft.referrer
  if (Object.keys(reg).length) ph.register(reg)
  ph.capture('terminal_arrived', { surface: 'terminal' })
  capturePageview()
  // Manual SPA pageviews with sanitised path only.
  for (const m of ['pushState', 'replaceState'] as const) {
    const orig = history[m]
    history[m] = function (this: History, ...args: Parameters<typeof orig>) {
      const before = location.pathname
      const r = orig.apply(this, args)
      if (location.pathname !== before) capturePageview()
      return r
    } as typeof orig
  }
  window.addEventListener('popstate', capturePageview)
}

type PostHogClient = {
  capture?: (event: string, properties?: Record<string, unknown>) => void
  identify?: (distinctId: string, properties?: Record<string, unknown>) => void
  reset?: (resetDeviceId?: boolean) => void
}

/** Low-volume product funnel events. Never pass wallet addresses or secrets. */
export function captureTerminalEvent(event: string, properties?: Record<string, unknown>) {
  if (typeof window === 'undefined') return
  const posthog = (window as Window & { posthog?: PostHogClient }).posthog
  try {
    posthog?.capture?.(event, properties)
  } catch {
    // Analytics should never block a Terminal action.
  }
}

/** Link this browser's PostHog journey to an opaque account id (never a username, email, address or telegram id). */
export function identifyTerminalUser(distinctId: string) {
  if (typeof window === 'undefined') return
  const posthog = (window as Window & { posthog?: PostHogClient }).posthog
  try { posthog?.identify?.(distinctId) } catch { /* analytics never blocks */ }
}

/** Forget the identified user on logout so the next sign-in on a shared browser is not merged. */
export function resetTerminalIdentity() {
  if (typeof window === 'undefined') return
  const posthog = (window as Window & { posthog?: PostHogClient }).posthog
  try { posthog?.reset?.() } catch { /* analytics never blocks */ }
}
