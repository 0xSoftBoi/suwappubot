"""On-chain session-key delegations for agent wallets.

Stores the signed EIP-7702 / delegation-framework grant that lets a session key
(a Python ``wallets`` row) act for an agent's owner wallet, bounded on-chain by a
per-transaction cap and a daily cap. On-chain enforcement is authoritative; the cap
columns here are for display + lifecycle bookkeeping.

Mirrors api-ts/src/db/schema/agentSessionDelegations.ts (shared DB, ADR 0003).
No cross-ORM foreign keys (agent_id / session_wallet_id are plain integers).
"""

from datetime import datetime

from sqlalchemy import Column, DateTime, Index, Integer, String, Text, func

from database.db import Base


class AgentSessionDelegation(Base):
    __tablename__ = "agent_session_delegations"

    id = Column(Integer, primary_key=True)
    agent_id = Column(Integer, nullable=False)
    chain_id = Column(Integer, nullable=False)
    owner_address = Column(String(64), nullable=False)
    session_wallet_id = Column(Integer, nullable=False)
    session_address = Column(String(64), nullable=False)
    delegator_impl = Column(String(64), nullable=False)
    swap_delegation = Column(Text, nullable=False)  # JSON string of the signed delegation
    gas_delegation = Column(Text, nullable=True)
    per_tx_cap_wei = Column(String(78), nullable=False)
    daily_cap_wei = Column(String(78), nullable=False)
    period_start = Column(DateTime, nullable=False)
    status = Column(String(20), nullable=False, default="pending", server_default="pending")
    # pending | active | revoked | failed
    setup_tx_hash = Column(String(255), nullable=True)
    revoke_tx_hash = Column(String(255), nullable=True)
    created_at = Column(
        DateTime, nullable=False, default=datetime.utcnow, server_default=func.now()
    )
    updated_at = Column(
        DateTime, nullable=False, default=datetime.utcnow, server_default=func.now()
    )
    revoked_at = Column(DateTime, nullable=True)

    __table_args__ = (
        Index("ix_agent_session_delegations_agent_chain", "agent_id", "chain_id"),
        # At most one ACTIVE-or-PENDING (setup in flight) delegation per (agent, chain).
        Index(
            "uq_agent_session_delegations_active",
            "agent_id",
            "chain_id",
            unique=True,
            postgresql_where=status.in_(["active", "pending"]),
            sqlite_where=status.in_(["active", "pending"]),
        ),
    )

    def __repr__(self) -> str:
        return (
            f"<AgentSessionDelegation(agent={self.agent_id}, chain={self.chain_id}, "
            f"status={self.status})>"
        )
