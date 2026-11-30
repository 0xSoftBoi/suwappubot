import { a11yToast } from '@/lib/a11yToast'

export async function copyText(text: string, done = 'Copied') {
  try { await navigator.clipboard.writeText(text); a11yToast.success(done) } catch { a11yToast.error("Couldn't copy. Select the text and copy it by hand.") }
}

/** Opens Telegram's share picker inside Telegram, the system share sheet elsewhere, else copies the link. Presentation only. */
export function shareLink(url: string, text: string) {
  const w = (typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined) as unknown as { openTelegramLink?: (u: string) => void } | undefined
  if (w?.openTelegramLink) { w.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`); return }
  if (typeof navigator !== 'undefined' && navigator.share) { navigator.share({ url, text }).catch(() => undefined); return }
  void copyText(url)
}

/** Telegram share picker (web share URL outside Telegram). Use when the text is the message and the link is optional. */
export function shareToTelegram(text: string, url?: string) {
  const link = `https://t.me/share/url?url=${encodeURIComponent(url ?? ' ')}&text=${encodeURIComponent(text)}`
  const w = window.Telegram?.WebApp as unknown as { openTelegramLink?: (u: string) => void } | undefined
  try {
    if (w?.openTelegramLink) w.openTelegramLink(link)
    else window.open(link, '_blank', 'noopener')
  } catch { a11yToast.error('Could not open sharing. Copy it instead.') }
}
