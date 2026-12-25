# Web final smoke (production-like W context: Telegram stub present, initData empty)

Screenshots: /tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/design/web-smoke/

| Scenario | Result | Evidence |
|---|---|---|
| F1 | PASS | code 6W4J-7UGU; Alice true; stuck false; balances 256.22,83.63,8.00,156.22; 12615ms |
| F2 | PASS | transfers +1 (later +1) entries +6; M: Skip to content / Approve request /  / Send to a Suwappu user /  / 1.00USDC /  / Paying from A USD main - USDC on base /  / To /  / Bob (@bob_b) /  / Amount / 1 USDC / Network / base / Recipient name and handle / Chosen by the recipient themselves; check the @handle / Matched by / Telegram username ; Activity true |
| F3 | PASS | full address on M true; W declined true; transfers 99->99 entries 350->350 |
| F4 | PASS | convert transfers +1 |
| F5 | PASS | transfers +1; Request approval buttons 0; new approval rows 0 |
| F8 | PASS | 1440x900 focus on open: INPUT:Recipient; 390x844 Cancel request found true in viewport w/o scroll true |
| F7a | PASS | 503 injected 1; stayed signed in true; banner true (Can't reach Suwappu Bank right now. Retrying…); recovered signed-in true |
| F6 | PASS | sign-in screen 1; /bank/app/summary 401 |
| F7b real 401 after logout -> sign-in | PASS | sign-in shown 1; summary 401 true |
| F9 | INFO | 120 requests; 4xx/5xx: GET /bank/app/session 401 x2; GET /bank/app/feed 503 x1; GET /bank/app/summary 401 x1 |

F7 note: the injected 503 was a GET /bank/app/feed; banner text "Can't reach Suwappu Bank right now. Retrying..."; screenshots in the scratchpad design/web-smoke dir (f2 M approval = m-approve-approve-aF7z.png, f8-1-waiting.png viewed: Cancel request visible at 390x844). No code changes made.
