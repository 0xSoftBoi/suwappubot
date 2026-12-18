'use client';

import { useEffect } from 'react';
import { captureAttribution, captureFirstTouch, tagOutboundLink } from '@/lib/attribution';

/**
 * Fires first-touch UTM/referrer capture once on mount. Rendered from the
 * root layout: no visual output, just the side effect. Kept as its own
 * tiny client component so the root layout can stay a server component
 * (App Router: useSearchParams/window access needs a client boundary).
 *
 * Also tags outbound bot / Terminal links at interaction time (delegated, so
 * links from static data files and server components are all covered without
 * touching each one): Telegram gets ?start=src_web_<page>, the Terminal gets
 * UTMs. Rewriting on interaction keeps server HTML and crawler-visible hrefs clean.
 */
export default function AttributionCapture() {
  useEffect(() => {
    captureAttribution();
    captureFirstTouch();

    const onTouch = (e: Event) => {
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (a && (a.hostname === 't.me' || a.hostname === 'terminal.suwappu.bot')) tagOutboundLink(a);
    };
    const events = ['pointerdown', 'click', 'contextmenu', 'focusin'] as const;
    events.forEach((ev) => document.addEventListener(ev, onTouch, true));
    return () => events.forEach((ev) => document.removeEventListener(ev, onTouch, true));
  }, []);

  return null;
}
