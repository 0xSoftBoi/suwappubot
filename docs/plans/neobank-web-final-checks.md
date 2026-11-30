# Neobank web final checks (interim, in progress)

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

## Task 1: bound recipient id used at execution (R3 LOW)

State: code written, `bun run check` and `check:openapi` pass, `check:mcp` informational list (no failure). Live (a)-(d) NOT yet run; terminal build not yet run.

Design: middleware (after hash check on ORIGINAL body and successful consume) sets context `approvalBoundUserId` from `summary.binding` (`user:<id>`). `routes/bank/remittance.ts` /remittance/send adds server-only `recipient.boundUserId` (never read from the body). `BankRemittanceService.send` pays exactly that user id; if its own resolution disagrees it fails 409 `APPROVAL_CHANGED` (new BankErrorCode) before any remittance row or transfer; approval stays consumed (user must start again). Mini App sends have no binding so are unaffected; idempotent replay returns the prior remittance before this code runs.

Convert "To" picker: `GET /accounts` (presentAccount in routes/bank/core.ts) now returns additive `selectable: boolean` (active, not system kind, label not remit:/escrow:/earn:). System accounts are still returned.
