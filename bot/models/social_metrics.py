"""Usage events for the social feed, and the state of its alerts and jobs.

``SocialMetricEvent`` holds what a card was used for, never who used it or what
they traded. There is no user id, wallet, transaction hash, amount, balance or
free text in it, and no column that could hold one. See
docs/architecture/SOCIAL_METRICS.md for what the pseudonymous key does and does
not protect against.
"""

from datetime import datetime

from sqlalchemy import Boolean, Column, DateTime, Index, Integer, String

from database.db import Base


class SocialMetricEvent(Base):
    """One thing one viewer did with one card, at most once per dedupe window."""

    __tablename__ = "social_metric_events"

    # A hash of viewer key, name, card and time window. It is the primary key so
    # that a repeated batch is a no-op, and so that there is no counter giving
    # away the order rows arrived in.
    dedupe_key = Column(String(32), primary_key=True)
    name = Column(String(24), nullable=False)
    # Rounded down to the hour. An exact time could be matched to a trade.
    hour = Column(DateTime, nullable=False)

    # HMAC of the user id under a secret, changed every 30 days.
    viewer_key = Column(String(32), nullable=False)
    viewer_cohort = Column(String(10), nullable=False)  # new | returning
    copy_mode = Column(String(8), nullable=False)  # none | notify | paper | auto

    feed = Column(String(16), nullable=False)
    position = Column(Integer, nullable=True)
    root_id = Column(String(36), nullable=True)
    # Copied from the event by the server, never taken from the client.
    chain = Column(String(50), nullable=True)

    reason = Column(String(20), nullable=True)
    impact = Column(String(12), nullable=True)
    # "<experiment>:<variant>" while a ranking experiment runs.
    variant = Column(String(64), nullable=True)
    # How many real events this row stands for when impressions are sampled.
    weight = Column(Integer, nullable=False, default=1)

    __table_args__ = (
        Index("ix_social_metric_events_hour_name", "hour", "name"),
        Index("ix_social_metric_events_viewer_hour", "viewer_key", "hour"),
    )


class SocialMetricState(Base):
    """Whether an alert is firing, an experiment is rolled back, or a job has run.

    Kept in the database so that two workers agree on it and a restart neither
    repeats a message nor puts a rolled-back experiment live again.
    """

    __tablename__ = "social_metric_states"

    key = Column(String(80), primary_key=True)
    active = Column(Boolean, nullable=False, default=False)
    since = Column(DateTime, nullable=False, default=datetime.utcnow)
    checked_at = Column(DateTime, nullable=True)
    # What the admins were last told, and when.
    notified_active = Column(Boolean, nullable=False, default=False)
    notified_at = Column(DateTime, nullable=True)
