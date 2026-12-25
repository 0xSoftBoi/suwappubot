import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { flushSync } from 'react-dom'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useIsMobile } from '../../hooks/useIsMobile'
import {
  useOpenMarket,
  useSharing,
  useSocialStore,
  useSocialStream,
} from '../../hooks/useSocialFeed'
import { useSocialConfig } from '../../hooks/useSocialFeedEnabled'
import { useOpenCopyTrading } from '../../hooks/useSocialAlerts'
import { findPlace, useMetricsFor, useSeenCards } from '../../hooks/useSocialMetrics'
import { useNoteTap } from '../../hooks/useSocialPaper'
import { useSocialSwitch } from '../../hooks/useSocialSwitch'
import { trackSocial } from '../../lib/socialAnalytics'
import { errorMessage, type FeedKind, type SignalRequest, type SocialCard } from '../../lib/socialApi'
import {
  hiddenCard,
  hiddenToken,
  hiddenTrader,
  isHidden,
  marketOf,
  socialStoreFor,
  type SocialFeedStore,
  type SocialState,
} from '../../lib/socialFeedStore'
import { watchTicketQuotes } from '../../lib/socialQuotes'
import { shareSocialLink, takeSocialLink } from '../../lib/socialShare'
import { WalletConnect } from '../auth/WalletConnect'
import { CopyTradingDashboard } from '../copy/CopyTradingDashboard'
import { TerminalSkeleton } from '../foundation'
import { AlertsBell } from './AlertsBell'
import { AlertSettings } from './AlertSettings'
import { AlertsInbox } from './AlertsInbox'
import { BlockedList } from './BlockedList'
import { BlockSheet } from './BlockSheet'
import { CardSheet, type CardAction } from './CardSheet'
import { FollowChoice } from './FollowChoice'
import { chainLabel, describeCard, timeAgo } from './format'
import { MutedList } from './MutedList'
import { PaperAccountRow, PaperSheet } from './PaperSheet'
import type { PaperTarget } from './PaperTrade'
import { ReportList } from './ReportList'
import { ReportSheet } from './ReportSheet'
import { SharingSettings } from './SharingSettings'
import { SocialCardRow, type CardHandlers } from './SocialCardRow'
import { SocialSheet } from './SocialSheet'
import { FeedOff, StandingNotice } from './SwitchNotice'
import { TokenAlertSheet } from './TokenAlerts'

const TABS: { id: FeedKind; label: string }[] = [
  { id: 'for-you', label: 'For You' },
  { id: 'following', label: 'Following' },
  { id: 'latest', label: 'Live' },
]
const CLOCK_MS = 30_000
const UNDO_MS = 8_000
/** Short interruptions fix themselves, so they are not worth a banner. */
const STALE_NOTICE_MS = 8_000

export function SocialHome({ onOpenTicket }: { onOpenTicket: () => void }) {
  const { isAuthenticated, isLoading, userId } = useAuth()
  useMetricsFor(isAuthenticated ? userId : null, useSocialConfig()?.metrics === true)
  if (isLoading) return <CardSkeletons />
  if (!isAuthenticated || userId === null) return <SignIn>See what other traders share, live.</SignIn>
  return <Feed key={userId} store={socialStoreFor(userId)} onOpenTicket={onOpenTicket} />
}

function SignIn({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex h-full max-w-sm flex-col justify-center gap-3 px-4 py-6 text-center">
      <div>
        <h2 className="text-sm font-semibold text-terminal-text">Sign in to open the feed</h2>
        <p className="mt-1 text-xs text-terminal-text-secondary">{children}</p>
      </div>
      <WalletConnect showGoogle />
    </div>
  )
}

function Feed({ store, onOpenTicket }: { store: SocialFeedStore; onOpenTicket: () => void }) {
  const compact = useIsMobile()
  const state = useSocialStore(store)
  const { active: kind } = state
  const feed = state.feeds[kind]
  const retry = useSocialStream(store, Object.values(state.feeds).some((f) => f.status === 'ready'))

  const [traderId, setTraderId] = useState<string | null>(null)
  const [sheetCard, setSheetCard] = useState<SocialCard | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [signInOpen, setSignInOpen] = useState(false)
  // Its own copy of the card, because a report has to work after the card is gone.
  const [safety, setSafety] = useState<{ step: 'report' | 'block'; card: SocialCard } | null>(null)
  const [paperView, setPaperView] = useState<PaperTarget | 'account' | null>(null)
  const [undo, setUndo] = useState<{ key: string; text: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const list = useRef<HTMLDivElement>(null)

  const alertFlags = useSocialConfig() ?? {}
  const openCopyTrading = useOpenCopyTrading()
  const [inboxOpen, setInboxOpen] = useState(false)
  const [settingsAtAlerts, setSettingsAtAlerts] = useState(false)
  const [tokenAlert, setTokenAlert] = useState<{ chain: string; token: string } | null>(null)
  const [openedAlert, setOpenedAlert] = useState<{ eventId: string } | null>(null)

  const { data: sharing } = useSharing()
  const client = useQueryClient()
  const openMarket = useOpenMarket((card, market) => {
    const place = findPlace(list.current, card.rootId)
    if (place) watchTicketQuotes(client, place, market)
    onOpenTicket()
  })
  const { check, checking, refused } = useSocialSwitch(store, state.switch)
  const isOff = state.switch === 'off'
  const readOnly = state.switch === 'read_only'
  const paperOn = alertFlags.paper === true
  // Without either part nobody reads these notes, and the feed calls what it always did.
  const noteTap = useNoteTap(paperOn || alertFlags.metrics === true)
  const { isWalletConnecting } = useAuth()

  const signedOut = state.connection === 'signed-out'
  const resume = useCallback(() => {
    setSignInOpen(false)
    retry()
    store.activate(store.getState().active)
  }, [store, retry])
  // A wallet signature finished. Other ways of signing in remount this panel.
  useEffect(() => {
    if (!isWalletConnecting && store.getState().connection === 'signed-out') resume()
  }, [isWalletConnecting, store, resume])

  useEffect(() => {
    store.activate(store.getState().active)
    const linked = takeSocialLink()
    if (linked) void store.openLinked(linked)
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => clearInterval(clock)
  }, [store])

  useEffect(() => {
    if (sharing) store.setSelf(sharing.traderId)
  }, [store, sharing])

  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(null), UNDO_MS)
    return () => clearTimeout(timer)
  }, [undo])

  // Put the reader back where they were, or at the top of a fresh page.
  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    element.scrollTop = store.scroll[kind]
    store.setView({ atTop: element.scrollTop < 8 })
  }, [store, kind, feed.loadId, traderId])

  const sheetOpen =
    !!sheetCard ||
    settingsOpen ||
    signInOpen ||
    !!safety ||
    inboxOpen ||
    !!tokenAlert ||
    !!paperView
  const [pointed, setPointed] = useState(false)
  useEffect(() => store.setView({ busy: sheetOpen || pointed }), [store, sheetOpen, pointed])
  useSeenCards({
    on: useSocialConfig()?.metrics === true,
    kind,
    ready: feed.status === 'ready' && !traderId,
    covered: sheetOpen,
    list,
  })

  const toTop = () => {
    if (list.current) list.current.scrollTop = 0
    store.setView({ atTop: true })
  }

  const openAlert = (eventId: string) => {
    setInboxOpen(false)
    setOpenedAlert({ eventId })
    toTop()
    void store.openLinked(eventId)
  }
  // The trade shows up at the top of the feed, so go on from there and not from the bell.
  useEffect(() => {
    if (openedAlert) list.current?.focus({ preventScroll: true })
  }, [openedAlert])

  const closeSettings = () => {
    setSettingsOpen(false)
    setSettingsAtAlerts(false)
  }

  const selectTab = (next: FeedKind) => {
    if (next === kind) {
      toTop()
      if (feed.pending.length || feed.behind) store.showNew(kind)
      return
    }
    setPointed(false)
    store.activate(next)
  }

  const follow = useCallback(
    async (card: SocialCard) => {
      const { actor } = card
      if (!actor) return
      const want = !actor.isFollowed
      if (want && store.getState().switch === 'read_only') {
        toast('The feed is read-only for now. You can follow again when it is back.')
        return
      }
      try {
        const result = await store.setFollow(actor.traderId, want)
        if (!want && result.copying) {
          toast(`You're still copying ${actor.name}, so their trades stay in Following.`)
        }
      } catch (error) {
        toast.error(errorMessage(error, `Couldn't ${want ? 'follow' : 'unfollow'} ${actor.name}.`))
        refused(error)
      }
    },
    [store, refused],
  )

  const hide = async (key: string, body: SignalRequest, text: string) => {
    setUndo({ key, text })
    // The card that had focus is gone, so keep keyboard users in the feed.
    list.current?.focus({ preventScroll: true })
    try {
      await store.hide(key, body)
    } catch (error) {
      setUndo((current) => (current?.key === key ? null : current))
      toast.error(errorMessage(error, "Couldn't save that. Try again."))
    }
  }

  const undoHide = async (key: string) => {
    setUndo(null)
    try {
      await store.undoHide(key)
    } catch (error) {
      toast.error(errorMessage(error, "Couldn't undo that. Try again."))
    }
  }

  const share = async (card: SocialCard) => {
    try {
      const how = await shareSocialLink(`${describeCard(card)} on Suwappu`, card.rootId)
      if (how === 'copied') toast.success('Link copied')
    } catch {
      toast.error("Couldn't copy the link")
    }
  }

  const actionsFor = (card: SocialCard): CardAction[] => {
    const { actor } = card
    const market = marketOf(card)
    const actions: CardAction[] = [
      { id: 'share', label: 'Share', hint: 'Send a link to this trade', onSelect: () => void share(card) },
    ]
    if (actor && !actor.isYou) {
      actions.push({
        id: 'follow',
        label: `${actor.isFollowed ? 'Unfollow' : 'Follow'} ${actor.name}`,
        hint: actor.isFollowed
          ? undefined
          : alertFlags.notifications
            ? 'Adds their trades to Following and alerts you in the app. It never copies them.'
            : 'Adds their trades to Following. It never copies them.',
        onSelect: () => void follow(card),
      })
    }
    if (market && alertFlags.notifications) {
      actions.push({
        id: 'token-alert',
        label: `Alerts for ${market.token}`,
        hint: 'Tells you when several traders buy it',
        // Once this sheet is gone, so that focus can come back to the card.
        onSelect: () => void setTimeout(() => setTokenAlert(market)),
      })
    }
    if (!actor?.isYou) {
      actions.push({
        id: 'not-interested',
        label: 'Not interested',
        hint: 'Hides this one',
        onSelect: () =>
          void hide(hiddenCard(card.rootId), { kind: 'not_interested', eventId: card.rootId }, 'Hidden'),
      })
    }
    if (market) {
      actions.push({
        id: 'mute-token',
        label: `Mute ${market.token}`,
        hint: `Hides ${market.token} on ${chainLabel(market.chain)}`,
        onSelect: () =>
          void hide(
            hiddenToken(market.chain, market.token),
            { kind: 'mute_token', chain: market.chain, token: market.token },
            `Muted ${market.token}`,
          ),
      })
    }
    if (actor && !actor.isYou) {
      actions.push({
        id: 'mute-trader',
        label: `Mute ${actor.name}`,
        hint: "Hides all their trades. They aren't told.",
        tone: 'danger',
        onSelect: () =>
          void hide(
            hiddenTrader(actor.traderId),
            { kind: 'mute_trader', traderId: actor.traderId },
            `Muted ${actor.name}`,
          ),
      })
      actions.push({
        id: 'block',
        label: `Block ${actor.name}`,
        hint: "You won't see each other on the feed",
        tone: 'danger',
        onSelect: () => setSafety({ step: 'block', card }),
      })
    }
    if (!actor?.isYou) {
      actions.push({
        id: 'report',
        label: 'Report',
        hint: actor ? `Tell us about this trade or ${actor.name}` : 'Tell us what is wrong with this',
        tone: 'danger',
        onSelect: () => setSafety({ step: 'report', card }),
      })
    }
    return actions
  }

  // The rows are memoized, so their handlers must not change with every event.
  const openTicket = useRef(openMarket.open)
  openTicket.current = openMarket.open
  const handlers = useMemo<CardHandlers>(
    () => ({
      onTrade: (card) => {
        noteTap(card, 'live')
        const place = findPlace(list.current, card.rootId)
        if (place) trackSocial({ name: 'action', ...place })
        void openTicket.current(card)
      },
      onPaper: (card) => {
        const market = marketOf(card)
        if (!market) return
        noteTap(card, 'paper')
        setPaperView({
          eventId: card.rootId,
          chain: market.chain,
          token: market.token,
          side: card.trade?.side === 'sell' ? 'sell' : 'buy',
        })
      },
      onTrader: (id) => {
        // The list goes away without the pointer ever leaving it.
        setPointed(false)
        setTraderId(id)
      },
      onFollow: (card) => void follow(card),
      onMore: (card) => {
        const place = findPlace(list.current, card.rootId)
        if (place) trackSocial({ name: 'open', ...place })
        setSheetCard(card)
      },
    }),
    [follow, noteTap],
  )

  if (traderId) {
    return <CopyTradingDashboard traderId={traderId} onBack={() => setTraderId(null)} />
  }

  /** The menu button these sheets were opened from, or the feed if the card has gone. */
  const focusAfter = (card: SocialCard) =>
    list.current?.querySelector<HTMLElement>(
      `[data-card="${card.rootId}"] [aria-label^="More options"]`,
    ) ?? list.current

  const row = (card: SocialCard) => (
    <SocialCardRow
      card={card}
      compact={compact}
      now={now}
      opening={openMarket.openingId === card.rootId}
      paper={paperOn}
      handlers={handlers}
    />
  )
  const cards = feed.order
    .map((id) => state.cards[id])
    .filter((card) => card && !isHidden(card, state.hidden))
  // The card in the open sheet can change or be taken back while it is open.
  const openCard = sheetCard && (state.cards[sheetCard.rootId] ?? null)

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center border-b border-terminal-border px-1">
        <FeedTabs kind={kind} compact={compact} onSelect={selectTab} />
        <div className="ml-auto flex items-center">
          {!isOff && <Connection state={state} />}
          {alertFlags.notifications && !isOff && (
            <AlertsBell store={store} compact={compact} onOpen={() => setInboxOpen(true)} />
          )}
          {paperOn && !compact && (
            <button
              type="button"
              onClick={() => setPaperView('account')}
              aria-haspopup="dialog"
              className="whitespace-nowrap rounded px-2 py-1.5 text-[11px] font-medium text-terminal-text-secondary hover:text-terminal-text"
            >
              Paper account
            </button>
          )}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-haspopup="dialog"
            className={`flex items-center gap-1.5 whitespace-nowrap rounded px-2 text-[11px] font-medium text-terminal-text-secondary hover:text-terminal-text ${
              compact ? 'min-h-11' : 'py-1.5'
            }`}
          >
            <SlidersIcon />
            <span
              className={alertFlags.notifications ? 'max-[380px]:sr-only' : 'max-[350px]:sr-only'}
            >
              {sharing?.suspended ? 'Settings' : sharing?.shareTrades ? 'Sharing on' : 'Share trades'}
            </span>
          </button>
        </div>
      </div>

      <StandingNotice readOnly={readOnly} sharing={sharing} onDetails={() => setSettingsOpen(true)} />
      {!isOff && (
        <Notice
          state={state}
          compact={compact}
          onRetry={signedOut ? () => setSignInOpen(true) : retry}
        />
      )}

      <div
        ref={list}
        role="tabpanel"
        aria-label={TABS.find((tab) => tab.id === kind)?.label}
        aria-busy={feed.status === 'loading' || undefined}
        tabIndex={-1}
        onScroll={(event) => {
          const { scrollTop } = event.currentTarget
          store.scroll[kind] = scrollTop
          store.setView({ atTop: scrollTop < 8 })
        }}
        onPointerEnter={(event) => event.pointerType === 'mouse' && setPointed(true)}
        onPointerLeave={() => setPointed(false)}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none"
      >
        <NewTrades
          state={state}
          compact={compact}
          onShow={() => {
            toTop()
            store.showNew(kind)
          }}
        />
        <div className="mx-auto w-full max-w-5xl">
          {isOff && <FeedOff checking={checking} onCheck={() => void check()} />}
          {!isOff && (
            <LinkedCard
              state={state}
              store={store}
              row={row}
              title={
                state.linked && state.linked.id === openedAlert?.eventId
                  ? 'From your alerts'
                  : 'Shared with you'
              }
            />
          )}
          {!isOff && (feed.status === 'loading' || feed.status === 'idle') && (
            <CardSkeletons compact={compact} />
          )}
          {feed.status === 'error' && (
            <Message title={feed.error ?? "Couldn't load the feed"}>
              <button
                type="button"
                onClick={() => store.activate(kind)}
                className="terminal-button-secondary min-h-11 text-xs"
              >
                Try again
              </button>
            </Message>
          )}
          {feed.status === 'ready' && (
            <>
              {feed.error && (
                <p role="alert" className="px-3 py-2 text-xs text-bear">
                  {feed.error}
                </p>
              )}
              <ul data-feed={kind} className="divide-y divide-terminal-border/60">
                {cards.map((card) => (
                  <li key={card.rootId}>{row(card)}</li>
                ))}
              </ul>
              <More key={kind} store={store} kind={kind} state={state} root={list} />
              {!cards.length && !feed.nextCursor && (
                <Empty
                  kind={kind}
                  reason={feed.emptyReason}
                  isSharing={!!sharing?.shareTrades && !sharing.suspended}
                  canShare={!sharing?.shareTrades && !sharing?.suspended && !readOnly}
                  onShare={() => setSettingsOpen(true)}
                  onBrowse={() => selectTab('latest')}
                />
              )}
            </>
          )}
        </div>
      </div>

      <div role="status" className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
        {undo && (
          <div className="terminal-theme-overlay pointer-events-auto flex items-center gap-2 py-0.5 pl-4 pr-1 text-[13px] text-terminal-text">
            {undo.text}
            <button
              type="button"
              onClick={() => void undoHide(undo.key)}
              className="min-h-11 px-3 font-semibold text-sakura-400"
            >
              Undo
            </button>
          </div>
        )}
      </div>

      {openCard && (
        <CardSheet
          card={openCard}
          actions={actionsFor(openCard)}
          compact={compact}
          onClose={() => setSheetCard(null)}
        >
          {alertFlags.notifications && openCard.actor && !openCard.actor.isYou && (
            <FollowChoice
              traderId={openCard.actor.traderId}
              isFollowed={!!openCard.actor.isFollowed}
              flags={alertFlags}
              onOpenCopyTrading={openCopyTrading}
            />
          )}
        </CardSheet>
      )}
      {safety?.step === 'report' && (
        <ReportSheet
          card={safety.card}
          compact={compact}
          returnFocus={() => focusAfter(safety.card)}
          onBlock={() => setSafety({ step: 'block', card: safety.card })}
          onClose={() => setSafety(null)}
        />
      )}
      {safety?.step === 'block' && safety.card.actor && (
        <BlockSheet
          card={safety.card}
          actor={safety.card.actor}
          store={store}
          compact={compact}
          returnFocus={() => focusAfter(safety.card)}
          onOpenTrader={handlers.onTrader}
          onClose={() => setSafety(null)}
        />
      )}
      {signInOpen && signedOut && (
        <SocialSheet title="Sign in again" compact={compact} onClose={resume}>
          <div className="px-4 py-4">
            <WalletConnect showGoogle />
          </div>
        </SocialSheet>
      )}
      {inboxOpen && (
        <AlertsInbox
          compact={compact}
          now={now}
          onOpenTrade={openAlert}
          onOpenSettings={() => {
            setInboxOpen(false)
            setTimeout(() => {
              setSettingsAtAlerts(true)
              setSettingsOpen(true)
            })
          }}
          onClose={() => setInboxOpen(false)}
        />
      )}
      {tokenAlert && (
        <TokenAlertSheet market={tokenAlert} compact={compact} onClose={() => setTokenAlert(null)} />
      )}
      {paperView && (
        <PaperSheet start={paperView} compact={compact} onClose={() => setPaperView(null)} />
      )}
      {settingsOpen && (
        <SocialSheet title="Feed settings" compact={compact} onClose={closeSettings}>
          {paperOn && (
            <PaperAccountRow
              onOpen={() => {
                // Closed first, so that focus later goes back to the settings button.
                flushSync(() => closeSettings())
                setPaperView('account')
              }}
            />
          )}
          <SharingSettings paused={state.switch !== 'on'} />
          {alertFlags.notifications && (
            <AlertSettings
              store={store}
              flags={alertFlags}
              focus={settingsAtAlerts}
              onOpenCopyTrading={openCopyTrading}
            />
          )}
          <MutedList store={store} />
          <BlockedList store={store} />
          <ReportList />
        </SocialSheet>
      )}
    </div>
  )
}

function FeedTabs({
  kind,
  compact,
  onSelect,
}: {
  kind: FeedKind
  compact: boolean
  onSelect: (kind: FeedKind) => void
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const at = TABS.findIndex((tab) => tab.id === kind)
    const next = (at + step + TABS.length) % TABS.length
    onSelect(TABS[next].id)
    ;(event.currentTarget.children[next] as HTMLElement).focus()
  }
  return (
    <div role="tablist" aria-label="Feeds" className="flex" onKeyDown={onKeyDown}>
      {TABS.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === kind}
          tabIndex={tab.id === kind ? 0 : -1}
          onClick={() => onSelect(tab.id)}
          className={`terminal-tab whitespace-nowrap ${compact ? 'min-h-11' : 'text-xs'} ${
            tab.id === kind ? 'terminal-tab-active' : ''
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

function Connection({ state }: { state: SocialState }) {
  const live = state.connection === 'live'
  const text = live ? 'Connected' : state.connection === 'offline' ? 'Offline' : 'Connecting'
  return (
    <span className="flex items-center gap-1.5 px-1 text-[11px] text-terminal-text-secondary">
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 rounded-full ${
          live ? 'bg-bull' : state.connection === 'offline' ? 'bg-bear' : 'bg-terminal-warn'
        }`}
      />
      <span className="max-[480px]:sr-only">{text}</span>
    </span>
  )
}

/** Says when what is on screen may be out of date. */
function Notice({ state, compact, onRetry }: { state: SocialState; compact: boolean; onRetry: () => void }) {
  const { connection, staleSince } = state
  const [shownSince, setShownSince] = useState<number | null>(null)
  const waiting = connection === 'connecting' || connection === 'reconnecting'

  useEffect(() => {
    if (staleSince === null || !waiting) return setShownSince(null)
    const timer = setTimeout(
      () => setShownSince(staleSince),
      Math.max(0, staleSince + STALE_NOTICE_MS - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [staleSince, waiting])

  let text: string | null = null
  if (connection === 'offline') text = "You're offline. These trades may be out of date."
  else if (connection === 'signed-out') text = 'Your session ended. Sign in again to see live trades.'
  else if (connection === 'unavailable') text = "Live trades aren't available right now."
  else if (waiting && shownSince !== null) {
    text = `Live updates stopped ${timeAgo(new Date(shownSince).toISOString(), Date.now())}. Reconnecting.`
  }
  return (
    <div role="status" className="shrink-0">
      {text && (
        <div className="flex items-center justify-between gap-3 border-b border-terminal-border bg-terminal-warn/5 px-3 text-xs text-terminal-text-secondary">
          <span className="py-2">{text}</span>
          <button
            type="button"
            onClick={onRetry}
            className={`shrink-0 font-medium text-sakura-400 ${compact ? 'min-h-11' : 'py-2'}`}
          >
            {connection === 'signed-out' ? 'Sign in' : 'Retry now'}
          </button>
        </div>
      )}
    </div>
  )
}

/** Holds no height, so it never moves the cards under the reader. */
function NewTrades({ state, compact, onShow }: { state: SocialState; compact: boolean; onShow: () => void }) {
  const feed = state.feeds[state.active]
  const count = feed.pending.filter((id) => {
    const event = state.cards[id] ?? state.raw[id]
    return event && !isHidden(event, state.hidden)
  }).length
  const label = feed.behind
    ? 'New trades'
    : count === 1
      ? '1 new trade'
      : `${count > 99 ? '99+' : count} new trades`
  return (
    <div role="status" className="sticky top-2 z-10 flex h-0 justify-center">
      {(count > 0 || feed.behind) && (
        <button
          type="button"
          onClick={onShow}
          className={`terminal-button flex shrink-0 items-center gap-1.5 self-start whitespace-nowrap rounded-full px-4 text-xs font-semibold shadow-lg ${
            compact ? 'min-h-11' : ''
          }`}
        >
          <span aria-hidden="true">↑</span>
          {label}
        </button>
      )}
    </div>
  )
}

/** The trade someone sent a link to, above the feed until it is closed. */
function LinkedCard({
  state,
  store,
  row,
  title,
}: {
  state: SocialState
  store: SocialFeedStore
  row: (card: SocialCard) => ReactNode
  title: string
}) {
  const { linked } = state
  if (!linked) return null
  const card = state.cards[linked.id]
  if (card && isHidden(card, state.hidden)) return null
  return (
    <section aria-label="Shared trade" data-feed="link" className="border-b-4 border-terminal-border">
      <div className="flex items-center justify-between pl-3 pr-1">
        <h2 className="text-xs font-semibold text-terminal-text-secondary">{title}</h2>
        <button
          type="button"
          onClick={() => store.closeLinked()}
          aria-label="Close shared trade"
          className="flex h-11 w-11 items-center justify-center text-lg text-terminal-text-secondary hover:text-terminal-text"
        >
          <span aria-hidden="true">&times;</span>
        </button>
      </div>
      {linked.status === 'loading' && <CardSkeletons rows={1} />}
      {linked.status === 'ready' && card && row(card)}
      {linked.status === 'gone' && (
        <p role="status" className="px-3 pb-4 text-[13px] text-terminal-text">
          This trade is no longer shared.
        </p>
      )}
      {linked.status === 'error' && (
        <p role="alert" className="px-3 pb-2 text-[13px] text-terminal-text">
          Couldn&apos;t open this trade.{' '}
          <button
            type="button"
            onClick={() => void store.openLinked(linked.id)}
            className="min-h-11 text-sakura-400"
          >
            Try again
          </button>
        </p>
      )}
    </section>
  )
}

function More({
  store,
  kind,
  state,
  root,
}: {
  store: SocialFeedStore
  kind: FeedKind
  state: SocialState
  root: React.RefObject<HTMLDivElement>
}) {
  const { nextCursor, loadingMore, moreError } = state.feeds[kind]
  const end = useRef<HTMLDivElement>(null)

  // Watches again after every page, because a short page leaves the end in view.
  useEffect(() => {
    if (!nextCursor || moreError || !end.current) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void store.loadMore(kind)
      },
      { root: root.current, rootMargin: '400px' },
    )
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [store, kind, nextCursor, moreError, root])

  if (!nextCursor) return null
  return (
    <div ref={end} className="flex min-h-14 items-center justify-center gap-2 px-3 text-xs text-terminal-text-secondary">
      {moreError && <span role="alert">{moreError}</span>}
      {loadingMore ? (
        <span role="status">Loading more trades</span>
      ) : (
        <button
          type="button"
          onClick={() => void store.loadMore(kind)}
          className="min-h-11 px-2 font-medium text-sakura-400"
        >
          {moreError ? 'Try again' : 'Load more'}
        </button>
      )}
    </div>
  )
}

function Empty({
  kind,
  reason,
  isSharing,
  canShare,
  onShare,
  onBrowse,
}: {
  kind: FeedKind
  reason: string | null
  isSharing: boolean
  canShare: boolean
  onShare: () => void
  onBrowse: () => void
}) {
  if (reason === 'not_following_anyone') {
    return (
      <Message
        title="You aren't following anyone yet"
        text="Follow a trader from any trade and theirs will show up here."
      >
        <button type="button" onClick={onBrowse} className="terminal-button min-h-11 text-xs">
          See live trades
        </button>
      </Message>
    )
  }
  if (kind === 'following') {
    return <Message title="Nothing new from traders you follow" text="Their next shared trade will appear here." />
  }
  return (
    <Message
      title="No shared trades yet"
      text={
        isSharing
          ? 'Only trades people choose to share appear here. Yours will show up under Live after your next trade.'
          : canShare
            ? 'Only trades people choose to share appear here. You can be one of the first.'
            : 'Only trades people choose to share appear here.'
      }
    >
      {canShare && (
        <button type="button" onClick={onShare} className="terminal-button min-h-11 text-xs">
          Share my trades
        </button>
      )}
    </Message>
  )
}

function Message({ title, text, children }: { title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-1 px-4 py-10 text-center">
      <h2 className="text-sm font-semibold text-terminal-text">{title}</h2>
      {text && <p className="text-xs leading-relaxed text-terminal-text-secondary">{text}</p>}
      {children && <div className="mt-3">{children}</div>}
    </div>
  )
}

function CardSkeletons({ rows = 4, compact = false }: { rows?: number; compact?: boolean }) {
  return (
    <div role="status">
      <span className="sr-only">Loading trades</span>
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className={`flex items-center gap-3 border-b border-terminal-border/60 px-3 ${compact ? 'py-6' : 'py-3'}`}
        >
          <TerminalSkeleton width={32} height={32} radius="pill" className="shrink-0" />
          <div className="grid flex-1 gap-2">
            <TerminalSkeleton width="35%" height={11} />
            <TerminalSkeleton width="60%" height={11} />
          </div>
          <TerminalSkeleton width={compact ? 112 : 96} height={compact ? 40 : 28} className="shrink-0" />
        </div>
      ))}
    </div>
  )
}

function SlidersIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
    >
      <path d="M4 8h9M19 8h1M4 16h1M11 16h9" />
      <circle cx="16" cy="8" r="2.5" />
      <circle cx="8" cy="16" r="2.5" />
    </svg>
  )
}
