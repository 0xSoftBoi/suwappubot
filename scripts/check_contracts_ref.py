#!/usr/bin/env python3
"""Drift gate for docs/reference/contracts.{json,md}.

Compares the documented fee and referral constants with bot/services/fee_service.py and
bot/services/referral_service.py, and the documented addresses with contracts/DEPLOYMENTS.md
and the markdown page. Constants are read from the AST, so nothing from bot/ is imported.
It does not touch the network: a pass says the repo agrees with itself, not that an address
is live. An on-chain check older than 90 days prints a warning and does not fail.
"""

import ast
import json
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REF_JSON = ROOT / "docs/reference/contracts.json"
REF_MD = ROOT / "docs/reference/contracts.md"
DEPLOYMENTS = ROOT / "contracts/DEPLOYMENTS.md"
STALE_DAYS = 90


def literal(node):
    """Literal value, also accepting Decimal("...") and Enum.MEMBER dict keys."""
    if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "Decimal":
        return float(literal(node.args[0]))
    if isinstance(node, ast.Attribute):
        return node.attr.lower()
    if isinstance(node, ast.Dict):
        return {literal(k): literal(v) for k, v in zip(node.keys, node.values)}
    if isinstance(node, (ast.List, ast.Tuple)):
        return [literal(e) for e in node.elts]
    return ast.literal_eval(node)


def constants(path: Path, names: set) -> dict:
    out = {}
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign):
            target = node.targets[0]
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            target = node.target
        else:
            continue
        if isinstance(target, ast.Name) and target.id in names:
            out[target.id] = literal(node.value)
    missing = names - out.keys()
    if missing:
        raise SystemExit(f"✗ {path.relative_to(ROOT)}: constants not found: {sorted(missing)}")
    return out


def main() -> int:
    ref = json.loads(REF_JSON.read_text())
    fee = constants(
        ROOT / "bot/services/fee_service.py",
        {
            "TIER_FEE_RATES",
            "ABSOLUTE_FLOOR",
            "MAX_POINTS_DISCOUNT_FRACTION",
            "MIN_SWAP_USD",
            "MAX_SWAP_USD",
            "REFERRAL_REWARD_PERCENTAGE",
        },
    )
    referral = constants(
        ROOT / "bot/services/referral_service.py", {"PERPS_TIERS", "MILESTONE_BONUSES"}
    )
    errors = []

    def check(label, documented, actual):
        if documented != actual:
            errors.append(f"{label}: documented {documented!r}, code has {actual!r}")

    fees, refs = ref["bot_swap_fees"], ref["referrals"]
    tiers = {tier: round(rate * 10000) for tier, rate in fee["TIER_FEE_RATES"].items()}
    check("tiers_bps", fees["tiers_bps"], tiers)
    # fee_service floors the post-points rate at the enterprise tier.
    check("floor_after_points_bps", fees["floor_after_points_bps"], tiers.get("enterprise"))
    check("absolute_floor_bps", fees["absolute_floor_bps"], round(fee["ABSOLUTE_FLOOR"] * 10000))
    check(
        "max_points_discount_fraction",
        fees["max_points_discount_fraction"],
        fee["MAX_POINTS_DISCOUNT_FRACTION"],
    )
    check("min_swap_usd", fees["min_swap_usd"], fee["MIN_SWAP_USD"])
    check("max_swap_usd", fees["max_swap_usd"], fee["MAX_SWAP_USD"])
    check(
        "swap_commission_fraction",
        refs["swap_commission_fraction"],
        fee["REFERRAL_REWARD_PERCENTAGE"] / 100,
    )
    check(
        "perps_tiers",
        [[t["min_volume_14d_usd"], t["fraction_of_builder_fee"]] for t in refs["perps_tiers"]],
        sorted(referral["PERPS_TIERS"]),
    )
    check(
        "milestone_bonuses_usd",
        {int(k): v for k, v in refs["milestone_bonuses_usd"].items()},
        referral["MILESTONE_BONUSES"],
    )

    page, deployments = REF_MD.read_text(), DEPLOYMENTS.read_text()
    for name, net in ref["networks"].items():
        addresses = {k: v["address"] for k, v in net["contracts"].items()} | net["external"]
        addresses["deployer"] = net["deployer"]
        for label, address in addresses.items():
            for path, text in ((REF_MD, page), (DEPLOYMENTS, deployments)):
                if address not in text:
                    errors.append(f"{name} {label} {address} missing from {path.relative_to(ROOT)}")
        checked = date.fromisoformat(net["last_onchain_check"]["date"])
        age = (date.today() - checked).days
        if age > STALE_DAYS:
            print(f"! {name}: last on-chain check was {checked} ({age} days ago)")

    if errors:
        print("Contracts reference drift:")
        for error in errors:
            print(f"  ✗ {error}")
        return 1
    print("✓ contracts reference matches the code and contracts/DEPLOYMENTS.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
