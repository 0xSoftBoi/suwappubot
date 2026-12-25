"""Social feed safety: blocks, reports, moderation, the kill switch and launch gates.

Three tables are evidence: ``social_reports``, ``social_moderation_actions`` and
``social_gate_records``. The application never changes a row in them, and on
Postgres a trigger refuses to. What can change (a report's status, whether a
suspension is still on) lives in its own table, and every such change also writes
a ``SocialModerationAction``.
"""

from datetime import datetime

from sqlalchemy import (
    DDL,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    event,
)

from bot.models.social_feed import BigIntPK
from database.db import Base


class SocialBlock(Base):
    """One person blocked another. It hides both from each other, silently."""

    __tablename__ = "social_blocks"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    blocker_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    blocked_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    # The name as the blocker could see it, so the list never follows a rename.
    label = Column(String(80), nullable=False)
    # Whether each side had the other's cards when the block was made. If so, their
    # open clients are told to drop them, as when a trader stops sharing.
    notify_blocker = Column(Boolean, nullable=False, default=False)
    notify_blocked = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("blocker_id", "blocked_id", name="uq_social_blocks_pair"),)


class SocialPublicName(Base):
    """Who holds a feed name. The key is the name with look-alike letters folded."""

    __tablename__ = "social_public_names"

    name_key = Column(String(120), primary_key=True)
    # NULL means a moderator took the name away and nobody may use it.
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True, unique=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)


class SocialReport(Base):
    """One report and the evidence as it was at that moment. Never changed."""

    __tablename__ = "social_reports"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    report_id = Column(String(36), nullable=False, unique=True)
    reporter_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    target_type = Column(String(8), nullable=False)  # event | trader
    # NULL for a card that describes the market and not a person.
    target_user_id = Column(Integer, ForeignKey("users.id"), nullable=True, index=True)
    target_root_id = Column(String(36), nullable=True, index=True)
    reason = Column(String(32), nullable=False)
    details = Column(String(1000), nullable=True)
    # The exact text that was hashed, so the hash can be checked byte for byte.
    evidence = Column(Text, nullable=False)
    evidence_sha256 = Column(String(64), nullable=False)
    # Whether this one may lower the target's rank. Fixed at report time, so a new
    # account cannot age into counting.
    affects_reach = Column(Boolean, nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (Index("ix_social_reports_reporter_created", "reporter_id", "created_at"),)


class SocialReportState(Base):
    """Where a report stands. A cache of its action rows, for filtering and locking."""

    __tablename__ = "social_report_states"

    report_id = Column(String(36), ForeignKey("social_reports.report_id"), primary_key=True)
    status = Column(String(16), nullable=False)  # open | in_review | escalated | resolved
    severity = Column(Integer, nullable=False)  # 1 low to 4 critical
    owner = Column(String(60), nullable=True)
    resolution = Column(String(32), nullable=True)
    # Reporter, target and reason while the report is open, then NULL. The unique
    # constraint is what limits a person to one open report of each kind.
    open_key = Column(String(120), nullable=True, unique=True)
    created_at = Column(DateTime, nullable=False)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (Index("ix_social_report_states_queue", "status", "severity", "created_at"),)


class SocialModerationAction(Base):
    """The audit log. One row for everything an operator did."""

    __tablename__ = "social_moderation_actions"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    actor = Column(String(60), nullable=False)
    action = Column(String(32), nullable=False)
    target_type = Column(String(16), nullable=False)  # report | event | trader | switch | gate
    target_key = Column(String(80), nullable=False)
    report_id = Column(String(36), nullable=True, index=True)
    reason = Column(String(1000), nullable=False)
    before = Column(Text, nullable=True)  # JSON
    after = Column(Text, nullable=True)  # JSON
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (
        Index("ix_social_moderation_actions_target", "target_type", "target_key", "id"),
    )


class SocialSuspension(Base):
    """A period in which a trader is kept off the feed.

    Kept after it ends: trades started before the end are never published later.
    """

    __tablename__ = "social_suspensions"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    started_at = Column(DateTime, nullable=False)
    expires_at = Column(DateTime, nullable=True)
    ended_at = Column(DateTime, nullable=True)

    __table_args__ = (
        Index(
            "uq_social_suspensions_current",
            "user_id",
            unique=True,
            postgresql_where=ended_at.is_(None),
            sqlite_where=ended_at.is_(None),
        ),
    )


class SocialHiddenEvent(Base):
    """A card an operator took off the feed, with its corrections."""

    __tablename__ = "social_hidden_events"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    root_id = Column(String(36), nullable=False, index=True)
    hidden_at = Column(DateTime, nullable=False)
    lifted_at = Column(DateTime, nullable=True)

    __table_args__ = (
        Index(
            "uq_social_hidden_events_current",
            "root_id",
            unique=True,
            postgresql_where=lifted_at.is_(None),
            sqlite_where=lifted_at.is_(None),
        ),
    )


class SocialSwitch(Base):
    """The operator kill switch. One row; no row means everything runs."""

    __tablename__ = "social_switches"

    key = Column(String(16), primary_key=True)
    mode = Column(String(16), nullable=False)  # on | read_only | off
    publishing_paused = Column(Boolean, nullable=False, default=False)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow)


class SocialGateRecord(Base):
    """One decision that a launch gate passed or stopped passing. The newest counts."""

    __tablename__ = "social_gate_records"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    feature = Column(String(16), nullable=False)  # comments | live
    gate = Column(String(40), nullable=False)
    passed = Column(Boolean, nullable=False)
    actor = Column(String(60), nullable=False)
    evidence_url = Column(String(500), nullable=True)
    note = Column(String(1000), nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (Index("ix_social_gate_records_latest", "feature", "gate", "id"),)


_REFUSE_CHANGE = DDL("""
    CREATE OR REPLACE FUNCTION social_refuse_change() RETURNS trigger AS $$
    BEGIN
        RAISE EXCEPTION 'this table is append-only';
    END;
    $$ LANGUAGE plpgsql
    """)

for _model in (SocialReport, SocialModerationAction, SocialGateRecord):
    _table = _model.__table__
    event.listen(_table, "after_create", _REFUSE_CHANGE.execute_if(dialect="postgresql"))
    event.listen(
        _table,
        "after_create",
        DDL(
            f"CREATE TRIGGER {_table.name}_append_only "
            f"BEFORE UPDATE OR DELETE OR TRUNCATE ON {_table.name} "
            "FOR EACH STATEMENT EXECUTE FUNCTION social_refuse_change()"
        ).execute_if(dialect="postgresql"),
    )
