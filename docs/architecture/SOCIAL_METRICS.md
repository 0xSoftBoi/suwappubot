# Social feed metrics

What the social feed measures, what it does not, and when it raises an alarm.
The feed itself is described in [SOCIAL_FEED.md](SOCIAL_FEED.md).

Recording is off until all three are set on python-api and python-worker:
`SOCIAL_FEED_ENABLED`, `SOCIAL_METRICS_ENABLED`, and `SOCIAL_METRICS_SECRET` (at
least 32 random characters, the same on both). `GET /webapp/social/config`
returns `metrics: true` when a client may send events. The feed's own health
numbers and the staleness alert need only `SOCIAL_FEED_ENABLED`.

## What this is for

The goal is a feed that is fresh, works, and does not push people. So:

- **Do not optimize for trade count, volume, time spent or profit.** A feed tuned
  for any of them learns to provoke trades. None is accepted as an experiment's
  goal (`experiments.PRIMARY_METRICS`), and profit is not in the report at all.
- Read every conversion number next to `safetyPer1000`. More trades with more
  mutes is a worse feed.
- Every rate comes with what it was divided by (`of`).

## Where each number comes from

A client reports only what the server cannot see: `feed_view`, `impression`,
`open`, `action` (pressed trade), `quote_requested`, `quote_ok`, `quote_failed`,
`trade_failed`, `trade_cancelled`, `notification_open`. Follows, mutes, reports,
sharing, paper trades, real trades and notification delivery are read from their
own tables. A client that claims one is ignored.

Nothing from the social feed goes to PostHog or any other outside service.

| Number | Meaning |
|---|---|
| `feed.publishDelaySeconds` | From a swap settling to its card being in the stream, p50 and p95 |
| `feed.unpublished` | Settled swaps the publisher's own rule says should be on the feed and are not |
| `feed.duplicateRate`, `correctionRate`, `retractionRate` | Per trade card published in the window |
| `activation` | Of people whose first day on the feed is in the window: who followed, pressed trade, paper traded, or completed any swap afterwards |
| `returnRate.d1`, `d7` | Of new people over seven first days, who came back exactly 1 or 7 days later. Does not follow `window` |
| `funnel` | Impressions, opens, trade presses, quotes, paper trades, real trades. `byFeed`, `byChain`, `byViewer` and `byCopyMode` hold the same per group |
| `safetyPer1000` | Mutes, hidden cards, reports and blocks per 1,000 impressions. By feed and chain it counts only hidden and reported cards, because a mute names no card |
| `quotes.impactPercent` | Quoted price impact in four bands. Never an amount |
| `execution.attribution` | Completed swaps by people who used the feed: `fromCard` if a trade intent ties them to one, otherwise `direct` |
| `execution.received` | How far below the quote the received value was, for swaps from a card |
| `execution.paperToLiveRate` | Of people who paper traded from a card, who completed a real swap afterwards |

An impression counts once per person, card and day. Quotes and failed or
cancelled trades count once per person, card and hour. "New" means no use of the
feed on an earlier day within 90 days.

`null` with `why: not_measured` means there is nothing to measure with, usually
because that part of the feed is not deployed. It is never shown as 0.
`notMeasured` lists those parts.

### Not measured

- Time spent. Left out on purpose.
- Follows and mutes that were undone again. Their rows are gone.
- Why someone followed or muted, or from which card.
- Proof that a card caused a swap. An intent is a likely link.
- People who are signed out.
- Exact people counts for a window that crosses a key change
  (`window.spansKeyChange`). Someone active on both sides counts twice.

## Privacy

A row in `social_metric_events` holds an event name, a feed, a position, a card
id, a chain, an hour, three coarse groups (new or returning, copy mode,
experiment group) and a viewer key. There is no column for a user id, wallet,
transaction hash, amount, balance or text. An item with any unknown field or
value is dropped whole.

The viewer key is an HMAC of the user id with `SOCIAL_METRICS_SECRET` and the
number of the current 30-day period.

It protects against:

- finding out whose a row is from the table alone, including by trying every
  user id
- following one person for longer than 30 days

It does not protect against:

- someone who has the table **and** the secret. The server itself works the keys
  out again, in memory, to count for example follows by new viewers
- inference by someone who can read the whole database. A viewer who pressed
  trade on a card in the same hour that one user traded that token is easy to
  guess, more so while few people use the feed. Hours instead of exact times, and
  no insertion order, make this harder and not impossible

So treat the table as personal data. Do not copy it to an analytics tool or give
it to anyone who may not read user data. Keep the secret out of the database.
Changing the secret makes everyone look new and cuts the return rate short.

Rows are deleted after 90 days, also while the feature is switched off. To delete
one person's rows sooner, compute `viewer_key(user_id, period)` for the current
and the three previous periods.

The report hides any group of fewer than five people, and never hides exactly one
group, which could be worked out by subtraction. A rate needs five people in what
it is divided by.

## Reading it

`GET /admin/social/metrics?window=24h` with the `X-Admin-Key` header. `window` is
`1h` to `28d`. It is not reachable through the browser proxy. It needs Postgres.

## Alerts

`alerts` in the report shows each one with its threshold, observed value and
window. `SocialMetricsMonitor` in python-worker checks them and posts to the
support group and admins, as the uptime alerts do.

| Alert | Fires when | Checked |
|---|---|---|
| `feed_stale` | No publisher heartbeat for 90 seconds, or a swap that should be on the feed has waited over 5 minutes | every minute |
| `conversion_drop` | Trade presses per impression, or quotes per trade press, is under half of the previous 7 days | every 5 minutes |
| `safety_spike` | Mutes, hidden cards, reports and blocks pass 20 per 1,000 impressions and twice the previous 7 days, from at least five people | every 5 minutes |

The last two use the shortest of 2, 6 and 24 hours with enough data, and say
`not_enough_data` otherwise. A message goes out when an alert starts and when it
ends, at most once per 30 minutes for each. `paused` means an operator paused
publishing.

If python-worker is down, its monitor is too. `/health` on python-api then shows
`social_event_publisher` as `dead`, which the uptime probe reports.

### What to do

- `feed_stale`, `no_heartbeat`: check that python-worker is up and has
  `SOCIAL_FEED_ENABLED`.
- `feed_stale`, `unpublished_trades`: the loop runs but its writes fail. Look for
  `[social_feed] step trades failed` in the worker's log.
- `conversion_drop`, `action_to_quote`: look at `quotes.failureReasons`.
- `safety_spike`: compare `byFeed` and `byChain`. If one trader or token stands
  out, use the feed's moderation tools. If a ranking experiment is running, stop
  it first.

## Ranking experiments

`experiments.EXPERIMENTS` is empty, so everyone gets `ranking.WEIGHTS`. An entry
needs a goal from the allowed list, a safety metric, a rollback condition, and at
most 28 days. At least half of viewers stay in control. Trade size may not weigh
more than it does today. An entry that breaks a rule stops the import.

People are assigned by a hash of their viewer key at the start of the experiment,
so nobody changes group halfway.

Everyone goes back to control, without a deploy, when:

- a variant's safety metric passes both `max_ratio` times control and `floor`.
  This is permanent: better numbers later do not bring it back
- the monitor has not checked it for 20 minutes
- metrics are switched off, since the safety metric can then not be measured

To stop one by hand, run this on the database. It takes effect on the next feed
load:

```sql
INSERT INTO social_metric_states (key, active, since, notified_active)
VALUES ('experiment:<name>', true, now() AT TIME ZONE 'utc', true)
ON CONFLICT (key) DO UPDATE SET active = true;
```

Then remove the entry from `EXPERIMENTS`. To run it again, give it a new name.

Before adding one, write here: what should improve and why, the goal and safety
metrics, the rollback numbers, and what would make you keep it.
