# Changelog

Notable changes to Suwappu, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
History before this file was introduced is tracked in git and merged PRs.

## [Unreleased]

### Added
- Copy trading in the terminal: follow, edit, pause and stop, with per-trade, daily,
  total, loss and slippage limits. Starting or enlarging automatic copying is behind
  `TERMINAL_COPY_TRADING_ENABLED` (off by default).
- Engineering-foundation parity pass (inspired by domain-neutral foundation repos,
  adapted first-principles to this stack):
  - Root governance docs: `ARCHITECTURE.md`, `CONVENTIONS.md`, `AGENTS.md`,
    `SUPPORT.md`, `CODE_OF_CONDUCT.md`, this changelog.
  - `.env.schema` — generated environment contract derived from
    `bot/config/settings.py` and `api-ts/src/config/EnvService.ts`, with drift gate
    (`scripts/check_env_schema.py`).
  - `capabilities.yaml` — manifest of optional providers and how to verify each.
  - `scripts/doctor.py` — toolchain/env/capability probe (never prints secret values).
  - OpenAPI drift gate for the agent API (`bun run openapi:check` in `api-ts/`).
  - CodeQL static analysis workflow (Python + JS/TS).

### Changed
- CI: `black --check` is now a blocking gate (flake8 remains advisory by choice).
- CI: dependency security now blocks on vulnerabilities in the locked Python graph,
  every Bun workspace lock, and the webapp npm lock instead of auditing runner state
  or swallowing audit failures.
- Dependabot now covers the extension and MCP server package roots.
- `scripts/verify.sh` gains an env-contract lane.
