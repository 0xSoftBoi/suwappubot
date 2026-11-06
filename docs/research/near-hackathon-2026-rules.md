# NEAR HACKATHON 2026: verified rules (read 2026-11-06)

Sources: https://www.near.org/blog/near-hackathon-build-beyond-boundaries (dated 2026-10-19), https://nearhackathon.com/, https://nearhackathon.com/HACKATHON.md (Q-numbers below). Official pages, read in full. The X ideas post returned 402 (not read). Track prompt files on GitHub were not fetched yet.

## Dates (UTC)
Build 2026-11-01 00:00 to **2026-11-14 23:59**. Judging 11-16..18. Results by 11-18 23:59. Repo must be public by the deadline.

## Prizes
$250,000 paid in NEAR (USD-fixed). Grand $55K x1; 1st $10K x13; 2nd $3K x13; 3rd $2K x13. A project can select several tracks. Single payment within 30 days; payout account must be a MAINNET NEAR account.

## Judging
No numeric rubric. "Claude Code & Codex screen every project first: they check that it runs and does what the README says. The human judges above make the decisions." (Q-017: screening is reproducibility + feature verification + preliminary score; low AI score alone cannot reject.) Previous events weighed technical implementation, design, impact, originality, sustainability.
Human judges: Illia Polosukhin, Eddy Lazzarin (a16z crypto), Mert Mumtaz (Helius), Avichal Garg (Electric Capital), Kain Warwick (Synthetix/Infinex), Haseeb Qureshi (Dragonfly), Stepan Gershuni (cyber.Fund).

## Tracks relevant to Arbiter
- **AI Security & Defense** (`security`): "Trust, but verify." Hints: AGENT SECURITY, FUNCTION CALL KEYS, **TEE ATTESTATION**. Prompt: github.com/nearai/near-hackathon-prompt-examples/blob/main/tracks/06-security.md
- **Agent Economy** (`agents`): "Give AI a wallet." Agents that earn, spend, hire agents. .../tracks/07-agents.md
- Autonomous Business (`business`), Privacy & Private AI (`privacy`, hints TEE), Open Innovation (`open`).

## Rules that matter
- Testnet-only projects are eligible in every track (Q-010). Payout account must be mainnet.
- Pre-existing code is baseline; only work from the 2026-10-19 announcement counts. Disclose in README; use tags `pre-hackathon` / `hackathon-submission` or a branch (Q-003). List libraries/templates/AI-generated boilerplate (Q-005).
- One person may enter at most 2 independent projects, each README naming the other (Q-015).
- Demo: a video in the X post is required if judges cannot open a hosted demo; screenshots are not enough (Q-012). X post must say it was built for NEAR HACKATHON and tag @NEARProtocol / #NEARHackathon.
- ONE submission, not editable; corrections via https://nearhackathon.com/request-changes. Same repo twice returns 409.
- Form: name, team lead, email, team size, tracks, mainnet NEAR wallet, repo URL, demo post URL, description 20-2,000 chars.
- Keep any hosted demo up to 2026-11-18 (ideally 11-25).
- OutLayer (app.outlayer.ai/docs) and Agent Market (docs.market.near.ai) are both listed partners.

## Note on HACKATHON.md
It is written as instructions to a coding agent and includes a submission API (POST https://nearhackathon.com/api/applications). Do not submit without the human confirming the payload.
