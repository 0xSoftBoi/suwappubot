import {
  errorMessage,
  errorStatus,
  isSwitchedOff,
  socialApi,
  type FeedKind,
  type FeedPage,
  type SignalRequest,
  type SocialApi,
  type SocialCard,
  type SocialEvent,
} from './socialApi'
import type { StreamStatus } from './socialStream'

/*
 * The feeds are kept here and not in the query cache for two reasons. A live
 * event that lands while the next page is loading would be lost there, because
 * the page is appended to the list as it was when the request started. And the
 * lists have to outlive the panel, so that coming back from a trade ticket lands
 * on the same card.
 */

export interface FeedState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  order: string[]
  nextCursor: string | null
  emptyReason: FeedPage['emptyReason']
  /** Events up to here were already considered when the first page was built. */
  liveCursor: string
  /** New cards waiting behind the "new trades" button, newest first. */
  pending: string[]
  /** Too many new cards to fetch one by one. Showing them reloads the feed. */
  behind: boolean
  loadingMore: boolean
  moreError: string | null
  /** Changes with every fresh first page. */
  loadId: number
}

/** The operator switch. Only an answer from the server moves it. */
export type FeedSwitch = 'on' | 'read_only' | 'off'

export interface SocialState {
  active: FeedKind
  feeds: Record<FeedKind, FeedState>
  cards: Record<string, SocialCard>
  /** New trades as streamed, before the whole card is known. */
  raw: Record<string, SocialEvent>
  /** Muted or dismissed in this session. Applied when reading, so undo is instant. */
  hidden: ReadonlySet<string>
  linked: { id: string; status: 'loading' | 'ready' | 'gone' | 'error' } | null
  connection: StreamStatus
  switch: FeedSwitch
  /** When the feed stopped being live, or null while it is. */
  staleSince: number | null
}

export const FEED_KINDS: FeedKind[] = ['for-you', 'following', 'latest']
const TIMED_KINDS = ['latest', 'following'] as const

const PAGE_SIZE = 20
/** The feed route returns 50 cards at most, so a bigger burst becomes a reload. */
const MAX_INCOMING = 45
const HYDRATE_DELAY_MS = 300
const HYDRATE_INTERVAL_MS = 2_000
const HYDRATE_RETRY_MS = 10_000
const MAX_LOG = 1_000
const MAX_MOMENTUM_CHECKS = 10
/** Past this many cards an insert at the top starts a fresh first page. */
const MAX_LIVE_LENGTH = 400

const EMPTY_FEED: FeedState = {
  status: 'idle',
  error: null,
  order: [],
  nextCursor: null,
  emptyReason: null,
  liveCursor: '0',
  pending: [],
  behind: false,
  loadingMore: false,
  moreError: null,
  loadId: 0,
}

const isAfter = (a: string, b: string) => BigInt(a) > BigInt(b)

export const hiddenTrader = (traderId: string) => `trader:${traderId}`
export const hiddenToken = (chain: string, token: string) => `token:${chain}:${token}`.toLowerCase()
export const hiddenBlock = (traderId: string) => `block:${traderId}`
export const hiddenCard = (rootId: string) => `card:${rootId}`

type Market = { chain: string; token: string }

export function marketOf(event: SocialEvent): Market | null {
  return event.trade ?? event.momentum
}

export function isHidden(event: SocialEvent, hidden: ReadonlySet<string>): boolean {
  if (!hidden.size) return false
  const market = marketOf(event)
  return (
    hidden.has(hiddenCard(event.rootId)) ||
    (!!event.actor &&
      (hidden.has(hiddenTrader(event.actor.traderId)) || hidden.has(hiddenBlock(event.actor.traderId)))) ||
    (!!market && hidden.has(hiddenToken(market.chain, market.token)))
  )
}

function insertByCursor(order: string[], card: SocialCard, cards: Record<string, SocialCard>) {
  const at = order.findIndex((id) => cards[id] && isAfter(card.cursor, cards[id].cursor))
  return at === -1 ? [...order, card.rootId] : [...order.slice(0, at), card.rootId, ...order.slice(at)]
}

export class SocialFeedStore {
  private state: SocialState = {
    active: 'for-you',
    feeds: { 'for-you': EMPTY_FEED, following: EMPTY_FEED, latest: EMPTY_FEED },
    cards: {},
    raw: {},
    hidden: new Set(),
    linked: null,
    connection: 'connecting',
    switch: 'on',
    staleSince: null,
  }
  private listeners = new Set<() => void>()

  /** Position in the event stream. Null until the first page says where to start. */
  cursor: string | null = null
  /** Kept outside the state because scrolling must not render anything. */
  readonly scroll: Record<FeedKind, number> = { 'for-you': 0, following: 0, latest: 0 }
  leftAt: number | null = null

  private onScreen = false
  private atTop = true
  private busy = false
  private selfTraderId: string | null = null

  private loads: Record<FeedKind, number> = { 'for-you': 0, following: 0, latest: 0 }
  private running: Partial<Record<FeedKind, Promise<void>>> = {}
  private log: SocialEvent[] = []
  private incoming: string[] = []
  private hydrateTimer: ReturnType<typeof setTimeout> | undefined
  private hydrating = false
  private nextHydrateAt = 0
  private momentumTimer: ReturnType<typeof setTimeout> | undefined
  private follows = new Map<string, { want: boolean; confirmed: boolean; queue: Promise<unknown> }>()
  private signals = new Map<string, Promise<string>>()

  constructor(private api: SocialApi = socialApi) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState = () => this.state

  private update(change: (draft: SocialState) => void) {
    const { feeds, cards, raw } = this.state
    const draft: SocialState = {
      ...this.state,
      feeds: {
        'for-you': { ...feeds['for-you'] },
        following: { ...feeds.following },
        latest: { ...feeds.latest },
      },
      cards: { ...cards },
      raw: { ...raw },
    }
    change(draft)
    this.state = draft
    this.listeners.forEach((listener) => listener())
  }

  // ── Loading ────────────────────────────────────────────────────────────

  activate(kind: FeedKind) {
    if (this.state.active !== kind) this.update((s) => void (s.active = kind))
    if (this.state.switch === 'off') return
    const { status } = this.state.feeds[kind]
    if (status === 'idle' || status === 'error') void this.reload(kind).catch(() => {})
    else this.scheduleHydrate()
  }

  /** Replace a feed with a fresh first page. Rejects when the page cannot be had. */
  reload(kind: FeedKind): Promise<void> {
    const run = this.loadFirstPage(kind)
    this.running[kind] = run
    return run
  }

  private async loadFirstPage(kind: FeedKind): Promise<void> {
    const load = ++this.loads[kind]
    const since = this.cursor
    this.update((s) => {
      const feed = s.feeds[kind]
      feed.error = null
      feed.loadingMore = false
      if (feed.status !== 'ready') feed.status = 'loading'
    })
    let page: FeedPage
    try {
      page = await this.api.feed(kind, null, PAGE_SIZE)
    } catch (error) {
      if (load === this.loads[kind]) {
        this.update((s) => {
          const feed = s.feeds[kind]
          feed.error = errorMessage(error, "Couldn't load the feed. Try again.")
          if (feed.status !== 'ready') feed.status = 'error'
          if (errorStatus(error) === 401) s.connection = 'signed-out'
        })
        if (isSwitchedOff(error)) this.setSwitch('off')
      }
      throw error
    }
    // A newer request took over. Settle with it, since callers rely on the result.
    if (load !== this.loads[kind]) return this.running[kind]

    const liveCursor = page.liveCursor ?? this.cursor ?? '0'
    this.cursor ??= liveCursor
    this.scroll[kind] = 0
    this.update((s) => {
      s.feeds[kind] = {
        ...EMPTY_FEED,
        status: 'ready',
        order: this.keep(s, page.items),
        nextCursor: page.nextCursor,
        emptyReason: page.emptyReason,
        liveCursor,
        loadId: load,
      }
      this.replay(s, since)
      this.prune(s)
    })
    this.scheduleHydrate()
  }

  async loadMore(kind: FeedKind): Promise<void> {
    const { nextCursor, loadingMore, status } = this.state.feeds[kind]
    if (!nextCursor || loadingMore || status !== 'ready') return
    const load = this.loads[kind]
    const since = this.cursor
    this.update((s) => {
      s.feeds[kind].loadingMore = true
      s.feeds[kind].moreError = null
    })
    try {
      const page = await this.api.feed(kind, nextCursor, PAGE_SIZE)
      if (load !== this.loads[kind]) return
      this.update((s) => {
        const feed = s.feeds[kind]
        const known = new Set([...feed.order, ...feed.pending])
        const added = this.keep(s, page.items).filter((id) => !known.has(id))
        feed.order = [...feed.order, ...added]
        feed.nextCursor = page.nextCursor
        feed.loadingMore = false
        if (feed.order.length) feed.emptyReason = null
        this.replay(s, since)
      })
    } catch (error) {
      if (load !== this.loads[kind]) return
      if (isSwitchedOff(error)) return this.setSwitch('off')
      if (errorStatus(error) === 422) return this.reload(kind).catch(() => {})
      this.update((s) => {
        s.feeds[kind].loadingMore = false
        s.feeds[kind].moreError = errorMessage(error, "Couldn't load more trades.")
      })
    }
  }

  /** The stream could not bridge the gap, so nothing on screen can be trusted. */
  resync = async (): Promise<void> => {
    const before = this.cursor
    this.cursor = null
    this.log = []
    this.incoming = []
    const { active } = this.state
    for (const kind of FEED_KINDS) if (kind !== active) this.expire(kind)
    try {
      await this.reload(active)
    } catch (error) {
      if (this.state.switch !== 'off') this.cursor = before
      throw error
    }
  }

  /** Forget a feed that is not on screen, so opening it loads it again. */
  private expire(kind: FeedKind) {
    this.loads[kind]++
    delete this.running[kind]
    this.scroll[kind] = 0
    this.update((s) => void (s.feeds[kind] = EMPTY_FEED))
  }

  private keep(s: SocialState, items: SocialCard[]): string[] {
    const ids: string[] = []
    for (const item of items) {
      const want = item.actor ? this.follows.get(item.actor.traderId)?.want : undefined
      s.cards[item.rootId] =
        item.actor && want !== undefined ? { ...item, actor: { ...item.actor, isFollowed: want } } : item
      delete s.raw[item.rootId]
      if (item.actor?.isYou) this.selfTraderId = item.actor.traderId
      if (!ids.includes(item.rootId)) ids.push(item.rootId)
    }
    return ids
  }

  /** Apply what the stream said while a request was in flight. Safe to repeat. */
  private replay(s: SocialState, since: string | null) {
    for (const event of this.log) if (!since || isAfter(event.cursor, since)) this.apply(s, event)
  }

  private prune(s: SocialState) {
    const used = new Set(this.incoming)
    for (const kind of FEED_KINDS) {
      for (const id of s.feeds[kind].order) used.add(id)
      for (const id of s.feeds[kind].pending) used.add(id)
    }
    if (s.linked) used.add(s.linked.id)
    for (const id of Object.keys(s.cards)) if (!used.has(id)) delete s.cards[id]
    for (const id of Object.keys(s.raw)) if (!used.has(id)) delete s.raw[id]
  }

  // ── Live events ────────────────────────────────────────────────────────

  /**
   * Off empties the lists, because the feed may have been turned off over what is
   * in them. Back on loads them again.
   */
  setSwitch(next: FeedSwitch) {
    const before = this.state.switch
    if (next === before) return
    if (next === 'off') {
      this.cursor = null
      this.log = []
      this.incoming = []
      for (const kind of FEED_KINDS) this.expire(kind)
      this.update((s) => {
        s.cards = {}
        s.raw = {}
        if (s.linked) s.linked = { id: s.linked.id, status: 'loading' }
      })
    }
    this.update((s) => void (s.switch = next))
    if (before !== 'off') return
    this.activate(this.state.active)
    if (this.state.linked) void this.openLinked(this.state.linked.id)
  }

  setConnection = (connection: StreamStatus) => {
    if (connection === 'off') this.setSwitch('off')
    this.update((s) => {
      s.connection = connection
      s.staleSince = connection === 'live' ? null : (s.staleSince ?? Date.now())
    })
  }

  advance = (cursor: string) => {
    if (!this.cursor || isAfter(cursor, this.cursor)) this.cursor = cursor
  }

  ingest = (events: SocialEvent[]) => {
    const fresh: SocialEvent[] = []
    for (const event of events) {
      if (this.cursor && !isAfter(event.cursor, this.cursor)) continue
      this.cursor = event.cursor
      fresh.push(event)
    }
    if (!fresh.length) return
    this.log = [...this.log, ...fresh].slice(-MAX_LOG)
    this.update((s) => fresh.forEach((event) => this.apply(s, event)))
    this.settle()
  }

  private apply(s: SocialState, event: SocialEvent) {
    switch (event.type) {
      case 'swap.corrected': {
        for (const map of [s.cards, s.raw] as Record<string, SocialEvent>[]) {
          const known = map[event.rootId]
          if (!known || event.revision <= known.revision) continue
          map[event.rootId] = {
            ...known,
            actor: event.actor && { ...known.actor, ...event.actor },
            revision: event.revision,
            trade: event.trade,
            copiedFrom: event.copiedFrom,
          }
        }
        return
      }
      case 'swap.retracted':
      case 'card.removed':
        this.remove(s, (known) => known.rootId === event.rootId)
        this.checkMomentum()
        return
      case 'actor.withdrawn': {
        const traderId = event.actor?.traderId
        if (!traderId) return
        this.dropTrader(s, traderId, (known) => isAfter(event.cursor, known.cursor))
        this.checkMomentum()
        return
      }
      case 'swap.completed':
      case 'copy.completed':
      case 'token.momentum':
        this.arrive(s, event)
    }
  }

  private dropTrader(s: SocialState, traderId: string, which: (event: SocialEvent) => boolean) {
    this.remove(s, (known) => known.actor?.traderId === traderId && which(known))
    for (const map of [s.cards, s.raw] as Record<string, SocialEvent>[]) {
      for (const [id, known] of Object.entries(map)) {
        if (known.copiedFrom?.traderId === traderId && which(known)) {
          map[id] = { ...known, copiedFrom: null }
        }
      }
    }
  }

  private remove(s: SocialState, matches: (event: SocialEvent) => boolean) {
    const gone = new Set<string>()
    for (const map of [s.cards, s.raw] as Record<string, SocialEvent>[]) {
      for (const [id, known] of Object.entries(map)) {
        if (!matches(known)) continue
        gone.add(id)
        delete map[id]
      }
    }
    if (!gone.size) return
    this.incoming = this.incoming.filter((id) => !gone.has(id))
    for (const kind of FEED_KINDS) {
      const feed = s.feeds[kind]
      feed.order = feed.order.filter((id) => !gone.has(id))
      feed.pending = feed.pending.filter((id) => !gone.has(id))
      if (feed.status === 'ready' && !feed.order.length) feed.emptyReason ??= 'no_activity'
    }
    if (s.linked && gone.has(s.linked.id)) s.linked = { id: s.linked.id, status: 'gone' }
  }

  private arrive(s: SocialState, event: SocialEvent) {
    const id = event.rootId
    if (isHidden(event, s.hidden)) return
    const isNew = (kind: FeedKind) => {
      const feed = s.feeds[kind]
      return (
        feed.status === 'ready' &&
        feed.emptyReason !== 'not_following_anyone' &&
        isAfter(event.cursor, feed.liveCursor) &&
        !feed.order.includes(id) &&
        !feed.pending.includes(id)
      )
    }

    if (isNew('for-you') && (!event.actor || event.actor.traderId !== this.selfTraderId)) {
      s.raw[id] = event
      s.feeds['for-you'].pending = [id, ...s.feeds['for-you'].pending]
    }

    const waiting = TIMED_KINDS.filter((kind) => isNew(kind) && !s.feeds[kind].behind)
    if (!waiting.length || this.incoming.includes(id)) return
    s.raw[id] = event
    this.incoming.push(id)
    if (this.incoming.length > MAX_INCOMING) {
      this.incoming = []
      for (const kind of waiting) s.feeds[kind].behind = true
    }
  }

  /** After new events: fetch what is missing and show what may be shown. */
  private settle() {
    this.scheduleHydrate()
    this.reveal()
  }

  // Stream events do not say whether a card can be traded or whether the viewer
  // follows the trader. Only the two feeds that show new cards as they come need
  // that, and only one request is spent per round however many arrived.
  private scheduleHydrate(delay = HYDRATE_DELAY_MS) {
    if (this.hydrating || this.hydrateTimer !== undefined) return
    if (!this.onScreen || this.state.active === 'for-you' || !this.incoming.length) return
    this.hydrateTimer = setTimeout(
      () => {
        this.hydrateTimer = undefined
        void this.hydrate()
      },
      Math.max(delay, this.nextHydrateAt - Date.now()),
    )
  }

  private async hydrate() {
    const wanted = [...this.incoming]
    if (!wanted.length || !this.onScreen) return
    const since = this.cursor
    this.hydrating = true
    this.nextHydrateAt = Date.now() + HYDRATE_INTERVAL_MS
    try {
      const page =
        wanted.length === 1
          ? { items: await this.fetchCard(wanted[0]), nextCursor: null }
          : await this.api.feed('latest', null, wanted.length + 5)
      const found = new Map(page.items.map((card) => [card.rootId, card]))
      const oldest = page.nextCursor ? page.items[page.items.length - 1]?.cursor : undefined
      this.update((s) => {
        for (const id of wanted) {
          // Taken back while the request was in flight.
          if (!this.incoming.includes(id)) continue
          const card = found.get(id)
          // Pushed off the page by newer trades. The next round asks again.
          if (!card && oldest && s.raw[id] && isAfter(oldest, s.raw[id].cursor)) continue
          this.incoming = this.incoming.filter((other) => other !== id)
          if (!card) continue
          this.keep(s, [card])
          this.place(s, s.cards[id])
        }
        this.replay(s, since)
      })
      this.reveal()
    } catch (error) {
      this.nextHydrateAt = Date.now() + HYDRATE_RETRY_MS
      // Signed out or switched off. The stream reports it.
      if (errorStatus(error) === 401 || errorStatus(error) === 404) this.incoming = []
      if (isSwitchedOff(error)) this.setSwitch('off')
    } finally {
      this.hydrating = false
      this.scheduleHydrate()
    }
  }

  private async fetchCard(id: string): Promise<SocialCard[]> {
    try {
      return [await this.api.event(id)]
    } catch (error) {
      if (errorStatus(error) === 404) return []
      throw error
    }
  }

  private place(s: SocialState, card: SocialCard) {
    for (const kind of TIMED_KINDS) {
      const feed = s.feeds[kind]
      if (feed.status !== 'ready' || !isAfter(card.cursor, feed.liveCursor)) continue
      if (kind === 'following' && !card.actor?.isFollowed) continue
      if (feed.order.includes(card.rootId) || feed.pending.includes(card.rootId)) continue
      feed.pending = insertByCursor(feed.pending, card, s.cards)
    }
  }

  // ── What the reader is doing ───────────────────────────────────────────

  setOnScreen(onScreen: boolean) {
    this.onScreen = onScreen
    this.leftAt = onScreen ? null : Date.now()
    if (onScreen) return
    this.setConnection('paused')
    clearTimeout(this.hydrateTimer)
    this.hydrateTimer = undefined
  }

  setView(view: { atTop?: boolean; busy?: boolean }) {
    this.atTop = view.atTop ?? this.atTop
    this.busy = view.busy ?? this.busy
    this.reveal()
  }

  /** Insert waiting cards when nothing would move under the reader's hand. */
  private reveal() {
    const { active, feeds } = this.state
    if (active === 'for-you' || !this.onScreen || !this.atTop || this.busy) return
    if (feeds[active].pending.length || feeds[active].behind) this.showNew(active)
  }

  showNew(kind: FeedKind) {
    const feed = this.state.feeds[kind]
    this.scroll[kind] = 0
    if (kind === 'for-you' || feed.behind || feed.order.length > MAX_LIVE_LENGTH) {
      if (feed.behind) this.update((s) => void (s.feeds[kind].behind = false))
      this.reload(kind).catch(() => this.update((s) => void (s.feeds[kind].behind = true)))
      return
    }
    this.update((s) => {
      const target = s.feeds[kind]
      for (const id of target.pending) {
        if (s.cards[id]) target.order = insertByCursor(target.order, s.cards[id], s.cards)
      }
      target.pending = []
      if (target.order.length) target.emptyReason = null
    })
  }

  /** A trade that was dropped leaves "3 traders bought" cards that may no longer hold. */
  private checkMomentum() {
    if (this.momentumTimer !== undefined) return
    this.momentumTimer = setTimeout(async () => {
      this.momentumTimer = undefined
      const ids = Object.values(this.state.cards)
        .filter((card) => card.momentum)
        .map((card) => card.rootId)
      for (const [index, id] of ids.entries()) {
        // The ones past the limit are dropped unchecked rather than left standing.
        const found = index < MAX_MOMENTUM_CHECKS ? await this.fetchCard(id).catch(() => null) : []
        if (found && !found.length) this.update((s) => this.remove(s, (known) => known.rootId === id))
      }
    }, HYDRATE_DELAY_MS)
  }

  // ── Actions ────────────────────────────────────────────────────────────

  setSelf(traderId: string | null) {
    this.selfTraderId = traderId
  }

  /** Shows at once. Quick repeats are sent in order and only the last one counts. */
  async setFollow(traderId: string, want: boolean): Promise<{ following: boolean; copying: boolean }> {
    const running = this.follows.get(traderId)
    const current = Object.values(this.state.cards).find((c) => c.actor?.traderId === traderId)
    const confirmed = running?.confirmed ?? current?.actor?.isFollowed ?? !want
    const queue = (running?.queue ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.api.setFollow(traderId, want))
    const entry = { want, confirmed, queue }
    this.follows.set(traderId, entry)
    this.showFollow(traderId, want)
    try {
      const result = await queue
      const latest = this.follows.get(traderId)
      if (latest) latest.confirmed = result.following
      if (latest === entry) {
        this.follows.delete(traderId)
        this.showFollow(traderId, result.following)
        if (this.state.active !== 'following') this.expire('following')
        else if (result.following) void this.reload('following').catch(() => {})
      }
      return result
    } catch (error) {
      if (this.follows.get(traderId) === entry) {
        this.follows.delete(traderId)
        this.showFollow(traderId, entry.confirmed)
      }
      throw error
    }
  }

  private showFollow(traderId: string, isFollowed: boolean) {
    this.update((s) => {
      for (const [id, card] of Object.entries(s.cards)) {
        if (card.actor?.traderId === traderId) {
          s.cards[id] = { ...card, actor: { ...card.actor, isFollowed } }
        }
      }
    })
  }

  private setHidden(key: string, hide: boolean) {
    this.update((s) => {
      const hidden = new Set(s.hidden)
      if (hide) hidden.add(key)
      else hidden.delete(key)
      s.hidden = hidden
    })
  }

  /** Mute or dismiss. Cards go at once and come back if the server refuses. */
  async hide(key: string, body: SignalRequest): Promise<void> {
    this.setHidden(key, true)
    const saved = this.api.addSignal(body).then((signal) => signal.id)
    this.signals.set(key, saved)
    try {
      await saved
    } catch (error) {
      if (this.signals.get(key) === saved) {
        this.signals.delete(key)
        this.setHidden(key, false)
      }
      throw error
    }
  }

  async undoHide(key: string): Promise<void> {
    const saved = this.signals.get(key)
    this.signals.delete(key)
    this.setHidden(key, false)
    const id = await saved?.catch(() => null)
    if (!saved || !id) return
    try {
      await this.api.removeSignal(id)
    } catch (error) {
      this.signals.set(key, saved)
      this.setHidden(key, true)
      throw error
    }
  }

  /** Undo from the muted list. The cards may never have been loaded, so load again. */
  async unmute(signalId: string): Promise<void> {
    await this.api.removeSignal(signalId)
    for (const [key, saved] of this.signals) {
      if ((await saved.catch(() => null)) !== signalId) continue
      this.signals.delete(key)
      this.setHidden(key, false)
    }
    this.startOver()
  }

  private startOver() {
    const { active } = this.state
    for (const kind of FEED_KINDS) if (kind !== active) this.expire(kind)
    if (this.state.switch !== 'off') void this.reload(active).catch(() => {})
  }

  /** The server stored a block. The stream says the same later, for other screens. */
  blocked(traderId: string) {
    this.setHidden(hiddenBlock(traderId), true)
    this.update((s) => {
      const linked = s.linked && s.cards[s.linked.id]
      if (linked?.actor?.traderId === traderId) s.linked = null
      this.dropTrader(s, traderId, () => true)
    })
  }

  unblocked(traderId: string) {
    this.setHidden(hiddenBlock(traderId), false)
    this.startOver()
  }

  // ── Shared links ───────────────────────────────────────────────────────

  async openLinked(id: string): Promise<void> {
    const set = (status: 'loading' | 'ready' | 'gone' | 'error', card?: SocialCard) =>
      this.update((s) => {
        if (card) this.keep(s, [card])
        s.linked = { id: card?.rootId ?? id, status }
      })
    set('loading')
    const since = this.cursor
    try {
      const [card] = await this.fetchCard(id)
      if (this.state.linked?.id !== id) return
      set(card ? 'ready' : 'gone', card)
      this.update((s) => this.replay(s, since))
    } catch (error) {
      if (this.state.linked?.id !== id) return
      if (isSwitchedOff(error)) this.setSwitch('off')
      else set('error')
    }
  }

  closeLinked() {
    this.update((s) => void (s.linked = null))
  }
}

/** Leave for longer than this and the feed starts over. */
const KEEP_MS = 30 * 60_000

let kept: { userId: number; store: SocialFeedStore } | null = null

/** One store per signed-in person, so nothing carries over to the next account. */
export function socialStoreFor(userId: number): SocialFeedStore {
  const expired = kept?.store.leftAt != null && Date.now() - kept.store.leftAt > KEEP_MS
  if (!kept || kept.userId !== userId || expired) kept = { userId, store: new SocialFeedStore() }
  return kept.store
}
