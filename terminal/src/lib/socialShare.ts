import { loadPersisted, savePersisted } from './persist'

const PARAM = 'social'
const KEY = 'socialLink'
const EVENT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/** Long enough to come back from signing in, short enough not to surprise anyone. */
const KEEP_MS = 15 * 60_000

/** The address that opens one card. Built from scratch so nothing else in the URL is shared. */
export function socialLink(eventId: string, location: Pick<Location, 'origin' | 'pathname'> = window.location) {
  const path = location.pathname.startsWith('/terminal') ? '/terminal/' : '/'
  return `${location.origin}${path}?${PARAM}=${eventId}`
}

/** Move a shared card id out of the address, keeping it across a sign-in redirect. */
export function captureSocialLink(): boolean {
  const url = new URL(window.location.href)
  const id = url.searchParams.get(PARAM)
  if (id === null) return false
  url.searchParams.delete(PARAM)
  window.history.replaceState(window.history.state, '', url.toString())
  if (!EVENT_ID.test(id)) return false
  savePersisted(KEY, { id: id.toLowerCase(), at: Date.now() })
  return true
}

function savedLink(): string | null {
  const saved = loadPersisted<{ id: string; at: number } | null>(KEY, null)
  return saved && Date.now() - saved.at < KEEP_MS ? saved.id : null
}

export function hasSocialLink(): boolean {
  return savedLink() !== null
}

export function takeSocialLink(): string | null {
  const id = savedLink()
  if (id) savePersisted(KEY, null)
  return id
}

/** `shared`, `copied`, or null when the person closed the share sheet. */
export async function shareSocialLink(title: string, eventId: string): Promise<'shared' | 'copied' | null> {
  const url = socialLink(eventId)
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, url })
      return 'shared'
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return null
      // Some webviews expose the function and refuse every call.
    }
  }
  await navigator.clipboard.writeText(url)
  return 'copied'
}
