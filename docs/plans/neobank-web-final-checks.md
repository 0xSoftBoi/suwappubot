# Neobank web final checks

Screenshots dir: /tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/design/webflow-final/approve-check/
Script: .../webflow-final/check.cjs (web context creates approvals, Mini App context at 390x844 opens them, then declines).

## Task 2: Mini App approval screen shows paying account + recipient

| Case | Result | Evidence |
|---|---|---|
| (i) send to @bob_b (1 USDC) | PASS | m-i-send-user-390.png: "Paying from A USD main - USDC on base", "To Bob (@bob_b)", 1.00 USDC / "1 USDC", Network base. Declined OK. |
| (ii) send to address | PASS | m-ii-send-addr-390.png: paying account, "To (base)" + full address 0x1111...1234 (monospace, wraps), 1.00 USDC, Network base. Declined OK. |
| (iii) convert 1 USDC -> EURC | PASS | m-iii-convert-390.png: paying "A USD main - USDC on base", To "A Euro - EURC on base", 1.00 USDC, Network base. Declined OK. |
| (iv) invoice payment | N/A (by design) | Seeded payable invoice GAhdl_DcjFMSZyvt ($8.00 still due) exists, but the web /pay page offers only "Open in Telegram" (no web Pay button, so no web approval is created). w-invoice.png. |
| Login approval screen | PASS | m-login-1-390.png: "Requested from Chrome on Linux ...", "Type the code showing in your browser", warnings; the code itself is not present in page text. |

Fixes made to Approve.tsx / ApprovalPanel.tsx in this verification: none needed.

## Task 1: bound recipient id used at execution (R3 LOW) - DONE, MONEY-PATH

Design: middleware (after the hash check on the ORIGINAL body and a successful consume) sets context `approvalBoundUserId` from `summary.binding` (`user:<id>`). `routes/bank/remittance.ts` /remittance/send adds a server-only `recipient.boundUserId` (never from the body; the route schema strips it). `BankRemittanceService.send` pays exactly that user id; if its own resolution disagrees it fails 409 `APPROVAL_CHANGED` (new BankErrorCode) before any remittance row/transfer. The approval stays consumed; the user must start again. Mini App sends carry no binding, so are unchanged. Added replay gate `POST /remittance/send` in `REPLAY_GATES` (webApprovals.ts) so a consumed approval replays the original remittance (previously only /transfers did; replay returned 403 APPROVAL_USED).

Live (local stack, script live/r3.ts, API restarted):
| Check | Result | Evidence |
|---|---|---|
| (a) web send @bob_b -> approve -> execute | PASS | 200, recipientId 2 (Bob's bound id) |
| (b) bob_b remapped to Carol by SQL, resubmit | PASS | 409 APPROVAL_CHANGED, remittance count unchanged (33 -> 33), none to Carol; usernames restored (id 2 bob_b, id 3 carol_c) |
| (c) Mini App send | PASS | 200, recipientId 2 |
| (d) replay with same approval+key | PASS | 200, same remittance id |

Caveat: in (b) the earlier middleware re-check (bind) caught the remap first; the service-level mismatch check (the TOCTOU backstop between that check and execution) is code-reviewed and type-checked but not exercised live, since it needs a remap inside that millisecond window.

Convert "To" picker: `GET /accounts` (presentAccount in routes/bank/core.ts) now returns additive `selectable: boolean` (active, not system kind, label not remit:/escrow:/earn:). Live: `A USD main` and `A Euro` true; all remit:/escrow:/earn: false. System accounts still returned. Client (terminal Convert/AccountSelect) does not yet filter on it; presentation follow-up.

Builds: api-ts `bun run check` pass, `check:openapi` in sync, `check:mcp` exit 0 (informational list); `cd terminal && bun run build` green.
