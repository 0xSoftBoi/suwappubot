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
  `action.paper` says the same for paper trading (see below).
- `risk`: a link to `GET /webapp/social/events/{id}/risk`. The best result is
  `no_warnings`. There is no "safe". The answer also carries `action` again:
  serious warnings switch the live button off and make paper trading ask first.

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

New readers must go through `visibility.visible_events` and
`ViewerScope.allows`, and pass rows through `drop_thin_momentum`. Querying the table directly skips consent.
