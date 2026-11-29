import { a11yToast } from '@/lib/a11yToast'

/** Opens Telegram's share picker (inside Telegram) or its web share URL. Presentation only; no API call. */
export function shareToTelegram(text: string, url?: string) {
  const link = `https://t.me/share/url?url=${encodeURIComponent(url ?? ' ')}&text=${encodeURIComponent(text)}`
  const w = window.Telegram?.WebApp as unknown as { openTelegramLink?: (u: string) => void } | undefined
  try {
    if (w?.openTelegramLink) w.openTelegramLink(link)
    else window.open(link, '_blank', 'noopener')
  } catch { a11yToast.error('Could not open sharing. Copy it instead.') }
}

export async function copyText(text: string, done = 'Copied') {
  try { await navigator.clipboard.writeText(text); a11yToast.success(done) } catch { a11yToast.error('Could not copy. Select the text and copy it manually.') }
}
