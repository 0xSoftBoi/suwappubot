# Contracts and fees reference

Deployed addresses and the bot's fee and referral constants in one place. Machine-readable
twin: [`contracts.json`](contracts.json). `scripts/check_contracts_ref.py` (run by
`bash scripts/verify.sh docs`) fails when the constants, `contracts/DEPLOYMENTS.md` or this
page disagree.

**The SUWP protocol contracts are recorded on Base Sepolia testnet only.**
`contracts/DEPLOYMENTS.md` records no mainnet deployment. Contracts whose address is
supplied by configuration (`SUWAPPU_MEMBERSHIP_CONTRACT`, `SUWAPPU_POSITION_CARDS_CONTRACT`)
are not covered here.

## Base Sepolia (chain ID 84532)

| Contract | Address |
|---|---|
| SUWP | [`0x0b96a41a2a4c9b50097049d24f43848be3A892e8`](https://sepolia.basescan.org/address/0x0b96a41a2a4c9b50097049d24f43848be3A892e8) |
| SuwppuStaking | [`0xFA1142C788b6BC09CD16490dFEdAcEAFC505bA17`](https://sepolia.basescan.org/address/0xFA1142C788b6BC09CD16490dFEdAcEAFC505bA17) |
| SuwppuBonds | [`0x9aCCf607AF27327B4940827a5c389F109847562D`](https://sepolia.basescan.org/address/0x9aCCf607AF27327B4940827a5c389F109847562D) |
| Superfluid GDA pool | [`0x924c4FA120d647B432D1E9F6e9632c2f4CEDfCFf`](https://sepolia.basescan.org/address/0x924c4FA120d647B432D1E9F6e9632c2f4CEDfCFf) |

Deployer and owner: `0xfbe006d9364Cc59EcAaC0721552014f76354AadB` (testnet key).

**Verification status**

- Last on-chain check: 2026-08-30, block 46,164,700, through Blockscout. It covered that the
  four addresses hold code and came from the deployer. It has not been repeated since.
- Matching source is not published on the explorer for the three Suwappu contracts.
- **The deployed Staking and Bonds contracts are older than the source on `main`.** They were
  deployed from commit `9f4bd65c`; both files changed in later audit passes the same day
  (`ab8c57f9`, `35cceb2b`, `fd4da95a`). Do not read the current source as a description of
  these addresses. They need a redeploy before any further testing that relies on it.

Third-party contracts they use: USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (Circle
test token), USDCx `0xC821107bE6E8eD189F3fe05AD06C496243b53B55` (Superfluid), GDAv1Forwarder
`0x6DA13Bde224A05a288748d857b9e7DDEffd1dE08` (Superfluid).

Superseded addresses: [`contracts/DEPLOYMENTS.md`](../../contracts/DEPLOYMENTS.md).
Mainnet gate: [`contracts/MAINNET_READINESS.md`](../../contracts/MAINNET_READINESS.md).

## Bot swap fees

From `bot/services/fee_service.py`. The agent API prices its routes separately: see
[`gitbook/billing/pricing.md`](../../gitbook/billing/pricing.md).

| Tier | Fee |
|---|---|
| Free | 1.0% (100 bps) |
| Pro | 0.5% (50 bps) |
| Premium | 0.3% (30 bps) |
| Enterprise | 0.1% (10 bps) |

Discounts apply in this order: points (at most 60% of the tier rate, never below 10 bps), then
position cards (a share of the remaining rate, read from the card contract), then the referee
rebate. The result never drops below 2 bps. Swaps run from $1 to $100,000.

## Referral commissions

From `bot/services/referral_service.py`.

- **Swaps:** 30% of the swap fee; 40% for elite referrers.
- **Perps:** a share of the builder fee, by the referee's 14-day volume: 20% below $10k, 30%
  from $10k, 40% from $50k, 55% from $250k, 80% from $1M.
- **Milestones:** $5, $15, $40, $125 and $300 at 5, 10, 20, 50 and 100 verified referrals.
