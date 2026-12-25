# Social feed safety

Rules, enforcement, moderation and launch gates for the feed described in
[SOCIAL_FEED.md](SOCIAL_FEED.md). Everything here needs `SOCIAL_FEED_ENABLED`.

These are product rules, not legal advice. The questions a lawyer has to answer
are at the end, and none of them is answered in this document.

## Rules

| Area | Rule |
|---|---|
| Public profiles | A profile shows what the trader chose to share. A name may not pass for Suwappu, for staff or for another trader |
| Rooms, comments, live video | Not available. The same rules will apply, and nothing opens until its launch gates pass |
| Creator content | The person who posts it is responsible for it. No threats, slurs, sexual content, personal details of others, or anything illegal |
| Paid promotion | Say so in the post itself if anyone pays you, gives you tokens or shares fees with you for it |
| Impersonation | Do not pretend to be another person, a project or Suwappu |
| Market manipulation | No organised buying or selling to move a price, no trading with yourself to look active, no false claims about a token |
| Prohibited content | No scam links, wallet drainers, fake giveaways, or offers to trade for somebody else |

What we never do: promise that a token is safe, say that a trader is guilty of
something because a pattern looks unusual, or tell a person who reported them.

## What enforces it

| Protection | Where | What it does |
|---|---|---|
| Feed names | `names.py` | Refuses reserved words and look-alikes. Two traders cannot hold names that look the same |
| Block | `blocks.py`, `visibility.load_viewer_scope` | Hides both people from each other at once |
| Mute | `social_signals` | Hides one trader or token for one viewer |
| Report | `reports.py` | Stores the evidence, puts it in the queue. 10 an hour, 30 a day |
| Hide a card | `moderation.set_hidden` | Off every feed, replay and stream |
| Suspend a trader | `moderation.suspend` | All their cards off, nothing published, with an optional end |
| Reset a name | `moderation.reset_name` | Back to "Trader <number>", and nobody can take the name |
| Safeguards | `safeguards.py` | Lower the rank in For You, hold back momentum cards, add a neutral notice |
| Kill switch | `switch.py` | Pause publishing, read-only, or off, without a deploy |
| Launch gates | `gates.py` | Keep comments and live video off |

Only a person can hide a card or suspend a trader. The safeguards cannot.

### Blocks

`PUT` and `DELETE /webapp/social/blocks/{traderId}`, `POST /webapp/social/blocks`
with an `eventId` (works after the card is gone), `GET /webapp/social/blocks`.

- Neither side sees the other's cards in For You, Following, Latest, the replay,
  the live stream or by link, nor their name on somebody else's copied trade.
- Follows between the two are removed. An unblock does not bring them back.
- To the blocked person it looks as if the other one stopped sharing: the same
  answers, and the same `actor.withdrawn` message on an open stream.
- **Copy trading is not changed.** `copying: true` means the person who blocked is
  still copying the other one, and the client has to say so. A blocked person who
  already copies trades keeps copying, and the copy-trading pages do not know
  about blocks.
- Momentum cards are counts and stay. Somebody who counts the buyers they can see
  can work out that one is hidden from them, but not who.
- Streams on the server that handled the block change at once, on others within
  20 seconds.

### Safeguards

They read only the public stream and only affect For You. Latest and Following
keep their order.

| Signal | Condition | Effect |
|---|---|---|
| Unusual crowd | 3 or more people bought a token within an hour, and at least 2 and at least half of them had accounts younger than 14 days | No momentum card; rank -0.25; notice `unusual_activity` |
| Repeated trades | One trader bought and sold a token 3 or more times each in 24 hours | Rank -0.20; notice `repeated_trades` |
| Reports | 2 or more different people, accounts older than 14 days, report still open | Rank -0.05 each, at most -0.25; no notice |

Together at most -0.50. Reports from new accounts reach the queue but do not
change the rank, and neither do those of a person who had three found to be wrong
in 30 days. So a crowd of reporters can lower a card, never remove one.

Notices are in `card.risk.notices` as `{code, text}`. They state what can be seen
in the feed and make no claim about why.

While most users are new, ordinary tokens will also miss momentum cards. The
numbers are constants at the top of `safeguards.py`.

## Reports and evidence

A report stores the card as JSON at that moment with its SHA-256. For a trader it
stores the profile card and the last ten trades. It can be made up to seven days
after a card was taken down, and then says `visibleToReporter: false`.

Reports, moderation actions and gate records are append-only: on Postgres a trigger
refuses any update, delete or truncate. Status, owner and resolution are kept in
`social_report_states`, which is a cache of the action rows.

| Status | Meaning | Reporter sees |
|---|---|---|
| `open` | Nobody has it | open |
| `in_review` | Claimed by one operator | in_review |
| `escalated` | Handed to somebody else, highest severity | in_review |
| `resolved` | Closed with a resolution and a reason | closed |

Reasons and severity: `threat_or_illegal` critical; `impersonation`, `scam`,
`market_manipulation`, `abusive_content` high; `undisclosed_promotion` medium;
`spam`, `other` low.

Reporters see only their own reports and the status, never the operator or the
outcome. The reported person is not told. Operators see how old the reporter's
account is and how many reports they made in 30 days, not who they are.

**Retention.** Nothing is deleted automatically today. How long to keep evidence,
and how to handle a request to erase it, is open (a question for legal review).
Removing rows needs the database owner to disable the trigger, which is deliberate.

## Operator calls

They are served by python-api only, under `/admin/social`, with the header
`X-Admin-Key`. The browser gateway does not pass them on, and
`api-ts/src/routes/pythonProxy.ts` must never list them. The key is shared, so
`actor` is a name the operator types. The audit log is only as good as that habit.

| Call | Body |
|---|---|
| `GET /reports?status=&severity=&owner=&traderId=&olderThanHours=&offset=&limit=` | |
| `GET /reports/{id}` | |
| `POST /reports/{id}/claim` | `actor`, `takeOver` |
| `POST /reports/{id}/escalate` | `actor`, `to`, `reason` |
| `POST /reports/{id}/resolve` | `actor`, `resolution`, `reason`, `wholeTarget` |
| `POST /events/{eventId}/hide`, `/unhide` | `actor`, `reason`, `reportId` |
| `POST /traders/{traderId}/suspend` | `actor`, `reason`, `hours`, `reportId` |
| `POST /traders/{traderId}/lift`, `/reset-name` | `actor`, `reason`, `reportId` |
| `GET /switch`, `PUT /switch` | `actor`, `reason`, `mode`, `publishingPaused` |
| `GET /gates`, `POST /gates/{feature}/{gate}` | `actor`, `passed`, `evidenceUrl`, `note` |
| `GET /audit?actor=&action=&targetType=&target=&reportId=&cursor=&limit=` | |

`resolution` is `action_taken`, `no_violation`, `duplicate` or
`not_enough_information`.

A suspended trader sees `suspended` and `suspendedUntil` in
`GET /webapp/social/me/sharing`. When a suspension ends, their earlier cards come
back, and nothing they started before the end is published.

### Kill switch

| State | Effect |
|---|---|
| `publishingPaused: true` | No new cards. Withdrawals and removals still go out. Waiting trades are published afterwards |
| `mode: read_only` | Also no new follows or paper trades, and nobody can start sharing |
| `mode: off` | Reads answer 503, open streams end, and no alert is sent, even in the middle of a batch |

In every state people can stop sharing, block, mute, report and change their alert
settings, and operators can work. Alerts already queued still go out in `read_only`. A change takes about 3 seconds on other servers and up to 8 more to end a
quiet stream.

## Runbooks

Set these first. Use the python-api host, not `api.suwappu.bot`.

```bash
A="$PYTHON_API_URL/admin/social"
call() { curl -sS -X "$1" "$A$2" -H "X-Admin-Key: $ADMIN_API_KEY" -H 'Content-Type: application/json' ${3:+-d "$3"}; }
```

### Abusive creator content

1. Find it: `call GET '/reports?severity=high&status=open'`.
2. Take it: `call POST /reports/$R/claim '{"actor":"Ana"}'`.
3. Read `evidence` in `call GET /reports/$R`. Check that `evidenceIntact` is true. It
   is what the reporter saw, even if the trader has changed or hidden it since.
4. Act on the smallest thing that fixes it.
   - One card: `call POST /events/$E/hide '{"actor":"Ana","reason":"...","reportId":"'$R'"}'`
   - A name: `call POST /traders/$T/reset-name '{"actor":"Ana","reason":"...","reportId":"'$R'"}'`
   - A person: `call POST /traders/$T/suspend '{"actor":"Ana","reason":"...","hours":72,"reportId":"'$R'"}'`
5. Threat to somebody's safety, or something illegal: do step 4, then
   `call POST /reports/$R/escalate '{"actor":"Ana","to":"<owner>","reason":"..."}'`
   and phone them. Decide beforehand who contacts the authorities.
6. Close it: `call POST /reports/$R/resolve '{"actor":"Ana","resolution":"action_taken","reason":"...","wholeTarget":true}'`.
   `wholeTarget` closes the other unclaimed reports on the same card or trader.
7. Check that the cards are gone for a normal account, and read
   `call GET "/audit?reportId=$R"`.
8. If it was a mistake: `/unhide` or `/lift`, with the reason.

Reset the name before lifting a suspension that was about the name. Otherwise it
comes back with the cards.

### Coordinated manipulation

1. Signs: the `unusual_activity` notice, several `market_manipulation` reports on
   one token, or a momentum card on a token nobody knows.
2. If it is spreading faster than you can read, stop new cards first:
   `call PUT /switch '{"actor":"Ana","reason":"...","mode":"on","publishingPaused":true}'`.
   If the feed itself does harm, use `"mode":"off"`.
3. Claim the reports and compare the traders: how new, how alike, the same minute.
   Buying what others buy is not proof. Write down what you see, not what you think.
4. A second person looks before anyone is suspended:
   `call POST /reports/$R/escalate '{"actor":"Ana","to":"Ben","reason":"..."}'`.
5. Hide the momentum card if there is one, then suspend the accounts you are both
   sure about, with an end date.
6. Resolve the reports. Use `no_violation` if it was only a popular token: that also
   stops the same reporters from lowering anyone's rank again.
7. Turn publishing back on. Trades from the pause go out then, except those of
   suspended traders.
8. In public, say that activity was unusual and is being reviewed. Name no one.

Run both as a drill before a launch and write down the times. That record is the
evidence for the `incident_drill` gate.

## Launch gates

`SOCIAL_COMMENTS_ENABLED` and `SOCIAL_LIVE_ENABLED` do nothing until the newest
record of every gate says passed. Each record holds who, when and an https link to
the evidence. `passed: false` switches the feature off again. A gate added to
`gates.py` later also switches it off until somebody records it.

| Gate | Passed when | Comments | Live |
|---|---|---|---|
| `rules_published` | The content rules are public and shown before a first post | yes | yes |
| `automated_detection` | Spam, scam links, slurs and wallet addresses are caught before anyone sees them, with a measured miss rate | yes | yes |
| `human_review_coverage` | Named people cover the queue for every hour the feature is open, with a target time per severity | yes | yes |
| `kill_switch` | One action stops the feature everywhere within a minute, and it was tried | yes | yes |
| `broadcast_delay` | Video runs behind a delay long enough to cut it | | yes |
| `age_and_geography` | Counsel approved who may take part and where, and the product enforces it | yes | yes |
| `evidence_retention` | Counsel approved how long content is kept and who can read it | yes | yes |
| `incident_runbooks` | Runbooks exist for abusive content, manipulation and a threat to safety | yes | yes |
| `incident_drill` | The runbooks were followed end to end on this feature | yes | yes |
| `legal_review` | Legal review of the feature is done | yes | yes |

Neither feature exists yet. Whoever builds one must ask `gates.enabled_features` in
every entry point, server side. The client's copy in `GET /webapp/social/config` is
for showing a button, not for permission.
