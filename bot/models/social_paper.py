"""Paper trading from the social feed, and the record of who acted on a card.

Nothing here can move money. A paper fill is a row in this file, and an intent
is a note that someone pressed a button. No execution route reads either.

All amounts are fixed point. ``social_paper_fills`` is append-only: a reset
closes the account and opens the next number, so past results stay readable.
"""

from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
    text,
)

from bot.models.social_feed import BigIntPK
from database.db import Base

Usd = Numeric(20, 6)
# Some tokens trade below a trillionth of a dollar, so both need many digits.
Units = Numeric(48, 18)
Price = Numeric(38, 18)


class SocialPaperAccount(Base):
    """One run of paper trading. A person has at most one that is open."""

    __tablename__ = "social_paper_accounts"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    number = Column(Integer, nullable=False)
    starting_usd = Column(Usd, nullable=False)
    cash_usd = Column(Usd, nullable=False)
    realized_pnl_usd = Column(Usd, nullable=False, default=0)
    opened_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    closed_at = Column(DateTime, nullable=True)

    __table_args__ = (
        UniqueConstraint("user_id", "number", name="uq_social_paper_accounts_number"),
        Index(
            "uq_social_paper_accounts_open",
            "user_id",
            unique=True,
            postgresql_where=text("closed_at IS NULL"),
            sqlite_where=text("closed_at IS NULL"),
        ),
    )


class SocialPaperPosition(Base):
    """What an account holds now. Average cost is ``cost_usd / units``."""

    __tablename__ = "social_paper_positions"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    account_id = Column(BigIntPK, ForeignKey("social_paper_accounts.id"), nullable=False)
    chain = Column(String(50), nullable=False)
    token = Column(String(64), nullable=False)
    # "chain:address", so a symbol and its address are one position.
    token_key = Column(String(128), nullable=False)
    units = Column(Units, nullable=False)
    cost_usd = Column(Usd, nullable=False)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow, onupdate=datetime.utcnow)

    __table_args__ = (
        UniqueConstraint("account_id", "token_key", name="uq_social_paper_positions_token"),
    )


class _PricedTrade:
    """The priced trade a person was shown, or that was filled."""

    # Root event of the card it came from. NULL when it did not come from a card.
    event_root_id = Column(String(36), nullable=True)
    side = Column(String(8), nullable=False)  # buy | sell
    chain = Column(String(50), nullable=False)
    token = Column(String(64), nullable=False)
    token_key = Column(String(128), nullable=False)

    units = Column(Units, nullable=False)
    # Everything spent on a buy, or received from a sell, after every cost.
    cash_usd = Column(Usd, nullable=False)
    fill_price_usd = Column(Price, nullable=False)

    market_price_usd = Column(Price, nullable=False)
    liquidity_usd = Column(Usd, nullable=False)
    price_source = Column(String(32), nullable=False)
    priced_at = Column(DateTime, nullable=False)

    fee_usd = Column(Usd, nullable=False)
    impact_usd = Column(Usd, nullable=False)
    # NULL means "not known, so not charged", never zero.
    network_fee_usd = Column(Usd, nullable=True)
    cost_basis = Column(String(8), nullable=False)  # quote | model
    quote_source = Column(String(32), nullable=True)

    # The token warnings on screen at the time: status, flags, checkedAt.
    risk = Column(JSON, nullable=False)


class SocialPaperPreview(_PricedTrade, Base):
    """A price shown to one person for a few seconds."""

    __tablename__ = "social_paper_previews"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    preview_id = Column(String(36), nullable=False, unique=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    account_id = Column(BigIntPK, ForeignKey("social_paper_accounts.id"), nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    expires_at = Column(DateTime, nullable=False)

    __table_args__ = (Index("ix_social_paper_previews_user_created", "user_id", "created_at"),)


class SocialPaperFill(_PricedTrade, Base):
    """One paper trade. Never updated or deleted."""

    __tablename__ = "social_paper_fills"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    fill_id = Column(String(36), nullable=False, unique=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    account_id = Column(BigIntPK, ForeignKey("social_paper_accounts.id"), nullable=False)
    idempotency_key = Column(String(80), nullable=False)
    # Not a foreign key, so old previews can be cleaned up.
    preview_id = Column(String(36), nullable=True, unique=True)
    source = Column(String(8), nullable=False)  # card | market | copy
    risk_acknowledged = Column(Boolean, nullable=False, default=False)
    # Set on a sell only.
    realized_pnl_usd = Column(Usd, nullable=True)
    cash_after_usd = Column(Usd, nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "idempotency_key", name="uq_social_paper_fills_key"),
        Index("ix_social_paper_fills_account_id", "account_id", "id"),
        Index("ix_social_paper_fills_event_root", "event_root_id"),
    )


class SocialTradeIntent(Base):
    """Someone pressed trade on a card. Attribution only.

    It holds no amount, slippage, limit or route, because it is not a permission
    and must never become one. Private to the viewer.
    """

    __tablename__ = "social_trade_intents"

    id = Column(BigIntPK, primary_key=True, autoincrement=True)
    intent_id = Column(String(36), nullable=False, unique=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    kind = Column(String(8), nullable=False)  # live | paper
    event_root_id = Column(String(36), nullable=False, index=True)
    chain = Column(String(50), nullable=False)
    token = Column(String(64), nullable=False)
    token_address = Column(String(64), nullable=True)
    risk = Column(JSON, nullable=False)
    eligible = Column(Boolean, nullable=False)
    reason_code = Column(String(32), nullable=True)
    # open | blocked | matched | expired. "matched" is a likely link, not proof.
    status = Column(String(8), nullable=False)
    matched_swap_id = Column(
        Integer, ForeignKey("swap_transactions.id"), nullable=True, unique=True
    )
    paper_fill_id = Column(String(36), nullable=True)
    matched_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    __table_args__ = (
        Index("ix_social_trade_intents_status_created", "status", "created_at"),
        Index("ix_social_trade_intents_user_created", "user_id", "created_at"),
    )
