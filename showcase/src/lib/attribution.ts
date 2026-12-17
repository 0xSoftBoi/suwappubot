/**
 * First-touch marketing attribution capture.
 *
 * On first page load, snapshots UTM params, a `ref` param, and
 * document.referrer into localStorage. First-touch wins: once a value is
 * stored we never overwrite it, so the attribution reflects how the visitor
 * originally found Suwappu even if they browse around with different UTMs
 * later. Forms (waitlist, enterprise contact) read this back and include it
 * in their POST payload; harmless if the backend ignores it.
 */
const STORAGE_KEY = 'suwappu_attribution';

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

export interface Attribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  ref?: string;
  referrer?: string;
  landing_page?: string;
  captured_at?: string;
  content_id?: string;
  creative_variant_id?: string;
}

/**
 * Reads the current URL + referrer and stores them as first-touch
 * attribution if nothing is stored yet. Safe to call on every page load -
 * it no-ops once attribution has already been captured.
 */
export function captureAttribution(): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.localStorage.getItem(STORAGE_KEY)) return; // first-touch already captured

    const params = new URLSearchParams(window.location.search);
    const attribution: Attribution = {};

    for (const key of UTM_KEYS) {
      const value = params.get(key);
      if (value) attribution[key] = value;
    }
    for (const key of ['content_id', 'creative_variant_id'] as const) {
      const value = params.get(key);
      if (value) attribution[key] = value;
    }
    const ref = params.get('ref');
    if (ref) attribution.ref = ref;
    if (document.referrer) attribution.referrer = document.referrer;

    // Only bother storing if we actually captured something worth keeping.
    if (Object.keys(attribution).length === 0) return;

    attribution.landing_page = window.location.pathname;
    attribution.captured_at = new Date().toISOString();

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(attribution));
  } catch {
    // localStorage can throw in private-browsing / disabled-storage contexts.
  }
}

/** Reads the stored first-touch attribution object, if any. */
export function getAttribution(): Attribution | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as Attribution;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Compact first-touch record (`suwappu_ft`), sent with agent registration
 * and carried to the Terminal / Telegram bot so signups can be attributed.
 * Write-once, 90-day expiry, localStorage only (no cookies). Holds UTM tags,
 * the external referrer HOST (never a full URL), the landing path and a
 * timestamp: nothing that identifies a person. Skipped under Do Not Track /
 * Global Privacy Control, same as the first-party analytics in analytics.ts.
 * ------------------------------------------------------------------ */
const FT_KEY = 'suwappu_ft';
const FT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface FirstTouch {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  referrer?: string;
  landing: string;
  ts: number;
}

/** Body fields sent to the backend (all optional). */
export type FirstTouchFields = Partial<Pick<FirstTouch, 'utm_source' | 'utm_medium' | 'utm_campaign' | 'referrer' | 'landing'>>;

function privacyOptOut(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.doNotTrack === '1' || Boolean(nav.globalPrivacyControl);
}

const clip = (v: string | null, n = 64): string | undefined => {
  const s = (v ?? '').trim().slice(0, n);
  return s || undefined;
};

export function captureFirstTouch(): void {
  if (typeof window === 'undefined') return;
  try {
    if (privacyOptOut()) return;
    if (getFirstTouch()) return; // write-once (expired records read as null and get replaced)
    const q = new URLSearchParams(window.location.search);
    let referrer: string | undefined;
    try {
      if (document.referrer) {
        const host = new URL(document.referrer).hostname;
        if (host && host !== window.location.hostname) referrer = host;
      }
    } catch { /* malformed referrer */ }
    const ft: FirstTouch = {
      utm_source: clip(q.get('utm_source')),
      utm_medium: clip(q.get('utm_medium')),
      utm_campaign: clip(q.get('utm_campaign')),
      referrer,
      landing: window.location.pathname.slice(0, 128),
      ts: Date.now(),
    };
    window.localStorage.setItem(FT_KEY, JSON.stringify(ft));
  } catch {
    // storage blocked: attribution is best-effort
  }
}

export function getFirstTouch(): FirstTouch | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FT_KEY);
    if (!raw) return null;
    const ft = JSON.parse(raw) as FirstTouch;
    if (!ft || typeof ft.ts !== 'number' || Date.now() - ft.ts > FT_TTL_MS) {
      window.localStorage.removeItem(FT_KEY);
      return null;
    }
    return ft;
  } catch {
    return null;
  }
}

/** First-touch as optional request-body fields; empty object when none. */
export function firstTouchFields(): FirstTouchFields {
  const ft = getFirstTouch();
  if (!ft) return {};
  const out: FirstTouchFields = { landing: ft.landing };
  if (ft.utm_source) out.utm_source = ft.utm_source;
  if (ft.utm_medium) out.utm_medium = ft.utm_medium;
  if (ft.utm_campaign) out.utm_campaign = ft.utm_campaign;
  if (ft.referrer) out.referrer = ft.referrer;
  return out;
}

/** Telegram start payload charset: A-Z a-z 0-9 _ - ; max 64 chars. */
export function sanitizeStartSlug(raw: string, max = 40): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max);
}

/**
 * Rewrite outbound product links in place: t.me/suwappu_bot gets
 * ?start=src_web_<campaign-or-page>, terminal.suwappu.bot gets UTMs when it
 * has none. Links already carrying a `start` payload (e.g. a referral code)
 * or utm_source are left alone. Idempotent.
 */
export function tagOutboundLink(a: HTMLAnchorElement): void {
  let url: URL;
  try { url = new URL(a.href); } catch { return; }
  const here = window.location.pathname;
  const page = sanitizeStartSlug(here === '/' ? 'home' : here.replace(/^\/+/, '').replace(/\//g, '_'), 30) || 'home';
  let changed = false;
  if (url.hostname === 't.me' && url.pathname.toLowerCase() === '/suwappu_bot') {
    if (url.searchParams.has('start')) return;
    const campaign = url.searchParams.get('utm_campaign') || getFirstTouch()?.utm_campaign;
    const slug = sanitizeStartSlug(campaign ? `${page}_${campaign}` : page, 56) || 'home';
    url.searchParams.set('start', `src_web_${slug}`.slice(0, 64));
    changed = true;
  } else if (url.hostname === 'terminal.suwappu.bot') {
    if (!url.searchParams.has('utm_source')) { url.searchParams.set('utm_source', 'suwappu.bot'); changed = true; }
    if (!url.searchParams.has('utm_medium')) { url.searchParams.set('utm_medium', 'site'); changed = true; }
    if (!url.searchParams.has('utm_campaign')) { url.searchParams.set('utm_campaign', page); changed = true; }
  }
  if (changed) a.href = url.toString();
}
