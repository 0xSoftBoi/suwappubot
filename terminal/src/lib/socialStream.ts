import { sessionHeaders } from './api'
import type { SocialEvent } from './socialApi'

const STREAM_PATH = '/webapp/social/events/stream'
/** The server pings every 8 seconds, so three missed pings mean the connection is dead. */
const SILENCE_MS = 25_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const RETRY_AFTER_MAX_MS = 5 * 60_000
/** A connection must last this long before the backoff starts over. */
const STABLE_MS = 10_000
/** Events are handed over in batches so that a long catch-up is not one render each. */
const BATCH_MS = 150

export type StreamStatus =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'offline'
  | 'paused'
  | 'signed-out'
  | 'unavailable'
  /** An operator turned the feed off for now. Whoever opened the stream decides when to ask again. */
  | 'off'

export interface StreamHandlers {
  getCursor: () => string | null
  onEvents: (events: SocialEvent[]) => void
  /** The server's position, which can be ahead of the last event this viewer may see. */
  onCursor: (cursor: string) => void
  /** The gap is too big to stream. Reload, and resolve once the cursor is current. */
  onResync: () => Promise<void>
  onStatus: (status: StreamStatus) => void
}

export interface SocialStream {
  close: () => void
  retry: () => void
}

export interface SseFrame {
  event: string
  data: string
}

/** Incremental server-sent events parser. Comments, which the pings are, yield no frame. */
export function createSseParser(onFrame: (frame: SseFrame) => void) {
  let buffer = ''
  let event = ''
  let data: string[] = []

  const line = (text: string) => {
    if (text === '') {
      if (data.length) onFrame({ event: event || 'message', data: data.join('\n') })
      event = ''
      data = []
      return
    }
    if (text.startsWith(':')) return
    const colon = text.indexOf(':')
    const field = colon === -1 ? text : text.slice(0, colon)
    const value = colon === -1 ? '' : text.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }

  return (chunk: string) => {
    buffer += chunk
    for (;;) {
      const at = buffer.search(/[\r\n]/)
      if (at === -1) return
      // A trailing \r may be the first half of \r\n, so wait for the next chunk.
      if (buffer[at] === '\r' && at === buffer.length - 1) return
      const text = buffer.slice(0, at)
      buffer = buffer.slice(at + (buffer[at] === '\r' && buffer[at + 1] === '\n' ? 2 : 1))
      line(text)
    }
  }
}

export function retryAfterMs(header: string | null, now = Date.now()): number {
  if (!header) return 0
  const seconds = Number(header)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS) : 0
}

export function backoffMs(attempt: number, random = Math.random()): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt)
  return ceiling / 2 + (ceiling / 2) * random
}

/**
 * One live connection that looks after itself: it catches up from the cursor,
 * backs off, pauses with the page and gives up only when the session or the
 * feature is gone. Uses fetch because EventSource cannot send a bearer header.
 */
export function openSocialStream(handlers: StreamHandlers): SocialStream {
  let closed = false
  let stopped = false
  let attempt = 0
  let notBefore = 0
  let controller: AbortController | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let silenceTimer: ReturnType<typeof setTimeout> | undefined
  let batchTimer: ReturnType<typeof setTimeout> | undefined
  let batch: SocialEvent[] = []
  let status: StreamStatus | null = null

  const report = (value: StreamStatus) => {
    if (value === status) return
    status = value
    handlers.onStatus(value)
  }

  const flush = () => {
    clearTimeout(batchTimer)
    batchTimer = undefined
    if (!batch.length || closed) return
    const events = batch
    batch = []
    handlers.onEvents(events)
  }

  const drop = () => {
    clearTimeout(retryTimer)
    clearTimeout(silenceTimer)
    flush()
    controller?.abort()
    controller = null
  }

  const stop = (reason: StreamStatus) => {
    stopped = true
    drop()
    report(reason)
  }

  const schedule = (delay: number) => {
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => void connect(), delay)
  }

  const retryLater = () => {
    report(navigator.onLine === false ? 'offline' : 'reconnecting')
    schedule(Math.max(backoffMs(attempt++), notBefore - Date.now()))
  }

  async function connect() {
    if (closed || stopped) return
    drop()
    if (document.hidden) {
      report('paused')
      return
    }
    if (notBefore > Date.now()) {
      report('reconnecting')
      schedule(notBefore - Date.now())
      return
    }

    const own = new AbortController()
    controller = own
    const isCurrent = () => controller === own && !closed
    const heard = () => {
      clearTimeout(silenceTimer)
      silenceTimer = setTimeout(() => own.abort(), SILENCE_MS)
    }

    let readyAt = 0
    let next = 'retry' as 'retry' | 'resync' | 'reconnect' | 'off'
    // The server ends every connection after a few minutes. That is not news.
    if (attempt === 0 && status !== 'live') report('connecting')
    try {
      heard()
      const cursor = handlers.getCursor()
      const res = await fetch(cursor ? `${STREAM_PATH}?cursor=${cursor}` : STREAM_PATH, {
        headers: { Accept: 'text/event-stream', ...sessionHeaders() },
        credentials: 'include',
        cache: 'no-store',
        signal: own.signal,
      })
      if (!isCurrent()) return
      if (res.status === 401) return stop('signed-out')
      if (res.status === 404) return stop('unavailable')
      if (res.status === 503 && res.headers.has('Retry-After')) return stop('off')
      const isStream = res.headers.get('Content-Type')?.includes('text/event-stream')
      if (!res.ok || !res.body || !isStream) {
        notBefore = Date.now() + retryAfterMs(res.headers.get('Retry-After'))
        throw new Error(`stream answered ${res.status}`)
      }

      let ended = false
      const parse = createSseParser(({ event, data }) => {
        if (ended) return
        const body = JSON.parse(data)
        if (event === 'event') {
          batch.push(body as SocialEvent)
          batchTimer ??= setTimeout(flush, BATCH_MS)
        } else if (event === 'ready') {
          readyAt = Date.now()
          handlers.onCursor(body.cursor)
          report('live')
        } else if (event === 'reconnect') {
          flush()
          handlers.onCursor(body.cursor)
          next = 'reconnect'
          ended = true
        } else if (event === 'resync') {
          // "busy" is about room on the server. Nothing was missed, so the
          // cursor still works and the reader keeps their place.
          if (body.reason === 'off') next = 'off'
          else if (body.reason !== 'busy') next = 'resync'
          ended = true
        }
      })
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      while (!ended) {
        const { done, value } = await reader.read()
        if (done || !isCurrent()) break
        heard()
        parse(decoder.decode(value, { stream: true }))
      }
    } catch {
      // Dropped, silent for too long, or refused. All of them retry below.
    }
    if (!isCurrent()) return

    if (next === 'off') return stop('off')
    drop()
    const wasStable = readyAt > 0 && Date.now() - readyAt >= STABLE_MS
    if (wasStable) attempt = 0
    if (next === 'reconnect' && wasStable) {
      schedule(Math.random() * 500)
      return
    }
    if (next === 'resync') {
      try {
        await handlers.onResync()
        if (closed || controller) return
        schedule(wasStable ? 0 : backoffMs(attempt++))
        return
      } catch {
        if (closed || controller) return
      }
    }
    retryLater()
  }

  const reconnectNow = () => {
    if (closed || stopped) return
    attempt = 0
    void connect()
  }
  const onVisibility = () => {
    if (closed || stopped) return
    if (document.hidden) {
      drop()
      report('paused')
    } else {
      reconnectNow()
    }
  }
  const onOffline = () => {
    if (closed || stopped || document.hidden) return
    drop()
    retryLater()
  }

  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('online', reconnectNow)
  window.addEventListener('offline', onOffline)
  void connect()

  return {
    close() {
      drop()
      closed = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', reconnectNow)
      window.removeEventListener('offline', onOffline)
    },
    retry() {
      stopped = false
      reconnectNow()
    },
  }
}
