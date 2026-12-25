"""Total wallet value over time, behind the terminal's portfolio chart.

Separate from ``PortfolioSnapshot`` / ``portfolio_snapshots`` in advanced.py:
that table holds one string-dated row per day for bot/services/pnl.py and
cannot draw a 24h chart.
"""

from sqlalchemy import Column, DateTime, Float, ForeignKey, Index, Integer, Text

from database.db import Base


class PortfolioValueSnapshot(Base):
    """One user's total wallet value at one moment."""

    __tablename__ = "portfolio_value_snapshots"
    __table_args__ = (
        Index("ix_portfolio_value_snapshots_user_captured", "user_id", "captured_at"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    total_usd = Column(Float, nullable=False)
    # Comma-separated chains the user held something on. The snapshotter must
    # read all of them before it writes the next row, so an RPC outage cannot be
    # recorded as money leaving the wallet.
    chains = Column(Text, nullable=False)
    captured_at = Column(DateTime, nullable=False)  # naive UTC
