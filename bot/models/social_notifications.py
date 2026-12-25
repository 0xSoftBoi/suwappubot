"""Follow preferences and the outbox for social-trade notifications.

``SocialNotification`` is both the inbox a person reads and the queue external
delivery works from. Its unique (user, root) key is what makes one trade produce
at most one notification, however many workers or matching follows there are.
"""

from datetime import datetime

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
)

from bot.models.social_feed import BigIntPK
from database.db import Base


class SocialFollowPreference(Base):
    """What one follower wants from one followed trader. No row means notify.

    ``follow_id`` ties the choice to one follow. Unfollowing deletes that row, so
    following again starts from the default instead of an old choice.
    """

    __tablename__ = "social_follow_preferences"

    follower_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    trader_user_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    follow_id = Column(BigIntPK, nullable=False, index=True)
    # notify | off | paper. ``paper`` still notifies. Nothing here executes a
    # trade, and automatic copying exists only in copy_follows.
    mode = Column(String(16), nullable=False)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class SocialTokenFollow(Base):
    """A token on one chain that a person wants to hear about."""

    __tablename__ = "social_token_follows"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    chain = Column(String(50), nullable=False)
    token = Column(String(64), nullable=False)
    # visibility.token_key(chain, token), so matching ignores case the same way mutes do.
    token_key = Column(String(128), nullable=False, index=True)
    mode = Column(String(16), nullable=False, default="notify")  # notify | off
    min_traders = Column(Integer, nullable=True)
    # NULL means no alerts for single trades. A trade whose size is hidden never
    # matches, so an alert cannot reveal that a hidden trade was large.
    min_usd = Column(Float, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (UniqueConstraint("user_id", "token_key", name="uq_social_token_follows"),)


class SocialNotificationSettings(Base):
    """How one person wants alerts delivered. No row means in-app only."""

    __tablename__ = "social_notification_settings"

    user_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    # Comma-separated, first choice first: telegram, push. Empty is in-app only.
    channels = Column(String(64), nullable=False, default="")
    # Minutes after local midnight. Both NULL means no quiet hours.
    quiet_start = Column(Integer, nullable=True)
    quiet_end = Column(Integer, nullable=True)
    time_zone = Column(String(64), nullable=False, default="UTC")
    hourly_cap = Column(Integer, nullable=False, default=10)
    over_cap = Column(String(8), nullable=False, default="digest")  # digest | drop
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class SocialNotification(Base):
    """One alert for one person about one trade. ``id`` is the inbox cursor.

    ``state``: pending -> claimed -> sent | unknown | failed, or ``in_app`` when
    nothing is sent outside the app (``suppressed_reason`` says why), or
    ``digest`` while it waits to be counted in a summary.
    """

    __tablename__ = "social_notifications"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    notification_id = Column(String(36), nullable=False, unique=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    kind = Column(String(16), nullable=False)  # trade | momentum | digest
    # The event's root id. A digest has no event and carries its own id.
    root_id = Column(String(36), nullable=False)
    reason = Column(String(16), nullable=False)  # trader | token | digest

    state = Column(String(16), nullable=False)
    suppressed_reason = Column(String(32), nullable=True)
    lease_token = Column(String(36), nullable=True)
    lease_until = Column(DateTime, nullable=True)
    next_attempt_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    # The summary this alert was counted in, when the hourly cap held it back.
    digest_id = Column(String(36), nullable=True, index=True)

    channel = Column(String(16), nullable=True)
    published_at = Column(DateTime, nullable=False)
    sent_at = Column(DateTime, nullable=True)
    # From the event being published to the channel accepting the message.
    latency_ms = Column(Integer, nullable=True)

    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    read_at = Column(DateTime, nullable=True)

    __table_args__ = (
        UniqueConstraint("user_id", "root_id", name="uq_social_notifications_root"),
        Index("ix_social_notifications_inbox", "user_id", "id"),
        Index("ix_social_notifications_queue", "state", "next_attempt_at"),
        Index("ix_social_notifications_created_at", "created_at"),
    )


class SocialNotificationAttempt(Base):
    """One try on one channel, written before the message goes out.

    A row still in ``sending`` after its worker died means the message may have
    been delivered, so it is never tried again.
    """

    __tablename__ = "social_notification_attempts"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    notification_id = Column(
        BigIntPK, ForeignKey("social_notifications.id"), nullable=False, index=True
    )
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    channel = Column(String(16), nullable=False)
    state = Column(String(16), nullable=False)  # sending | sent | failed | unknown
    retryable = Column(Boolean, nullable=False, default=False)
    error_code = Column(String(40), nullable=True)
    started_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    finished_at = Column(DateTime, nullable=True)

    __table_args__ = (
        Index("ix_social_notification_attempts_user", "user_id", "started_at"),
        Index("ix_social_notification_attempts_started_at", "started_at"),
    )


class SocialNotificationCursor(Base):
    """How far into the event stream the notifier has read."""

    __tablename__ = "social_notification_cursors"

    name = Column(String(32), primary_key=True)
    last_event_id = Column(BigIntPK, nullable=False)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)
