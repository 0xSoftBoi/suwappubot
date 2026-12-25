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
| `actor.withdrawn` | A trader stopped sharing. Drop their cards with a lower cursor |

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
returns each part.

Each card has:

- `action`: whether it can be traded, and why not. `market` names a chain and a
  token only. It never carries the original route, amount or calldata.
- `risk`: a link to `GET /webapp/social/events/{id}/risk`. The best result is
  `no_warnings`. There is no "safe".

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
| `copy_alert` | A `copy_trades` row exists for this person and swap |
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
