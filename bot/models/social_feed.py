"""Social trading feed: consent and the canonical, append-only event stream.

``SocialTradeEvent`` is what the feed, profiles, notifications and token rooms
read. None of them query ``swap_transactions`` directly.

Two rules hold everywhere:

* A trade is written here only while its owner has switched sharing on
  (``SocialPreference.share_trades``, off by default). A private trade has no
  row, so no reader bug can expose one.
* Rows are never updated or deleted by the application. A change of fact is a
  new row pointing at the same ``root_id`` with a higher ``revision``.
"""

from datetime import datetime

from sqlalchemy import (
    BigInteger,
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

from database.db import Base

# SQLite only auto-increments a plain INTEGER primary key.
BigIntPK = BigInteger().with_variant(Integer, "sqlite")


class SocialPreference(Base):
    """What one person has agreed to publish. No row means nothing is shared."""

    __tablename__ = "social_preferences"

    user_id = Column(Integer, ForeignKey("users.id"), primary_key=True)
    share_trades = Column(Boolean, nullable=False, default=False)
    show_amounts = Column(Boolean, nullable=False, default=False)
    # Chosen for the feed. TraderProfile.display_name is not used because it is
    # filled from the Telegram username or an OAuth name without asking.
    public_name = Column(String(30), nullable=True)
    # Goes up each time sharing is switched on. Events carry the epoch they were
    # published under, so switching off and on again never brings old trades back.
    share_epoch = Column(Integer, nullable=False, default=0)
    share_trades_since = Column(DateTime, nullable=True)
    # A web wallet's swap is recorded when the client reports it, up to a quote's
    # lifetime after it was signed, so consent for those starts a little later.
    share_web_trades_since = Column(DateTime, nullable=True)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)


class SocialTradeEvent(Base):
    """One immutable social event. ``id`` is the stream cursor."""

    __tablename__ = "social_trade_events"

    # Commit-ordered: every writer holds the stream lock (see publisher.py), so a
    # reader that has seen id N can never later find a new row below N.
    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    event_id = Column(String(36), nullable=False, unique=True)
    idempotency_key = Column(String(160), nullable=False, unique=True)

    event_type = Column(String(32), nullable=False)
    root_id = Column(String(36), nullable=False, index=True)
    revision = Column(Integer, nullable=False, default=0)

    # NULL for events that describe the market rather than one person.
    actor_user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    related_user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    share_epoch = Column(Integer, nullable=True)
    # Set only if the copied trader was sharing when they made the original trade.
    related_epoch = Column(Integer, nullable=True)

    # Internal attribution only; never serialized.
    source_swap_id = Column(Integer, ForeignKey("swap_transactions.id"), nullable=True, index=True)

    side = Column(String(8), nullable=True)  # buy | sell | swap
    token = Column(String(64), nullable=True)
    chain = Column(String(50), nullable=True)
    from_token = Column(String(64), nullable=True)
    to_token = Column(String(64), nullable=True)
    from_chain = Column(String(50), nullable=True)
    to_chain = Column(String(50), nullable=True)
    # Written only when the trader shows amounts. NULL means "not shared or not
    # known", never zero.
    amount_usd = Column(Float, nullable=True)
    received_usd = Column(Float, nullable=True)
    trader_count = Column(Integer, nullable=True)

    occurred_at = Column(DateTime, nullable=False)
    published_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (
        Index("ix_social_trade_events_published_at", "published_at"),
        Index("ix_social_trade_events_actor_id", "actor_user_id", "id"),
        Index("ix_social_trade_events_type_occurred", "event_type", "occurred_at"),
        Index("ix_social_trade_events_token_occurred", "chain", "token", "occurred_at"),
    )


class SocialFollow(Base):
    """Following a trader on the feed. It carries no permission to trade.

    Kept apart from ``CopyFollow`` on purpose: that row holds copy settings and
    limits, and following someone must never create or change them.
    """

    __tablename__ = "social_follows"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    follower_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    trader_user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("follower_id", "trader_user_id", name="uq_social_follows"),)


class SocialSignal(Base):
    """Something one viewer asked to see less of. Private to that viewer."""

    __tablename__ = "social_signals"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    viewer_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    kind = Column(String(16), nullable=False)  # mute_trader | mute_token | not_interested
    # A user id, a "chain:token" key or an event root id, depending on ``kind``.
    target = Column(String(128), nullable=False)
    # What the viewer muted, as they saw it, so it can be listed and undone.
    label = Column(String(80), nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (
        UniqueConstraint("viewer_id", "kind", "target", name="uq_social_signals_target"),
    )
