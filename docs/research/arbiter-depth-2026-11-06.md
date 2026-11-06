# Arbiter depth research (2026-11-06)

Primary-source pass by a researcher subagent. Items marked UNVERIFIED were only found secondhand.

## Recommendation
Do not pivot. Do not make "Arbiter Pay for x402" the headline: x402 has shipped native escrow and refund schemes, which was the kill risk named in `arbiter-improve-or-pivot.md`. Build Arbiter as an **attested evaluator that plugs into ERC-8183 and x402 auth-capture**, with a **public rubric registry and verdict feed**. Judge Protocol already holds the non-TEE version of this slot on Arc mainnet. Our edge is the TEE attestation, and it is thin.

## 1. Prior UNVERIFIED items
- **x402 native escrow/refunds: SHIPPED.** `specs/schemes/` in x402-foundation/x402 lists `auth-capture`, `batch-settlement`, `exact`, `upto` (https://github.com/x402-foundation/x402/tree/main/specs/schemes). The EVM auth-capture spec supports authorize, capture, void, refund, and payer `reclaim` after the capture deadline. It has **no built-in evaluator**; `"custom"` mode lets an operator contract impose arbitration, `"policy"` mode is reserved/unimplemented. Refunds exist, "who decides" is open: that is Arbiter's slot. PR #1425 merge date (2026-05-13) is UNVERIFIED. No "deferred" scheme found in the repo.
- **ERC-8183: still Draft** (created 2026-02-25, https://eips.ethereum.org/EIPS/eip-8183). `createJob(provider, evaluator, expiredAt, description, hook)`, `fund`, `submit(jobId, bytes32 deliverable, optParams)`, `complete`, `reject`, `claimRefund` (permissionless after expiry). One evaluator per job, EOA or contract. Prose spec and reference code disagree on `fund`/`setProvider` signatures.
- **ERC-8004 Validation Registry** (Draft, https://eips.ethereum.org/EIPS/eip-8004): `validationRequest` / `validationResponse(requestHash, uint8 0-100, responseURI, responseHash, tag)`. Names TEE oracles as validators but does not verify attestations. A natural place to *publish* Arbiter verdicts; a NEAR enclave would need an EVM relayer key.
- **x402 volume:** no primary Coinbase real-vs-artificial breakdown. Visa/Artemis (data to 2026-04-21): ~$19M adjusted, ~4,000 wallets = ~90% of it. "~50% artificial, ~$28k/day real" is March 2026 reporting (Forkast citing Artemis). Demand is real but small and concentrated.

## 2. Verification primitives (value x 2-4 week feasibility)
1. **Deliverable commitment checks** (hash, JSON schema, contains, length, status, latency). Very feasible; ERC-8183 `submit` already carries a `bytes32 deliverable`.
2. **On-chain state predicates** (NEAR first, EVM via 2-3 RPC quorum). ~1 week.
3. **Multi-source quorum** (k-of-n independent endpoints). Cheap hardening against GitHub 404 / rate-limit weaknesses.
4. **CI/test attestation** (check-run conclusion + commit SHA; buyer pins workflow file hash). The honest upgrade over "PR merged"; still gameable if buyer controls the repo.
5. **Pinned-model LLM judge in a TEE** (NEAR AI Cloud, Phala; EigenAI determinism UNVERIFIED). Attestation proves hardware/software state, not correctness; prompt injection from evidence. Prefer LLM only to *author* a rubric compiled into deterministic checks.
6. **TLSNotary/zkTLS.** Large dependency; skip, or consume their proofs as input later.

## 3. Competitors and the real gap
- **Judge Protocol** (https://github.com/vijaygopalbalasa/judge-protocol): deterministic ERC-8183 evaluator, EIP-712 signed verdicts, six checkers, in-browser verifier; live on Arc mainnet since 2026-09-28. Signer allowlist, no TEE. 0 stars.
- Virtuals ACP evaluators (UNVERIFIED), x402 auth-capture (escrow, no arbiter), x402escrow/x402r/Boson (rails, not verdicts), UMA/Kleros (slow dispute systems), Reclaim/Opacity/TLSNotary (data proofs, inputs not verdicts).
- **Gap, stated skeptically:** the verdict-to-payment slot is occupied on a signature trust model. The only differentiator is hash-pinned verifier code whose fetch ran in a TDX enclave. Real but narrow; **no evidence any buyer has asked for TEE specifically.**

## 4. What makes the page feel deep
1. Run it yourself in the browser: author a rubric, point at a real URL, get a live signed verdict.
2. Public verdict feed with per-row verification (rubric hash, evidence hash, attestation, tx, re-verify).
3. Versioned, hash-pinned rubric registry with "used by N jobs" and a one-line SDK call.
4. Honest threat-model page (what is not proven; what happens if the enclave goes silent).
5. Copy-paste integration: ERC-8183 `createJob(evaluator=...)` next to the NEAR call.

## Ranked directions
1. Attested evaluator for ERC-8183 and x402 auth-capture `custom` operators (deliverable checks, on-chain predicates, quorum).
2. Public rubric registry + verdict feed with re-verify.
3. ERC-8004 Validation Registry publisher (reputation from attested outcomes; long-term moat, not demand-gated).

## Build first
A browser playground on `/arbiter`: pick a template (HTTP/JSON schema, hash match, on-chain state), paste a URL, get a live enclave verdict with attestation, verify link and a public feed. Uses the existing v3 HTTP/JSON rubric; no new contracts. Cheapest way to learn whether anyone cares.

## Kill criterion
If 4 weeks after the playground ships there are fewer than ~20 unsolicited external runs **and** zero external parties wiring Arbiter in as evaluator/custom operator, stop treating it as a product and keep it as a feature of the agent control plane (policy gate + audit chain). No mainnet spend or audit before one external counterparty commits.

## Unverified / unresearched
Coinbase primary x402 volume; PR #1425 date; Virtuals ACP docs; Kleros, UMA, Nevermined, Skyfire, Catena, Olas; EigenAI determinism; Judge Protocol usage; cheap NEAR-enclave to EVM-registry writes.

## Sources
- https://eips.ethereum.org/EIPS/eip-8183
- https://eips.ethereum.org/EIPS/eip-8004
- https://github.com/x402-foundation/x402/tree/main/specs/schemes
- https://github.com/x402-foundation/x402/blob/main/specs/schemes/auth-capture/scheme_auth_capture_evm.md
- https://github.com/vijaygopalbalasa/judge-protocol
- https://thedefiant.io/news/infrastructure/visa-s-sheffield-pegs-adjusted-x402-volume-at-19m
- https://forkast.news/half-of-x402s-transaction-volume-is-artificial-the-infrastructure-layer-keeps-building-anyway/
- https://docs.near.ai/cloud/verification
- https://docs.phala.com/phala-cloud/confidential-ai/confidential-gpu/deploy-and-verify
- https://research.marlin.org/t/building-trustless-ai-agent-infrastructure-with-erc-8004-and-marlins-oyster-tees/130
