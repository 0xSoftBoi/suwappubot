"""Launch gates for comments and live video.

A feature is on only if its setting asks for it and the newest record of every
gate below says passed. Adding a gate here switches the feature off again until
somebody records it. The wording is explained in docs/architecture/SOCIAL_SAFETY.md.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from sqlalchemy import func
from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.models.social_safety import SocialGateRecord
from bot.services.social_feed.serialize import iso

Feature = Literal["comments", "live"]
FEATURES: tuple[Feature, ...] = ("comments", "live")


@dataclass(frozen=True)
class Gate:
    key: str
    title: str
    needs: str
    features: tuple[Feature, ...] = FEATURES


GATES = (
    Gate(
        "rules_published",
        "Rules published",
        "The content rules are public and shown before a first post.",
    ),
    Gate(
        "automated_detection",
        "Automated detection",
        "Spam, scam links, slurs and wallet addresses are caught before anyone sees them, "
        "with a measured miss rate.",
    ),
    Gate(
        "human_review_coverage",
        "Human review coverage",
        "Named people cover the review queue for every hour the feature is open, "
        "with a target time per severity.",
    ),
    Gate(
        "kill_switch",
        "Kill switch",
        "One operator action stops the feature everywhere within a minute, and it was tried.",
    ),
    Gate(
        "broadcast_delay",
        "Broadcast delay",
        "Live video runs behind a delay long enough for a reviewer to cut it.",
        ("live",),
    ),
    Gate(
        "age_and_geography",
        "Age and geography",
        "Counsel approved who may take part and where, and the product enforces it.",
    ),
    Gate(
        "evidence_retention",
        "Evidence retention",
        "Counsel approved how long reports and content are kept, and who can read them.",
    ),
    Gate(
        "incident_runbooks",
        "Incident runbooks",
        "Runbooks exist for abusive content, manipulation and a threat to somebody's safety.",
    ),
    Gate(
        "incident_drill",
        "Incident drill",
        "The runbooks were followed end to end on this feature, with times written down.",
    ),
    Gate(
        "legal_review",
        "Legal review",
        "Counsel answered the open questions that apply to this feature.",
    ),
)


def gates_for(feature: str) -> list[Gate]:
    return [gate for gate in GATES if feature in gate.features]


def _latest(session: Session) -> dict[tuple[str, str], SocialGateRecord]:
    newest = session.query(func.max(SocialGateRecord.id)).group_by(
        SocialGateRecord.feature, SocialGateRecord.gate
    )
    rows = session.query(SocialGateRecord).filter(SocialGateRecord.id.in_(newest))
    return {(row.feature, row.gate): row for row in rows}


def requested(feature: str) -> bool:
    return bool(
        settings.SOCIAL_COMMENTS_ENABLED if feature == "comments" else settings.SOCIAL_LIVE_ENABLED
    )


def enabled_features(session: Session) -> dict[str, bool]:
    """What is really on. Every entry point of a gated feature must ask this."""
    asked = {feature: requested(feature) for feature in FEATURES}
    if not settings.SOCIAL_FEED_ENABLED or not any(asked.values()):
        return dict.fromkeys(FEATURES, False)
    latest = _latest(session)
    return {
        feature: asked[feature]
        and all(
            (row := latest.get((feature, gate.key))) is not None and row.passed
            for gate in gates_for(feature)
        )
        for feature in FEATURES
    }


def gate_status(session: Session) -> dict:
    latest = _latest(session)
    enabled = enabled_features(session)
    out = {}
    for feature in FEATURES:
        items = []
        for gate in gates_for(feature):
            row = latest.get((feature, gate.key))
            items.append(
                {
                    "gate": gate.key,
                    "title": gate.title,
                    "needs": gate.needs,
                    "passed": bool(row and row.passed),
                    "recordedBy": row.actor if row else None,
                    "recordedAt": iso(row.created_at) if row else None,
                    "evidenceUrl": row.evidence_url if row else None,
                    "note": row.note if row else None,
                }
            )
        out[feature] = {
            "requested": requested(feature),
            "enabled": enabled[feature],
            "gates": items,
        }
    return out
