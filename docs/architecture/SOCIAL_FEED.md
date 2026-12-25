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
| `token.momentum` | Three or more sharing traders bought one token within an hour. Hidden again if one of them stops sharing |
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
- `risk`: a link to `GET /webapp/social/events/{id}/risk`. The best result is
  `no_warnings`. There is no "safe". `notices` lists neutral remarks about activity
  in the feed as `{code, text}`.

`PUT` and `DELETE /webapp/social/follows/{traderId}` follow and unfollow on the
feed (`social_follows`). A follow never starts copying and never reads or writes
copy settings. The Following feed also includes traders being copied already.

`POST /webapp/social/signals` mutes a trader or token, or marks one card as not
interesting. Mutes apply to every feed, the replay and the live stream.

The terminal reaches these routes through the explicit allowlist in
`api-ts/src/routes/pythonProxy.ts`. A new route needs an entry there.

## Notifications

Off unless `SOCIAL_NOTIFICATIONS_ENABLED` is on as well as `SOCIAL_FEED_ENABLED`,
in both python-api and python-worker.

**Following means "tell me".** A followed trader starts at `notify`. The choices
are `notify`, `off` and `paper`. `paper` also notifies; it is stored for paper
trading to read and executes nothing. Automatic copying cannot be set here. The
API shows the current copy mode so that a screen can link to copy trading.
Unfollowing forgets the choice.

A followed token (`chain` + `token`) alerts on `token.momentum`. With `minUsd` it
also alerts on a single trade of that size, but only if the trader shows sizes.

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
  as long as `Retry-After` says and stops on 401 and 404. A `resync` with reason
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
- `?social=<event id>` opens one card. The id is taken out of the address and kept
  for 15 minutes so that it survives signing in.

To add an action to a card's menu, add an entry in `actionsFor` in
`SocialHome.tsx`. There is no "save", because the API has nowhere to keep it.

Hiding trade sizes sends no event, so an open feed shows the ones it has until it
reloads.
