# Social trading feed

Off by default behind `SOCIAL_FEED_ENABLED` (python-api and python-worker both
need it). With the flag on and nobody sharing, the feed is empty.

## Consent

A trade reaches the feed only when all of these hold:

1. The trader switched sharing on (`PUT /webapp/social/me/sharing`). It is off
   by default, and a public copy-trading profile does not switch it on.
2. The trader's profile is public. Making it private also switches sharing off.
3. The trade was started after sharing was switched on.

Trade size is a second switch, also off. Switching sharing off hides everything
already published on the next read, and switching it on again does not bring the
old trades back (`share_epoch`).

The feed name is chosen for the feed (`publicName`) and is "Trader <number>"
until then. It is never taken from the profile's display name, which is filled
from a Telegram username or an OAuth name. A copied trade names the original
trader only if that trader was sharing when they made the original trade.

Switching sharing or amounts on needs a wallet, passkey or Telegram session.
Switching off works from any session.

Never published: agent-key swaps, bridges and wraps of one asset,
stablecoin-to-stablecoin moves, wallet addresses, transaction hashes, swap ids, internal user ids,
Telegram usernames.

### Trades signed in a person's own wallet

Left out unless `SOCIAL_FEED_WEB_WALLET_TRADES` is on. `/webapp/swap/record` stores
what the browser says about them, and the transaction poller only checks that the
hash succeeded. Nobody checks who sent it or which tokens moved, so an invented trade
would look like a real one. Switch it on only once the sender and the token
transfers are read from the chain. `GET /me/sharing` tells the person through
`sharesWebWalletTrades`.

## Event stream

`bot/services/social_feed/publisher.py` runs in python-worker. It reads settled
rows from `swap_transactions` and appends to `social_trade_events`. It does not
touch the swap engine, the transaction poller or any RPC.

| Type | Meaning |
|---|---|
| `swap.completed` | A shared swap settled |
| `copy.completed` | The same, for a copied trade; `copiedFrom` is set only if that trader shares too |
| `swap.corrected` | The realized output arrived later. Same `rootId`, higher `revision` |
| `swap.retracted` | The swap did not complete after all. Drop the card |
| `token.momentum` | Three or more sharing traders each bought at least $10 of one token within an hour. Hidden again if one of them stops sharing |
| `actor.withdrawn` | A trader stopped sharing, or is no longer shown to this viewer. Drop their cards with a lower cursor |
| `card.removed` | An operator hid the card with this `rootId`. Drop it. No actor, no reason |

Rows are never updated. `idempotency_key` is unique, so retries and a second
worker cannot create a second card. Writers hold a Postgres advisory lock, which
makes ids commit-ordered and therefore safe to use as a cursor. Do not insert
into this table from anywhere else.

## Reading it

- `GET /webapp/social/events?cursor=&limit=` replays in order. `nextCursor` moves
  past events the viewer may not see.
- `GET /webapp/social/events/stream?cursor=` is server-sent events: `ready`,
  `event`, `resync` (reload the feed), `reconnect` (open again from `cursor`).
  Send the session as a bearer header, so use `fetch`, not `EventSource`.

## Feeds

`GET /webapp/social/feed/{for-you|following|latest}?cursor=&limit=` returns
whole cards, so a client needs no second request. The first page also returns
`liveCursor`, which is where to open the stream.

For You adds up capped parts: following 0.30, recency 0.30, trader quality 0.20,
token relevance 0.10, trade size 0.10, minus a safety penalty and a penalty for
each further card by the same trader. Size can never outweigh the rest, and a
hidden size counts as average. The order is fixed on the first page and kept for
the scroll, but consent and mutes are checked again on every page. `explain=true`
returns each part except the safety penalty.

Each card has:

- `action`: whether it can be traded, and why not. `market` names a chain and a
  token only. It never carries the original route, amount or calldata.
  `action.paper` says the same for paper trading (see below).
- `risk`: a link to `GET /webapp/social/events/{id}/risk`. The best result is
  `no_warnings`. There is no "safe". `notices` lists neutral remarks about activity
  in the feed as `{code, text}`. The answer also carries `action` again: serious
  warnings switch the live button off and make paper trading ask first.

`PUT` and `DELETE /webapp/social/follows/{traderId}` follow and unfollow on the
feed (`social_follows`). A follow never starts copying and never reads or writes
copy settings. The Following feed also includes traders being copied already.

`POST /webapp/social/signals` mutes a trader or token, or marks one card as not
interesting. Mutes apply to every feed, the replay and the live stream.

## Paper trading

Off unless `SOCIAL_PAPER_TRADING_ENABLED` is on as well as `SOCIAL_FEED_ENABLED`.
Everything is simulated: a fill is a row in `social_paper_fills`, and no code
behind these routes can quote through the swap engine, build, sign or submit.

| Route | Does |
|---|---|
| `POST /webapp/social/paper/preview` | Prices a card (`eventId`) or a market (`chain`, `token`) |
| `POST /webapp/social/paper/fills` | Fills a preview once. `idempotencyKey` makes retries safe |
| `GET /webapp/social/paper/account` | Cash, positions, realized and unrealized result |
| `GET /webapp/social/paper/fills` | History, newest first, kept across resets |
| `POST /webapp/social/paper/reset` | Closes the account named by `accountNumber`, opens the next |

Every answer says `"mode": "paper"`, and amounts are decimal strings.

- A person starts with 10,000 paper dollars. Fills lock the account row, so
  parallel taps can't overspend or sell the same units twice.
- The price comes from DexScreener at the moment of the preview, and its source
  and time are stored. No current price or no liquidity figure means a refusal.
- `costs.basis` is `quote` when KyberSwap or Jupiter priced that exact size, and
  `model` when neither did. The model takes 0.5% plus the impact of trading
  against half the pool. The platform fee is the person's own rate. The network
  fee is charged only when the quote gave one, and is `null` otherwise.
- A preview lasts 20 seconds. After that the fill is priced again and refused if
  the price moved more than 1%. After 15 minutes it is refused outright.
- Buys need $10,000 of liquidity and at most 10% impact. Selling has no such
  limits, and no warning or old card ever blocks it.
- Paper prices exist on the eight chains in `market_data.GECKO_NETWORK`.

`paper.paper_copy(viewer_id, event_id, read_risk=…)` copies one shared trade at
$100, up to $1,000 of buys a day, once per viewer and event. Nothing schedules it.

`actions.market_action` is the only place that decides whether something can be
acted on, and `actions.actions_paused` is the one hook for an operator switch.
Cards, previews, fills, copies and intents all ask both.

## Taps on a card

`POST /webapp/social/actions` notes that a person pressed trade on a card, with
the warnings they were shown, and returns which market to open. For a live trade
the client then opens the normal ticket, which gets its own quote and review.

The returned id is a note, not a permission. `social_trade_intents` holds no
amount, slippage, limit or route, and no quote, build or execution route may
accept the id or read the table.

`intents.link_outcomes` runs each minute in python-worker. It marks an intent
`matched` when the same person completed a swap in that token on that chain
within 30 minutes. Agent swaps and automatic copies don't count. A match is
likely, not proven. A swap belongs to one intent at most, so a completed swap
with no intent pointing at it is a direct trade.

Paper trades and intents are private to their owner. They are never published to
the feed and never shown to the trader.

The terminal reaches these routes through the explicit allowlist in
`api-ts/src/routes/pythonProxy.ts`. A new route needs an entry there.

## Notifications

Off unless `SOCIAL_NOTIFICATIONS_ENABLED` is on as well as `SOCIAL_FEED_ENABLED`,
in both python-api and python-worker.

**Following means "tell me".** A followed trader starts at `notify`. The choices
are `notify`, `off` and `paper`. `paper` also notifies, and
`paper_follow.py` makes one $100 paper copy of each new trade when
`SOCIAL_PAPER_TRADING_ENABLED` is on too. No real money moves. Automatic copying cannot be set here. The
API shows the current copy mode so that a screen can link to copy trading.
Unfollowing forgets the choice.

A followed token (`chain` + `token`) alerts on `token.momentum`. With `minUsd` it
also alerts on a single trade of that size, but only if the trader shows sizes.

**One trader can't flood an inbox.** After five trades within an hour, further ones
from the same trader stay on the feed and alert nobody.

**In-app first.** Everyone starts with inbox entries only. Telegram and push are
sent only to people who picked them (`channels`, in order of preference), and
never while the account-wide `users.notifications_enabled` is off. A person with
no reachable channel still has the inbox.

How an alert is made (`bot/services/social_feed/notifier.py`, in python-worker):

1. Fan-out reads new root events from a saved cursor and writes one
   `social_notifications` row per person. Unique (user, root) means one trade is
   one alert, however many follows match. The first run starts at the head of the
   stream. Trades older than 15 minutes are skipped, so downtime replays nothing.
2. Delivery leases a row and checks everything again: still visible to this
   person, still followed, unread, not quiet, under the hourly cap. It then stores
   an attempt and sends on one channel.
3. A definite refusal tries the next channel. An unclear result (a timeout, a
   5xx, a worker that died mid-send) is final: the state is `unknown` and nothing
   is sent again, because the message may have arrived.

| `suppressed_reason` | Kept in the app because |
|---|---|
| `in_app_only` | No outside channel chosen |
| `notifications_off` | Account-wide notifications are off |
| `quiet_hours` | Local time is inside quiet hours. It is not sent later |
| `hourly_cap` | Over the cap. `digest` sends one count later, `drop` sends nothing |
| `not_visible` | Withdrawn, retracted, muted or no longer enough traders |
| `unfollowed`, `already_read`, `stale`, `unreachable` | As named |

A message holds the trader's feed name, side, token, chain, size if shared, why it
was sent, and a link to `{TERMINAL_URL}/?social=<eventId>`. It never holds an
amount to trade, a route or a buy button. Telegram adds "Mute trader" and "Turn
off alerts" (all outside channels); a press counts only from the person who got
the alert. The inbox checks visibility on every read and shows an unavailable
trade without details, with the same wording whatever the cause.

python-worker has no Telegram application, so the notifier makes its own
send-only bot from `TELEGRAM_BOT_TOKEN`. It never polls. Button presses reach
python-api.

`notifications.delivery_stats(session, since)` returns counts by state and
channel, errors, suppressions by reason, and latency from publishing to
acceptance. Rows are deleted after 30 days.

Routes, all under `/webapp/social/notifications`:

| Route | Use |
|---|---|
| `GET` (`cursor`, `limit`) | Inbox, newest first |
| `GET /unread` | Badge count, at most 99 |
| `POST /{id}/read`, `POST /read-all` | Mark read. `upTo` leaves newer ones unread |
| `GET`, `PUT /settings` | Channels, quiet hours, cap. Only sent fields change |
| `GET /traders`, `GET`, `PUT`, `DELETE /traders/{traderId}` | Mode per trader. `DELETE` goes back to `notify` |
| `GET`, `PUT /tokens`, `DELETE /tokens/{id}` | Followed tokens |

## Adding a reader

New readers must go through `visibility.visible_events` and
`ViewerScope.allows`, and pass rows through `drop_thin_momentum`. Querying the table directly skips consent.
What a viewer does not see is decided in `load_viewer_scopes`, for one viewer or many.


## Safety

Blocks, reports, moderation, the kill switch and the gates for comments and live
video are in [SOCIAL_SAFETY.md](SOCIAL_SAFETY.md). For anyone writing a reader:

- `load_viewer_scope` includes blocks in both directions. After `allows`, pass the
  payload through `ViewerScope.redact`, which removes a blocked trader's name from
  somebody else's copied trade.
- Suspended traders and hidden cards are already left out of `visible_events`,
  `public_buyers` and `related_profiles`.
- Use `sharing_trader` to look up a trader by public id for a viewer. It gives the
  same answer for private, not sharing, suspended and blocked. Answers that differ
  between those tell a person that they were blocked.
- `require_feed` applies the kill switch by method and path. A new route that lets
  people protect themselves has to be added to the exceptions in `switch.py`.

## Terminal

The feed is a tab in `terminal/` (`components/social/`), shown only when
`GET /webapp/social/config` says `feed: true`. On phones it has its own place in
the main nav, on the desk it is a bottom tab. `webapp/` and `mobile/` have none.

- `lib/socialStream.ts` keeps one connection while the feed is on screen. It
  pauses with the page, treats 25 seconds of silence as a dead connection, waits
  as long as `Retry-After` says and stops on 401, 404 and when the feed is turned off. A `resync` with reason
  `busy` only waits, because nothing was missed.
- `lib/socialFeedStore.ts` holds the lists, outside the query cache: an event that
  lands while the next page loads must not be lost. It outlives the panel, so
  coming back from a trade ticket lands on the same card.
- New cards are inserted only at the top of Live and Following, and only while no
  pointer or sheet is over the list. Otherwise, and always on For You, they wait
  behind a button. Fetching them costs one request per round, however many arrived.
- When a trade or a trader is withdrawn, momentum cards on screen are checked
  again, because no event says that they no longer hold.
- A trade button takes a chain and a token from `action.market` and nothing else.
- Once a token was checked, `actionAfterRisk` (`lib/socialPaper.ts`) decides what a
  card's buttons do. The answer is shared by every card for the token, so only what
  the warnings change is taken from it.
- Paper trading (`PaperSheet.tsx`, `lib/socialPaper.ts`) shows only when the config
  says `paper: true`. A preview gets one idempotency key, and every attempt to fill
  it sends that key. When an answer is lost, the sheet offers nothing but the same
  tap again. Its requests fail at once when offline: a held-back fill would be placed
  by itself later.
- A pressed button is noted with `POST /actions` only while `paper` or `metrics` is on.
  The live ticket never waits for it.
- `?social=<event id>` opens one card. The id is taken out of the address and kept
  for 15 minutes so that it survives signing in.

- The operator switch reaches the screen through a refused request (503 with
  `Retry-After`) or a `resync` with reason `off`. While the feed is off or read-only
  the client asks `/config` about once a minute, otherwise never again after the
  first time. Off empties the lists and keeps the tab, because settings, blocks and
  reports still work. `installed` in `/config` tells "off for now" from "not
  deployed", so a page opened while the feed is off still has the Feed tab.
- `BlockSheet` changes nothing before the server has stored the block. `copying: true`
  keeps it open to say that copy trading goes on and to link to the trader's profile.
- `ReportSheet` holds its own copy of the card, so it survives the card's removal.
- Usage events need `metrics: true` in `/config`. `useSeenCards` counts a card once
  half of it was in view for a second, on a visible page with no sheet over it. `open`
  is the card's details sheet, `action` is a press on trade. `lib/socialQuotes.ts`
  listens to the ticket's quote queries for 30 minutes after that press. The terminal
  sends no `trade_failed` or `trade_cancelled`. Nothing here goes to PostHog.

Alerts are drawn only when the config says `notifications: true`:

- The bell asks for the unread count when the page gets focus, a few seconds after
  news on the stream (at most every 30 seconds) and every 3 minutes. The API counts
  to 99, which shows as `99+`.
- The inbox (`AlertsInbox.tsx`) opens a trade at the top of the feed through
  `store.openLinked`. "Mark all as read" sends the newest cursor on screen, so an
  alert that comes in meanwhile stays unread.
- `AlertSettings.tsx` holds channels, quiet hours, the limit, followed traders and
  followed tokens. Quiet hours and the limit show only when Telegram or a phone is
  connected, because they do nothing to the inbox.
- `paper` is offered only when the config says `paper: true`. The amount comes from
  `paperCopyUsd` in the config, and without it the text names none. A copy trading
  mode is text with a link to that screen, and nothing here can change it.

To add an action to a card's menu, add an entry in `actionsFor` in
`SocialHome.tsx`. There is no "save", because the API has nowhere to keep it.

Hiding trade sizes sends no event, so an open feed shows the ones it has until it
reloads.

## Metrics

`POST /webapp/social/metrics` records what a viewer did with a card, under a key
that changes every 30 days and with no user id, wallet, hash or amount. `GET
/admin/social/metrics` reports feed health, the funnel, safety and alerts. Needs
`SOCIAL_METRICS_ENABLED` and `SOCIAL_METRICS_SECRET`. Definitions, privacy limits
and the rollback procedure for ranking experiments are in
[SOCIAL_METRICS.md](SOCIAL_METRICS.md).

A new rule for what the publisher leaves out belongs in
`publisher.unpublished_trades`. The staleness alert uses the same query, so a rule
added elsewhere makes it report those swaps as stuck.
