from sqlalchemy import create_engine, event, text, inspect
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker, DeclarativeBase, Session
from contextlib import contextmanager
from typing import Generator, TypeVar, Callable
from concurrent.futures import ThreadPoolExecutor
import asyncio
import importlib.util
import json
import logging
import os
import time

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    """Base class for all database models."""

    pass


def normalize_database_url(database_url: str) -> str:
    """Name an installed PostgreSQL driver in the URL.

    SQLAlchemy 2.1 changed the default driver for a bare ``postgresql://`` URL
    from psycopg2 to psycopg (v3). Production installs only ``psycopg2-binary``,
    so the first production build on SQLAlchemy 2.1 failed every connection with
    "No module named 'psycopg'" and both Python services failed their health
    checks. This picks psycopg2 when it is installed (production), otherwise
    psycopg (v3, used by the CI schema-drift job), so the URL works on
    SQLAlchemy 2.0 and 2.1 alike. A URL that already names a driver
    (``postgresql+...``) is left alone.
    """
    if not database_url:
        return database_url
    for prefix in ("postgresql://", "postgres://"):
        if database_url.startswith(prefix):
            rest = database_url[len(prefix) :]
            if importlib.util.find_spec("psycopg2") is not None:
                return "postgresql+psycopg2://" + rest
            if importlib.util.find_spec("psycopg") is not None:
                return "postgresql+psycopg://" + rest
            return "postgresql://" + rest
    return database_url


def _env_int(name: str, default: int, minimum: int) -> int:
    """Read an integer setting, keeping the default when it is unset or unusable.

    The minimum matters: SQLAlchemy reads pool_size=0 and max_overflow=-1 as
    "no limit", which would let one process take every Postgres connection.
    """
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        value = None
    if value is None or value < minimum:
        logger.warning(f"Ignoring {name}: need an integer >= {minimum}, using {default}")
        return default
    return value


# Postgres pool limits, per process. Read from the process environment rather than
# Settings: scripts import this module without the bot's required secrets. The same
# names and defaults are declared in bot/config/settings.py (the env contract).
# Budget across services: docs/deployment/railway.md, "Postgres connection budget".
DB_POOL_SIZE = _env_int("DB_POOL_SIZE", 15, minimum=1)
DB_MAX_OVERFLOW = _env_int("DB_MAX_OVERFLOW", 25, minimum=0)
if DB_POOL_SIZE + DB_MAX_OVERFLOW < 2:
    # init_db can hold one connection for a lock while it migrates on another, so a
    # single connection would fail every boot on the pool timeout.
    logger.warning("DB_POOL_SIZE + DB_MAX_OVERFLOW must allow 2 connections; using overflow 1")
    DB_MAX_OVERFLOW = 1
DB_POOL_TIMEOUT_SECONDS = _env_int("DB_POOL_TIMEOUT_SECONDS", 10, minimum=1)
DB_EXECUTOR_WORKERS = _env_int("DB_EXECUTOR_WORKERS", 24, minimum=1)

# These will be initialized when init_db is called
engine = None
SessionLocal = None
DATABASE_AVAILABLE = False  # Flag for degraded mode


def init_db(database_url: str, max_retries: int = 3, retry_delay: float = 2.0) -> bool:
    """
    Initialize database connection and create tables.

    Returns True if successful, False if database is unavailable.
    Does not raise exceptions - allows app to run in degraded mode.
    """
    global engine, SessionLocal, DATABASE_AVAILABLE

    if not database_url:
        logger.error("No DATABASE_URL provided")
        return False

    database_url = normalize_database_url(database_url)

    # Log the database type (mask credentials)
    if "postgresql" in database_url or "postgres" in database_url:
        logger.info("Connecting to PostgreSQL database...")
    elif "sqlite" in database_url:
        logger.info("Connecting to SQLite database...")
    else:
        logger.info("Connecting to database...")

    connect_args = {}
    is_sqlite = database_url.startswith("sqlite")

    if is_sqlite:
        connect_args["check_same_thread"] = False
    else:
        # PostgreSQL settings
        if "postgresql" in database_url or "postgres" in database_url:
            # Only set sslmode if not already specified in the URL
            if "sslmode=" not in database_url:
                connect_args["sslmode"] = "require"
            connect_args["connect_timeout"] = 10
            # Cap runaway queries at 30 seconds to prevent pool starvation
            connect_args["options"] = (
                connect_args.get("options", "") + " -c statement_timeout=30000"
            ).strip()

    # Retry logic for transient connection failures
    last_error = None
    for attempt in range(1, max_retries + 1):
        try:
            # Create engine
            engine = create_engine(
                database_url,
                connect_args=connect_args,
                echo=False,
                pool_pre_ping=True,  # Check connections before use
                pool_size=DB_POOL_SIZE if not is_sqlite else 5,
                max_overflow=DB_MAX_OVERFLOW if not is_sqlite else 5,
                pool_recycle=3600,  # Recycle connections hourly
                # Fail fast instead of hanging when pool exhausted
                pool_timeout=DB_POOL_TIMEOUT_SECONDS,
            )

            # Test the connection
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))

            logger.info(f"✓ Database connection established (attempt {attempt}/{max_retries})")
            break

        except Exception as e:
            last_error = e
            logger.warning(f"Database connection attempt {attempt}/{max_retries} failed: {e}")

            if attempt < max_retries:
                logger.info(f"Retrying in {retry_delay} seconds...")
                time.sleep(retry_delay)
                retry_delay *= 2  # Exponential backoff
            else:
                logger.error(
                    f"Failed to connect to database after {max_retries} attempts: {last_error}"
                )
                engine = None
                return False

    if not is_sqlite:
        max_connections = DB_POOL_SIZE + DB_MAX_OVERFLOW
        logger.info(
            f"DB pool: size={DB_POOL_SIZE} overflow={DB_MAX_OVERFLOW} "
            f"timeout={DB_POOL_TIMEOUT_SECONDS}s executor={DB_EXECUTOR_WORKERS}"
        )
        if DB_EXECUTOR_WORKERS >= max_connections:
            # Handlers also open sessions outside the executor, so it must not be
            # able to hold the whole pool by itself.
            logger.warning(
                f"DB_EXECUTOR_WORKERS={DB_EXECUTOR_WORKERS} can use all {max_connections} "
                "pooled connections; other callers will hit the pool timeout"
            )

    # SQLite optimizations
    if is_sqlite and engine:

        @event.listens_for(engine, "connect")
        def set_sqlite_pragma(dbapi_connection, connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")  # Write-ahead logging
            cursor.execute("PRAGMA synchronous=NORMAL")  # Faster writes
            cursor.execute("PRAGMA cache_size=-64000")  # 64MB cache
            cursor.execute("PRAGMA temp_store=MEMORY")  # Temp tables in memory
            cursor.execute("PRAGMA mmap_size=268435456")  # 256MB memory map
            cursor.close()

    SessionLocal = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=engine,
        expire_on_commit=False,  # Don't expire objects after commit (faster)
    )

    # Import models to ensure they're registered with Base
    try:
        from bot.models.user import User, Wallet
        from bot.models.swap import SwapTransaction
        from bot.models.subscription import Subscription, X402Payment, APICredit, MPPSessionRecord

        # Common operational tables used by services/background tasks
        from bot.models.fees import FeeConfig, FeeTransaction, FeeSummary
        from bot.models.advanced import LimitOrder, DCAOrder, DCAExecution, SwapTemplate, RugMonitor

        # Referral system models
        from bot.models.referral import (
            Referral,
            ReferralCode,
            ReferralReward,
            ReferralPayout,
            ReferralEarning,
            ReferralMilestone,
        )

        # Community payment-tool models (Bucket 2: tips, lucky boxes, split bills, airdrops)
        from bot.models.community import (
            Tip,
            LuckyBox,
            LuckyBoxClaim,
            SplitBill,
            SplitBillShare,
            AirdropCampaign,
            AirdropClaim,
        )

        # Gamified trading models (Bucket 3: directional battles)
        from bot.models.battle import Battle

        # Points/XP and Copy Trading models
        from bot.models.points import (
            UserPoints,
            PointTransaction,
            PointRedemption,
            Milestone,
            UserMilestone,
            Reward,
        )

        # Rewards-marketplace async fulfillment orders
        from bot.models.rewards_marketplace import RedemptionOrder

        # On-chain fee-cashback rewards (weekly Merkle epochs)
        from bot.models.onchain_rewards import RewardEpoch, RewardEntry
        from bot.models.copy_trading import (
            TraderProfile,
            CopyFollow,
            CopyTrade,
            CopyNotification,
            TraderTrade,
            TraderPosition,
        )

        # Season / convertible-points models
        from bot.models.seasons import Season, SeasonPoints, SeasonSnapshot

        # User spot-position cost basis (unified Positions / PnL view)
        from bot.models.positions import UserPosition

        # Token Sniping models
        from bot.models.snipe import (
            SnipeOrder,
            SnipeConfig,
            SnipeHistory,
            WatchedToken,
            AutoSnipeRule,
        )

        # OAuth models
        from bot.models.oauth import OAuthIdentity, OAuthToken, OAuthState

        # Public JellyJelly creator-account claims. Only proof metadata and a
        # canonical source ID are stored; source media remains at JellyJelly.
        from bot.models.social import JellyAccountClaim

        # Agent registration models
        from bot.models.agent import RegisteredAgent

        # PnL tracking
        from bot.models.pnl import TokenPosition

        # Webhook events
        from bot.models.webhook_event import WebhookEvent

        # Security models (audit logs, withdrawal whitelist, backup codes, spend events)
        from bot.models.security import AuditLog, WithdrawalWhitelist, BackupCode, SpendEvent

        # Social-recovery models (recovery_requests)
        from bot.models.recovery import RecoveryRequest

        # Perpetual trading models
        from bot.models.perps import PerpPosition, PerpOrder, HyperLiquidAccount

        # Points rewards models
        from bot.models.token import PointsTier, FeeDiscount

        # Terminal tracking models
        from bot.models.tracking import TrackedWallet

        # Prediction market models
        from bot.models.predict import PredictionOrder, PredictionPosition

        # P2P marketplace models
        from bot.models.p2p import P2POffer, P2PTrade

        # Handle-reservation waitlist + referral leaderboard
        from bot.models.waitlist import WaitlistSignup

        # Token staking models
        from bot.models.token_staking import (
            TokenClaim,
            StakingPosition,
            DistributionEpoch,
            EpochReward,
            TreasuryPosition,
        )

        # Support/bug ticket model — new table, create_all picks it up once imported.
        from bot.models.support import SupportTicket

        # Custodial balances/hot wallets, favorites/settings, and Tempo access keys —
        # queried at runtime (bot/services/hot_wallet.py, favorites.py, tempo_keychain.py)
        # but never previously imported here, so create_all never created their tables.
        from bot.models.custodial import (
            CustodialBalance,
            CustodialTransaction,
            HotWallet,
            GasSponsorshipConfig,
            UserGasUsage,
        )
        from bot.models.favorites import FavoriteSwapPair, PriceAlert, UserSettings
        from bot.models.tempo_access_key import TempoAccessKey
        from bot.models.agent_session_delegation import AgentSessionDelegation

        # Token Intel / Dev Tracking — watched deployers + detected new deploys
        from bot.models.intel import DeployerWatch, DeployerWatchHit

        # Terminal portfolio chart (total wallet value over time)
        from bot.models.portfolio_snapshot import PortfolioValueSnapshot

        _create_table_under_lock(engine, PortfolioValueSnapshot.__table__)

        # AEGIS per-user trust adaptation (Phase 2.3 of docs/plans/aegis-fork-extend.md)
        from bot.models.aegis_trust import AegisUserTrust

        # python-api, python-worker and the capture worker all run this on boot, so take
        # turns: concurrent create_all / _ensure_schema runs race each other's DDL.
        with _schema_init_lock(engine):
            # Reconcile a cross-ORM table collision before create_all (which only creates
            # MISSING tables, never fixes an existing one): Drizzle's first migration creates
            # `limit_orders` / `dca_orders` with an incompatible schema (no wallet_id).
            _reconcile_cross_orm_tables(engine)

            # Create all tables
            Base.metadata.create_all(bind=engine)
            logger.info("✓ Database tables created/verified")

            # Lightweight schema migrations (no Alembic)
            _ensure_schema(engine)
            logger.info("✓ Database schema migrations complete")

    except Exception as e:
        logger.error(f"Failed to create database tables: {e}")
        return False

    DATABASE_AVAILABLE = True
    return True


# How long a booting process waits for another one's schema init before going ahead
# without the lock. Must stay well under Railway's healthcheckTimeout (300 s).
SCHEMA_INIT_LOCK_WAIT_SECONDS = 60


@contextmanager
def _schema_init_lock(db_engine) -> Generator[None, None, None]:
    """Serialise schema init across the Python processes sharing one Postgres.

    Best effort by design: the wait is bounded and every failure is logged and ignored, so
    the lock can never stop a boot. Nothing may rely on it for data safety. api-ts and
    older revisions do not take it, which is why the one destructive step
    (_reconcile_cross_orm_tables) takes its own table lock.

    The lock is transaction-scoped on a dedicated connection: Postgres releases it when
    that connection closes, including when the process dies.
    """
    if db_engine.dialect.name != "postgresql":
        yield
        return

    conn = None
    try:
        conn = db_engine.connect()
        deadline = time.monotonic() + SCHEMA_INIT_LOCK_WAIT_SECONDS
        # Poll instead of blocking, so the wait does not depend on server-side timeouts.
        while not conn.execute(
            text("SELECT pg_try_advisory_xact_lock(hashtext('suwappu:schema_init'))")
        ).scalar():
            if time.monotonic() >= deadline:
                logger.warning(
                    "Schema init lock still held after %ss; continuing without it",
                    SCHEMA_INIT_LOCK_WAIT_SECONDS,
                )
                break
            time.sleep(1)
    except Exception as e:
        logger.warning("Schema init lock unavailable, continuing without it: %s", e)

    try:
        yield
    finally:
        if conn is not None:
            try:
                conn.close()  # ends the transaction, which releases the lock
            except Exception as e:
                logger.warning("Schema init lock release failed: %s", e)


def _reconcile_cross_orm_tables(db_engine) -> None:
    """One-time corrective for cross-ORM table collisions on the shared database.

    The first Drizzle migration creates limit_orders and dca_orders with schemas
    incompatible with the python SQLAlchemy models. `create_all` only creates MISSING
    tables — it never fixes an existing one — so when api-ts created a table first,
    python's expected columns are absent and the bot's background services error
    (e.g. `column limit_orders.wallet_id does not exist`).

    This is the only DROP TABLE that runs at startup, so it is deliberately narrow:

    - Only a table with the Drizzle shape (wallet_address, no wallet_id) qualifies. A python
      table that merely lacks a newly added model column is a live table that
      _ensure_schema will ALTER, never one to drop.
    - The shape check, the emptiness check and the DROP share one transaction that holds
      ACCESS EXCLUSIVE on the table. A writer on any service has either committed (its row
      is counted, so no drop) or is still waiting (its INSERT errors, never vanishes).
    - lock_timeout bounds the wait. If the table is busy it is left alone and the next boot
      tries again.

    dca_executions is not listed: both ORMs declare the same columns for it. SQLite is
    skipped because Drizzle never touches it.
    """
    if db_engine.dialect.name != "postgresql":
        return

    def _is_drizzle_shape(bind, table: str) -> bool:
        cols = {c["name"] for c in inspect(bind).get_columns(table)}
        return "wallet_address" in cols and "wallet_id" not in cols

    try:
        existing = set(inspect(db_engine).get_table_names())
        for table in ("limit_orders", "dca_orders"):
            # Lock-free check first: a healthy table is never locked at boot.
            if table not in existing or not _is_drizzle_shape(db_engine, table):
                continue
            with db_engine.begin() as conn:
                # Also bounds the locks DROP needs on referenced tables (users).
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
                conn.execute(text(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE"))
                # Another process may have rebuilt the table since the check above.
                if not _is_drizzle_shape(conn, table):
                    continue
                count = conn.execute(text(f"SELECT COUNT(*) FROM {table}")).scalar()
                if count != 0:
                    logger.warning(
                        "%s has the Drizzle schema (no wallet_id) but holds %s row(s); "
                        "NOT dropping — resolve manually.",
                        table,
                        count,
                    )
                    continue
                conn.execute(text(f"DROP TABLE {table} CASCADE"))
            logger.info(
                "Reconciled cross-ORM table %s: dropped empty Drizzle-shaped table; "
                "create_all will rebuild the SQLAlchemy schema",
                table,
            )
    except Exception as e:
        logger.warning("cross-ORM table reconcile skipped: %s", e)


def _create_table_under_lock(db_engine, table) -> None:
    """Create a new table while other booting services wait for it.

    python-api and python-worker boot together on a deploy. If both let
    ``create_all`` create a new table, the slower one gets a duplicate-table
    error and starts without a database. The lock makes it wait and then find
    the table. Best effort: if this fails, ``create_all`` still creates it.
    """
    # A fresh database has no users table to reference yet; create_all does it all.
    if db_engine.dialect.name != "postgresql" or not inspect(db_engine).has_table("users"):
        return
    try:
        with db_engine.begin() as conn:
            # Also bounds the wait for the locks that foreign keys need.
            conn.execute(text("SET LOCAL lock_timeout = '10s'"))
            conn.execute(
                text("SELECT pg_advisory_xact_lock(hashtext(:name))"),
                {"name": f"migrate:{table.name}"},
            )
            table.create(conn, checkfirst=True)
    except Exception as e:
        logger.warning("%s was not created ahead of the other tables: %s", table.name, e)


def _ensure_schema(db_engine) -> None:
    """
    Ensure newer columns/indexes exist for existing deployments.
    This project intentionally avoids Alembic; keep migrations additive + idempotent.
    """
    if not db_engine:
        return

    inspector = inspect(db_engine)
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    is_sqlite = db_engine.dialect.name == "sqlite"

    # --- swap_transactions idempotency ---
    if "swap_transactions" in tables:
        cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

        if "idempotency_key" not in cols:
            # Add column
            if is_sqlite:
                ddl = "ALTER TABLE swap_transactions ADD COLUMN idempotency_key VARCHAR(128)"
            else:
                ddl = "ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

        # Unique index to enforce idempotency (NULLs allowed)
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS ux_swap_transactions_idempotency_key "
                    "ON swap_transactions(idempotency_key)"
                )
            )

    # --- custodial_transactions idempotency (withdraw replay protection) ---
    if "custodial_transactions" in tables:
        cols = {c["name"] for c in inspector.get_columns("custodial_transactions")}

        if "idempotency_key" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE custodial_transactions ADD COLUMN idempotency_key VARCHAR(128)"
            else:
                ddl = (
                    "ALTER TABLE custodial_transactions "
                    "ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128)"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

        # Unique index to enforce withdraw idempotency (NULLs allowed)
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS ux_custodial_transactions_idempotency_key "
                    "ON custodial_transactions(idempotency_key)"
                )
            )

    # --- custodial_transactions idempotency: scope to (user_id, key) ---
    # A GLOBAL unique index on idempotency_key (above) lets one user's client-
    # chosen key collide with another user's, leaking their tx hash/status on
    # a 409 and letting one user DoS another's withdraw key. Supersede it with
    # a composite UNIQUE(user_id, idempotency_key) index instead. Additive +
    # idempotent: dropping the old index only removes the (now redundant,
    # more-restrictive) global constraint; the new composite index still
    # enforces per-user dedupe and NULLs remain allowed for non-withdrawal
    # transaction types.
    if "custodial_transactions" in tables:
        cols = {c["name"] for c in inspector.get_columns("custodial_transactions")}
        if "idempotency_key" in cols and "user_id" in cols:
            with db_engine.begin() as conn:
                conn.execute(text("DROP INDEX IF EXISTS ux_custodial_transactions_idempotency_key"))
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS "
                        "ux_custodial_transactions_user_idempotency_key "
                        "ON custodial_transactions(user_id, idempotency_key)"
                    )
                )
                # Speeds up the PENDING-withdrawal reconciler's periodic scan.
                conn.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_custodial_transactions_status_type "
                        "ON custodial_transactions(status, tx_type)"
                    )
                )

    # --- per-user deposit addresses + the watcher's scan cursor ---
    # A shared omnibus deposit address cannot be attributed: EVM has no memo
    # field, so an inbound transfer carries nothing tying it to a user. Each
    # user gets their own address instead (docs/operations/deposit-crediting.md).
    if "hot_wallets" in tables:
        hw_cols = {c["name"] for c in inspector.get_columns("hot_wallets")}
        if "deposit_user_id" not in hw_cols:
            if is_sqlite:
                ddl = "ALTER TABLE hot_wallets ADD COLUMN deposit_user_id INTEGER"
            else:
                ddl = "ALTER TABLE hot_wallets ADD COLUMN IF NOT EXISTS deposit_user_id INTEGER"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
        with db_engine.begin() as conn:
            # One deposit address per (user, chain family). UNIQUE so a race
            # between two concurrent first-loads cannot mint two addresses for
            # the same user — the loser retries and reads the winner's row.
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS ux_hot_wallets_deposit_user_chain "
                    "ON hot_wallets(deposit_user_id, chain_type)"
                )
            )

    # Per-chain high-water mark for the deposit watcher. Separate table rather
    # than a config blob so an operator can inspect and rewind a single chain.
    with db_engine.begin() as conn:
        conn.execute(text("""
                CREATE TABLE IF NOT EXISTS deposit_scan_cursors (
                    chain VARCHAR(50) PRIMARY KEY,
                    last_scanned_block BIGINT NOT NULL,
                    updated_at TIMESTAMP
                )
                """))

    # --- wallets: envelope encryption columns ---
    if "wallets" in tables:
        _add_encryption_columns(db_engine, inspector, "wallets", is_sqlite)
        _add_turnkey_columns(db_engine, inspector, "wallets", is_sqlite, include_sub_org=True)
        _add_wallet_ownership_proof_columns(db_engine, inspector, is_sqlite)

    # --- hot_wallets: envelope encryption columns ---
    if "hot_wallets" in tables:
        _add_encryption_columns(db_engine, inspector, "hot_wallets", is_sqlite)
        _add_turnkey_columns(db_engine, inspector, "hot_wallets", is_sqlite, include_sub_org=False)
        _add_internal_wallet_lifecycle_columns(db_engine, inspector, is_sqlite)

    # --- oauth_states: login CSRF nonce column (additive + idempotent) ---
    if "oauth_states" in tables:
        oauth_state_cols = {c["name"] for c in inspector.get_columns("oauth_states")}
        if "login_nonce" not in oauth_state_cols:
            if is_sqlite:
                ddl = "ALTER TABLE oauth_states ADD COLUMN login_nonce VARCHAR(128)"
            else:
                ddl = "ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS login_nonce VARCHAR(128)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # --- users: signature-proved membership binding address (additive) ---
    if "users" in tables:
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        if "membership_address" not in user_cols:
            if is_sqlite:
                ddl = "ALTER TABLE users ADD COLUMN membership_address VARCHAR(64)"
            else:
                ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS membership_address VARCHAR(64)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # --- users: username freshness (additive; NULL = never verified) ---
    if "users" in tables:
        user_cols2 = {c["name"] for c in inspector.get_columns("users")}
        if "username_verified_at" not in user_cols2:
            if is_sqlite:
                ddl = "ALTER TABLE users ADD COLUMN username_verified_at TIMESTAMP"
            else:
                ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS username_verified_at TIMESTAMP"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # --- users.membership_address: one wallet backs at most one account ---
    # Without this a single paid membership NFT could be signed for unlimited
    # accounts (the signature proves key possession, not identity), handing every
    # one of them ENTERPRISE fee rates off one purchase.
    if "users" in tables:
        idx_names = {i["name"] for i in inspector.get_indexes("users")}
        # Indexed on lower(...), not the raw column. A plain unique index is
        # CASE-SENSITIVE, so 0xab..ab and 0xAB..AB both insert and two accounts
        # share one wallet — the exact thing this index exists to stop. It held
        # only because bindwallet.py lowercases before writing, i.e. one caller
        # remembering. Any other writer (admin tool, API route, import) that
        # forgets reopens the vector silently. Enforce it in the database.
        if "ux_users_membership_address_lower" not in idx_names:
            with db_engine.begin() as conn:
                # Normalise first: a pre-existing mixed-case row would fail the
                # index creation below and block startup.
                conn.execute(
                    text(
                        "UPDATE users SET membership_address = lower(membership_address) "
                        "WHERE membership_address IS NOT NULL "
                        "AND membership_address <> lower(membership_address)"
                    )
                )
                # Clear any duplicates created before the constraint existed —
                # keep the lowest user id, unbind the rest (they can re-bind).
                conn.execute(
                    text(
                        "UPDATE users SET membership_address = NULL "
                        "WHERE membership_address IS NOT NULL AND id NOT IN ("
                        "  SELECT MIN(id) FROM users WHERE membership_address IS NOT NULL"
                        "  GROUP BY lower(membership_address))"
                    )
                )
                conn.execute(text("DROP INDEX IF EXISTS ux_users_membership_address"))
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS "
                        "ux_users_membership_address_lower "
                        "ON users (lower(membership_address))"
                    )
                )

    # --- agents: unique index on api_key + Drizzle schema alignment ---
    agents_table = (
        "agents"
        if "agents" in tables
        else "registered_agents" if "registered_agents" in tables else None
    )
    if agents_table:
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    f"CREATE UNIQUE INDEX IF NOT EXISTS ux_agents_api_key "
                    f"ON {agents_table}(api_key)"
                )
            )
        _add_agent_drizzle_columns(db_engine, inspector, agents_table, is_sqlite)

    # --- swap_transactions: agent linkage columns ---
    if "swap_transactions" in tables:
        _add_swap_agent_columns(db_engine, inspector, is_sqlite)
        _add_swap_price_columns(db_engine, inspector, is_sqlite)
        _add_swap_error_category_column(db_engine, inspector, is_sqlite)
        _add_swap_realized_output_columns(db_engine, inspector, is_sqlite)
        _add_swap_nonce_columns(db_engine, inspector, is_sqlite)
        _add_swap_intended_hash_column(db_engine, inspector, is_sqlite)

    # --- user_settings: MEV protection column + quick trade presets ---
    if "user_settings" in tables:
        _add_user_settings_mev_column(db_engine, inspector, is_sqlite)
        _add_quicktrade_columns(db_engine, inspector, is_sqlite)
        _add_user_settings_trading_prefs(db_engine, inspector, is_sqlite)
        _add_user_settings_proactive_column(db_engine, inspector, is_sqlite)
        _add_user_settings_granular_notify_columns(db_engine, inspector, is_sqlite)

    # --- referral_rewards: multi-tier column ---
    _add_referral_tier_column(db_engine, inspector, is_sqlite)

    # --- referrals: legacy referred_id table -> columns the ORM model reads ---
    _add_referral_referee_id_column(db_engine, inspector, is_sqlite)

    # --- referral v2 columns ---
    _add_referral_v2_columns(db_engine, inspector, is_sqlite)

    # --- limit_orders: advanced order columns ---
    if "limit_orders" in tables:
        _add_advanced_order_columns(db_engine, inspector, is_sqlite)

    # --- users: core columns, TOS, and telegram_id nullability ---
    if "users" in tables:
        _add_user_core_columns(db_engine, inspector, is_sqlite)
        _add_tos_columns(db_engine, inspector, is_sqlite)
        _fix_user_nullability(db_engine, inspector, is_sqlite)
        _widen_user_telegram_id(db_engine, inspector, is_sqlite)
        _add_referral_columns(db_engine, inspector, is_sqlite)
        _add_push_token_column(db_engine, inspector, is_sqlite)
        _add_user_settings_columns(db_engine, inspector, is_sqlite)
        _add_passkey_columns(db_engine, inspector, is_sqlite)
        _widen_totp_secret(db_engine, inspector, is_sqlite)
        _encrypt_plaintext_totp_secrets(db_engine, is_sqlite)
        # Self-heal any remaining missing User columns (shared DB has had python-owned
        # columns dropped by api-ts drizzle pushes). Belt-and-suspenders so the ORM's
        # SELECT never 500s on a column the model has but the table lost.
        _reconcile_user_columns(db_engine, is_sqlite)

    # --- smart notification columns ---
    _add_smart_notification_columns(db_engine, inspector, is_sqlite)

    # --- x402_payments: Telegram Stars payment columns ---
    if "x402_payments" in tables:
        _add_stars_payment_columns(db_engine, inspector, is_sqlite)

    # --- gamification tables: daily_quests, user_quests, jackpot_pools ---
    _create_gamification_tables(db_engine, inspector, is_sqlite)

    # --- agent billing: agent_credits, agent_credit_topups, agent_subscriptions ---
    _create_agent_billing_tables(db_engine, inspector, is_sqlite)
    # MUST run after the CREATEs above, and needs a fresh inspector so it sees
    # tables this boot just created. Was previously nested in the unrelated
    # `if "users" in tables:` block and ran BEFORE them — a no-op on a fresh DB
    # purely by luck, since the CREATE DDL already emits DOUBLE PRECISION.
    _widen_money_columns_to_double(db_engine, inspect(db_engine), is_sqlite)

    # --- recurring crypto subscriptions (Base Spend Permissions) ---
    _create_recurring_subscriptions_table(db_engine, inspector, is_sqlite)

    # --- execution intelligence: swap_route_candidates + swap_execution_marks ---
    _create_swap_route_candidates_table(db_engine, inspector, is_sqlite)
    _create_swap_execution_marks_table(db_engine, inspector, is_sqlite)
    _backfill_execution_timestamp_defaults(db_engine, inspector, is_sqlite)

    # --- copy_follows: enhanced copy trading columns ---
    if "copy_follows" in tables:
        _add_copy_trading_columns(db_engine, inspector, is_sqlite)

    # --- copy_trades: paper mode entry price ---
    if "copy_trades" in tables:
        _add_copy_trade_paper_column(db_engine, inspector, is_sqlite)

    # --- advanced_price_alerts: suggested swap action columns ---
    if "advanced_price_alerts" in tables:
        _add_alert_action_columns(db_engine, inspector, is_sqlite)

    # --- rug_monitors table ---
    if not inspector.has_table("rug_monitors"):
        from bot.models.advanced import RugMonitor

        RugMonitor.__table__.create(bind=db_engine)
        logger.info("Created rug_monitors table")

    # --- security tables (audit_logs, withdrawal_whitelist, backup_codes) ---
    _add_security_tables(db_engine, inspector, is_sqlite)

    # --- social recovery: recovery_requests ---
    _add_recovery_tables(db_engine, inspector, is_sqlite)

    # --- Phase 4 tables: perps, token ---
    _add_phase4_tables(db_engine, inspector, is_sqlite)

    # --- users: discord_id column ---
    if "users" in tables:
        _add_discord_columns(db_engine, inspector, is_sqlite)

    # --- subscriptions: started_at column ---
    if "subscriptions" in tables:
        _add_subscription_started_at(db_engine, inspector, is_sqlite)
        _add_subscription_stripe_customer_id(db_engine, inspector, is_sqlite)

    # --- audit_logs: org_id / agent_id columns (org-scoped audit trail) ---
    if "audit_logs" in tables:
        _add_audit_org_agent_columns(db_engine, inspector, is_sqlite)

    # --- rename registered_agents -> agents ---
    if "registered_agents" in tables and "agents" not in tables:
        with db_engine.begin() as conn:
            conn.execute(text("ALTER TABLE registered_agents RENAME TO agents"))
            logger.info("Renamed registered_agents -> agents")

    # --- staking tables: token_claims, staking_positions, distribution_epochs, epoch_rewards ---
    _add_staking_tables(db_engine, inspector, is_sqlite)
    _add_treasury_tables_and_columns(db_engine, inspector, is_sqlite)
    _add_hyperliquid_ecosystem_tables(db_engine, inspector, is_sqlite)
    _add_cctp_tables(db_engine, inspector, is_sqlite)
    _add_cctp_generic_deposit_columns(db_engine, inspector, is_sqlite)
    _add_bridge_transfer_tables(db_engine, inspector, is_sqlite)
    _add_user_region_column(db_engine, inspector, is_sqlite)
    _add_user_language_preference_column(db_engine, inspector, is_sqlite)
    _add_user_llm_model_column(db_engine, inspector, is_sqlite)
    _add_savings_tables(db_engine, inspector, is_sqlite)
    _add_auth_tables(db_engine, inspector, is_sqlite)
    _add_btc_swap_tables(db_engine, inspector, is_sqlite)
    _add_btc_swap_v2_columns(db_engine, inspector, is_sqlite)
    _add_btc_swap_dst_chain_column(db_engine, inspector, is_sqlite)
    _add_morpho_tables(db_engine, inspector, is_sqlite)

    # --- performance indexes ---
    _add_performance_indexes(db_engine, inspector, is_sqlite)
    _add_performance_indexes_v2(db_engine, inspector, is_sqlite)

    # --- users: weekly digest columns ---
    if "users" in tables:
        _add_digest_columns(db_engine, inspector, is_sqlite)

    # --- tempo_sponsorships table (Tempo fee-sponsorship persistence) ---
    if not inspector.has_table("tempo_sponsorships"):
        from bot.models.tempo import TempoSponsorship

        TempoSponsorship.__table__.create(bind=db_engine)
        logger.info("Created tempo_sponsorships table")

    # --- p2p_offers / p2p_trades tables (P2P marketplace escrow persistence) ---
    if not inspector.has_table("p2p_offers"):
        from bot.models.p2p import P2POffer

        P2POffer.__table__.create(bind=db_engine)
        logger.info("Created p2p_offers table")

    if not inspector.has_table("p2p_trades"):
        from bot.models.p2p import P2PTrade

        P2PTrade.__table__.create(bind=db_engine)
        logger.info("Created p2p_trades table")
    else:
        # Additive: resolved payout addresses captured at trade creation so native
        # escrow settlement never relies on free-text operator input. Idempotent.
        cols = {c["name"] for c in inspector.get_columns("p2p_trades")}
        for col_name in ("buyer_address", "seller_address"):
            if col_name in cols:
                continue
            if is_sqlite:
                ddl = f"ALTER TABLE p2p_trades ADD COLUMN {col_name} VARCHAR(255)"
            else:
                ddl = f"ALTER TABLE p2p_trades ADD COLUMN IF NOT EXISTS {col_name} VARCHAR(255)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info(f"Added p2p_trades.{col_name}")
        # Additive: dispute/arbitration columns and the escrow transaction in
        # flight. Idempotent, typed per column.
        for col_name, col_type in (
            ("dispute_reason", "TEXT"),
            ("disputed_at", "TIMESTAMP"),
            ("disputed_by", "BIGINT"),
            ("dispute_resolution", "VARCHAR(16)"),
            ("resolved_by", "BIGINT"),
            ("resolved_at", "TIMESTAMP"),
            ("resolution_note", "TEXT"),
            ("escrow_payout", "VARCHAR(16)"),
            ("escrow_tx_from", "VARCHAR(255)"),
            ("escrow_tx_nonce", "BIGINT"),
        ):
            if col_name in cols:
                continue
            if is_sqlite:
                ddl = f"ALTER TABLE p2p_trades ADD COLUMN {col_name} {col_type}"
            else:
                ddl = f"ALTER TABLE p2p_trades ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info(f"Added p2p_trades.{col_name}")

    # --- prediction_positions: on-chain redemption columns ---
    if "prediction_positions" in tables:
        _add_prediction_redeem_columns(db_engine, inspector, is_sqlite)

    # --- point_transactions: season_id stamp (convertible-points audit) ---
    if "point_transactions" in tables:
        _add_point_transactions_season_column(db_engine, inspector, is_sqlite)

    # --- seasons / season_points: emission-schedule + fee-revenue columns ---
    if "seasons" in tables or "season_points" in tables:
        _add_season_econ_columns(db_engine, inspector, is_sqlite, tables)

    # --- rewards: marketplace category column (async fulfillment routing) ---
    if "rewards" in tables:
        _add_reward_category_column(db_engine, inspector, is_sqlite)

    # --- users: enterprise org membership columns ---
    if "users" in tables:
        _add_user_org_columns(db_engine, inspector, is_sqlite)

    # --- multi-stream referral: referral_earnings ledger + referral_milestones ---
    _create_referral_earnings_table(db_engine, inspector, is_sqlite)
    _create_referral_milestones_table(db_engine, inspector, is_sqlite)

    # --- referrals: verified_at + perps_volume_14d_usd columns ---
    if "referrals" in tables:
        _add_referral_stream_columns(db_engine, inspector, is_sqlite)
        _backfill_referral_verified_at(db_engine, inspector, is_sqlite)

    # --- Bucket 2: community payment tools ---
    _create_tips_table(db_engine, inspector, is_sqlite)
    _create_lucky_boxes_tables(db_engine, inspector, is_sqlite)
    _create_split_bills_tables(db_engine, inspector, is_sqlite)
    _create_airdrop_tables(db_engine, inspector, is_sqlite)

    # --- Bucket 3: gamified trading battles ---
    _create_battles_table(db_engine, inspector, is_sqlite)

    # --- On-chain fee-cashback rewards (weekly Merkle epochs) ---
    _create_onchain_rewards_tables(db_engine, inspector, is_sqlite)
    _create_agent_session_delegations(db_engine, inspector, is_sqlite)

    # --- Token Intel / Dev Tracking: deployer_watches, deployer_watch_hits ---
    _create_token_intel_tables(db_engine, inspector, is_sqlite)

    # --- AEGIS per-user trust adaptation (Phase 2.3): aegis_user_trust ---
    _create_aegis_trust_table(db_engine, inspector, is_sqlite)

    # --- Agent control-plane approval notification bookkeeping ---
    _add_approval_requests_notify_columns(db_engine, inspector, is_sqlite)
    _create_agent_webhook_deliveries_table(db_engine, inspector, is_sqlite)

    # --- Agent ownership linking (/claim, /unlink): agents.owner_user_id + agent_link_codes ---
    _add_agents_owner_user_id_column(db_engine, inspector, is_sqlite)
    _create_agent_link_codes_table(db_engine, inspector, is_sqlite)

    # --- Handle-reservation waitlist + referral leaderboard: waitlist_signups ---
    _create_waitlist_signups_table(db_engine, inspector, is_sqlite)

    # --- swap_transactions: widen from_token/to_token for rug panic-sell mints ---
    if "swap_transactions" in tables:
        _widen_swap_token_columns(db_engine, inspector, is_sqlite)

    # --- point_redemptions: idempotency_key for durable redeem-replay guard ---
    if "point_redemptions" in tables:
        _add_point_redemption_idempotency_key(db_engine, inspector, is_sqlite)

    # --- Market data parity Phase 1: normalized OHLCV candles ---
    _create_market_candles_table(db_engine, inspector, is_sqlite)

    # --- API usage metering: per-caller/route/day request counts ---
    _create_api_usage_daily_table(db_engine, inspector, is_sqlite)

    # --- Market data parity Round 5: perps / predictions / lend time series ---
    _create_perp_metrics_table(db_engine, inspector, is_sqlite)
    _create_prediction_snapshots_table(db_engine, inspector, is_sqlite)
    _create_lend_metrics_table(db_engine, inspector, is_sqlite)
    _create_autopilot_tables(db_engine, inspector, is_sqlite)
    _create_tenant_bot_tables(db_engine, is_sqlite)
    _create_x402_channels_table(db_engine, inspector, is_sqlite)
    _create_x402_payment_ids_table(db_engine, inspector, is_sqlite)

    # --- Suwappu Bank (auto-discovers database/bank_ddl/*.py) ---
    from database.bank_ddl import ensure_bank_tables

    ensure_bank_tables(db_engine, is_sqlite)

    # --- swap_transactions: execution-savings receipts (best-vs-runner-up) ---
    if "swap_transactions" in tables:
        _add_swap_execution_savings_columns(db_engine, inspector, is_sqlite)

    # --- savings_events: venue column for /earn (ERC-4626) vault attribution,
    # so `action` can stay a short deposit/withdraw enum that fits its column ---
    if "savings_events" in tables:
        _add_savings_events_venue_column(db_engine, inspector, is_sqlite)

    # --- world_id_nullifiers: subject column so a consumed nullifier can be
    # traced back to what it was consumed for (e.g. the passport wallet),
    # surviving a redeploy of api-ts's in-memory nullifier->wallet map ---
    if "world_id_nullifiers" in tables:
        _add_world_id_nullifiers_subject_column(db_engine, inspector, is_sqlite)


def _add_world_id_nullifiers_subject_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add ``world_id_nullifiers.subject`` (nullable text).

    Table is Drizzle-owned (api-ts/src/db/schema/worldIdNullifiers.ts) — the
    Python side never creates it, only adds this column when it already
    exists, so a bot boot before api-ts has pushed the table is a no-op.
    Stores what the nullifier was consumed for (e.g. the lowercased wallet
    for the `suwappu-passport` action); left NULL for other actions.
    """
    try:
        cols = {c["name"] for c in inspector.get_columns("world_id_nullifiers")}
    except Exception as e:
        logger.warning(f"Could not inspect world_id_nullifiers columns: {e}")
        return

    if "subject" in cols:
        return

    try:
        if is_sqlite:
            ddl = "ALTER TABLE world_id_nullifiers ADD COLUMN subject TEXT"
        else:
            ddl = "ALTER TABLE world_id_nullifiers ADD COLUMN IF NOT EXISTS subject TEXT"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))
        logger.info("Added world_id_nullifiers.subject column")
    except Exception as e:
        logger.warning(f"Failed to add world_id_nullifiers.subject column: {e}")


def _widen_swap_token_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Widen swap_transactions.from_token/to_token from VARCHAR(20) to VARCHAR(64).

    MONEY-PATH (rug panic sell): rug_service's auto-sell writes a raw base58
    Solana mint address (43-44 chars) into from_token/to_token when selling an
    unregistered/rugged token — the old VARCHAR(20) column raised
    psycopg2.errors.StringDataRightTruncation on Postgres (INSERT), which killed
    the panic-sell SwapTransaction write and, by extension, the whole sell.
    SQLite ignores VARCHAR length so this was invisible in tests.

    Additive + idempotent: ALTER COLUMN ... TYPE VARCHAR(64) is safe to widen
    repeatedly, and never truncates/loses existing data since we're only
    growing the column. SQLite is skipped — same "ignores VARCHAR length"
    reasoning as `_widen_totp_secret`.

    RUNS AT EVERY BOOT, so it must issue ZERO DDL once migrated (mirrors
    `_widen_money_columns_to_double`): inspect widths first, build a pending
    list, and early-return when nothing needs widening. The two ALTERs run in
    a single transaction bounded by `SET LOCAL lock_timeout` so a contended
    boot fails fast and retries next boot instead of hanging behind a live
    writer and getting the container killed mid-DDL.
    """
    if is_sqlite:
        return

    try:
        cols = {c["name"]: c for c in inspector.get_columns("swap_transactions")}
    except Exception as e:
        logger.error("Could not inspect swap_transactions columns: %s", e)
        return

    pending: list[str] = []
    for column in ("from_token", "to_token"):
        info = cols.get(column)
        if info is None:
            continue
        col_type = info.get("type")
        length = getattr(col_type, "length", None)
        # Only widen VARCHAR columns whose length is known and still < 64.
        # A None length (e.g. already TEXT) or length >= 64 is already fine.
        if length is not None and length < 64:
            pending.append(column)

    if not pending:
        return

    try:
        with db_engine.begin() as conn:
            # Fail fast instead of queueing behind a live swap write and
            # taking the panic-sell path down with us. Unapplied columns are
            # simply retried next boot.
            conn.execute(text("SET LOCAL lock_timeout = '3s'"))
            for column in pending:
                conn.execute(
                    text(f"ALTER TABLE swap_transactions ALTER COLUMN {column} TYPE VARCHAR(64)")
                )
        logger.info("Widened swap_transactions column(s) to VARCHAR(64): %s", ", ".join(pending))
    except Exception as e:
        msg = str(e).lower()
        if "lock timeout" in msg or "55p03" in msg or "canceling statement due to lock" in msg:
            # Contended boot — not a real failure. Retry on next boot.
            logger.warning(
                "Widening swap_transactions.%s to VARCHAR(64) timed out waiting for a "
                "lock; will retry on next boot: %s",
                ", ".join(pending),
                e,
            )
        else:
            logger.error(
                "Could not widen swap_transactions.%s to VARCHAR(64): %s",
                ", ".join(pending),
                e,
            )


def _add_point_redemption_idempotency_key(db_engine, inspector, is_sqlite: bool) -> None:
    """Add point_redemptions.idempotency_key + a partial UNIQUE(user_id, key) index.

    MONEY-PATH: durable replay guard for `/v1/mobile/points/rewards/{id}/redeem`.
    The route already has an in-process idempotency cache (mobile.py), which is
    NOT durable across worker restarts / multi-replica deploys — a retry landing
    on a different process re-invokes points_service and double-charges points
    for a redemption whose first response merely dropped in transit. This DB-level
    unique index makes a replayed INSERT conflict (IntegrityError) instead of
    silently creating a second PointRedemption row, so the caller can catch the
    conflict and return the original result.

    Additive + idempotent: ADD COLUMN IF NOT EXISTS + CREATE UNIQUE INDEX IF NOT
    EXISTS. Partial index (WHERE idempotency_key IS NOT NULL) so historical rows
    and non-idempotent redemption paths (NULL key) are unaffected.
    """
    try:
        cols = {c["name"] for c in inspector.get_columns("point_redemptions")}
        if "idempotency_key" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE point_redemptions ADD COLUMN idempotency_key VARCHAR(160)"
            else:
                ddl = (
                    "ALTER TABLE point_redemptions "
                    "ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(160)"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

        with db_engine.begin() as conn:
            # Both SQLite (>=3.8) and Postgres support partial unique indexes.
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "ux_point_redemptions_user_idempotency_key "
                    "ON point_redemptions(user_id, idempotency_key) "
                    "WHERE idempotency_key IS NOT NULL"
                )
            )
    except Exception as e:
        logger.error("Could not add point_redemptions idempotency guard: %s", e)


def _create_waitlist_signups_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the waitlist_signups table (idempotent).

    Backs the handle-reservation waitlist + live referral leaderboard
    (``/webapp/waitlist/*`` in api/webapp.py — see bot/services/waitlist_service.py
    for the ranking query). Distinct from the mobile-app waitlist which rides
    ``support_tickets`` (category="mobile_waitlist") and is left untouched.

    One row per email (unique). ``referred_by_id`` is a self-referential pointer
    to another row's id; ``referral_count`` is never denormalized here — it is
    always computed live via COUNT(*) WHERE referred_by_id = id so it cannot drift.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "waitlist_signups" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS waitlist_signups (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        handle VARCHAR(32) NOT NULL,
                        email VARCHAR(320) NOT NULL,
                        telegram VARCHAR(64),
                        referral_code VARCHAR(40) NOT NULL,
                        referred_by_id INTEGER,
                        seed INTEGER NOT NULL,
                        attribution_json TEXT,
                        ip_hash VARCHAR(64),
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS waitlist_signups (
                        id SERIAL PRIMARY KEY,
                        handle VARCHAR(32) NOT NULL,
                        email VARCHAR(320) NOT NULL,
                        telegram VARCHAR(64),
                        referral_code VARCHAR(40) NOT NULL,
                        referred_by_id INTEGER,
                        seed INTEGER NOT NULL,
                        attribution_json TEXT,
                        ip_hash VARCHAR(64),
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created waitlist_signups table")

        # Unique indexes: one handle, one email, one referral code per row.
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_waitlist_signups_handle"
                " ON waitlist_signups(handle)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_waitlist_signups_email"
                " ON waitlist_signups(email)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_waitlist_signups_referral_code"
                " ON waitlist_signups(referral_code)"
            )
        )
        # Non-unique: referral edges lookup + rank-query tie-break support.
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_waitlist_signups_referred_by"
                " ON waitlist_signups(referred_by_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_waitlist_signups_created_id"
                " ON waitlist_signups(created_at, id)"
            )
        )


def _add_user_org_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add users.organization_id and users.organization_role for enterprise tenancy, idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}
    for col, col_type in [
        ("organization_id", "VARCHAR(36)"),
        ("organization_role", "VARCHAR(20)"),
    ]:
        if col not in cols:
            try:
                if is_sqlite:
                    ddl = f"ALTER TABLE users ADD COLUMN {col} {col_type}"
                else:
                    ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col} {col_type}"
                with db_engine.begin() as conn:
                    conn.execute(text(ddl))
                logger.info(f"Added users.{col}")
            except Exception as e:
                logger.warning(f"Failed to add users.{col}: {e}")


def _add_reward_category_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add rewards.reward_category idempotently (default 'own_product').

    Categorizes each catalog item for the rewards marketplace. Existing rewards stay
    'own_product' (synchronous, our-product redemptions); async categories
    (gift_card/travel/merch/donation/experience) route through reward_providers. The
    redemption_orders table itself is created by create_all from the new model.
    """
    cols = {c["name"] for c in inspector.get_columns("rewards")}
    if "reward_category" in cols:
        return
    if is_sqlite:
        ddl = (
            "ALTER TABLE rewards ADD COLUMN reward_category "
            "VARCHAR(30) NOT NULL DEFAULT 'own_product'"
        )
    else:
        ddl = (
            "ALTER TABLE rewards ADD COLUMN IF NOT EXISTS reward_category "
            "VARCHAR(30) NOT NULL DEFAULT 'own_product'"
        )
    with db_engine.begin() as conn:
        conn.execute(text(ddl))
    logger.info("Added rewards.reward_category")


def _add_season_econ_columns(db_engine, inspector, is_sqlite: bool, tables: set) -> None:
    """Add disinflationary-emission + fee-revenue columns to season tables.

    Idempotent: each column is guarded on its table existing and the column not
    already being present. (sqlite has no ADD COLUMN IF NOT EXISTS, so we guard
    explicitly; postgres uses IF NOT EXISTS as a belt-and-suspenders.)
    """
    # seasons.season_index, seasons.realized_fee_revenue_usd
    if "seasons" in tables:
        cols = {c["name"] for c in inspector.get_columns("seasons")}
        season_new = [
            ("season_index", "INTEGER", "1"),
            ("realized_fee_revenue_usd", "DOUBLE PRECISION", "NULL"),
            ("quarter", "VARCHAR(16)", "NULL"),
        ]
        for col_name, col_type, default in season_new:
            if col_name in cols:
                continue
            ddl_default = "" if default == "NULL" else f" DEFAULT {default}"
            if is_sqlite:
                ddl = f"ALTER TABLE seasons ADD COLUMN {col_name} {col_type}{ddl_default}"
            else:
                ddl = (
                    f"ALTER TABLE seasons ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type}{ddl_default}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info(f"Added seasons.{col_name}")

    # season_points.fee_paid_usd
    if "season_points" in tables:
        cols = {c["name"] for c in inspector.get_columns("season_points")}
        if "fee_paid_usd" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE season_points ADD COLUMN fee_paid_usd DOUBLE PRECISION DEFAULT 0"
            else:
                ddl = (
                    "ALTER TABLE season_points ADD COLUMN IF NOT EXISTS "
                    "fee_paid_usd DOUBLE PRECISION DEFAULT 0"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added season_points.fee_paid_usd")


def _add_point_transactions_season_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add point_transactions.season_id idempotently (nullable, for season audit)."""
    cols = {c["name"] for c in inspector.get_columns("point_transactions")}
    if "season_id" in cols:
        return
    if is_sqlite:
        ddl = "ALTER TABLE point_transactions ADD COLUMN season_id INTEGER"
    else:
        ddl = "ALTER TABLE point_transactions ADD COLUMN IF NOT EXISTS season_id INTEGER"
    with db_engine.begin() as conn:
        conn.execute(text(ddl))
    logger.info("Added point_transactions.season_id")


def _add_digest_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add weekly_digest and last_digest_at columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}
    new_cols = [
        ("weekly_digest", "BOOLEAN", "FALSE"),
        ("last_digest_at", "TIMESTAMP", "NULL"),
    ]
    for col_name, col_type, default in new_cols:
        if col_name not in cols:
            if default == "NULL":
                ddl_default = ""
            else:
                ddl_default = f" DEFAULT {default}"
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type}{ddl_default}"
            else:
                ddl = (
                    f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type}{ddl_default}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info(f"Added users.{col_name}")


def _add_agent_drizzle_columns(db_engine, inspector, table_name: str, is_sqlite: bool) -> None:
    """Add columns to agents table to match Drizzle schema."""
    columns = {c["name"]: c for c in inspector.get_columns(table_name)}
    cols = set(columns)

    new_columns = [
        ("uuid", "VARCHAR(36)", "NULL"),
        ("api_key_hash", "VARCHAR(128)", "NULL"),
        ("metadata", "TEXT", "NULL"),
        ("rate_limit_tier", "VARCHAR(20)", "'free'"),
        ("total_requests", "INTEGER", "0"),
        ("total_swaps", "INTEGER", "0"),
        ("updated_at", "TIMESTAMP", "NULL"),
        # Crypto-native subscription overlay (api-ts resolves effective tier from these).
        ("subscription_tier", "VARCHAR(20)", "NULL"),
        ("subscription_expires_at", "TIMESTAMP", "NULL"),
        # Every Drizzle select on agents reads these two. A database the Python side
        # created first (or api-ts run with SKIP_SCHEMA_SYNC=true) gets them only here.
        ("organization_id", "VARCHAR(36)" if is_sqlite else "UUID", "NULL"),
        ("last_active_at", "TIMESTAMP", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # api-ts inserts leave is_active and uuid to the database, but a table created by
    # the Python models has no server default for them, so new agents got NULL and a
    # NULL is_active reads as inactive (401 on a fresh key). Only acts where the
    # default is missing; a deliberately deactivated agent is FALSE, never NULL.
    if not is_sqlite:
        for col_name, default in (("is_active", "TRUE"), ("uuid", "gen_random_uuid()")):
            if (columns.get(col_name) or {}).get("default") is not None:
                continue
            with db_engine.begin() as conn:
                conn.execute(
                    text(f"ALTER TABLE {table_name} ALTER COLUMN {col_name} SET DEFAULT {default}")
                )
                conn.execute(
                    text(f"UPDATE {table_name} SET {col_name} = {default} WHERE {col_name} IS NULL")
                )

    # Unique index on uuid
    with db_engine.begin() as conn:
        conn.execute(
            text(
                f"CREATE UNIQUE INDEX IF NOT EXISTS ux_{table_name}_uuid " f"ON {table_name}(uuid)"
            )
        )


def _add_auth_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the auth_refresh_tokens table (H13 refresh tokens) idempotently."""
    try:
        from bot.models.auth import RefreshToken

        if not inspector.has_table(RefreshToken.__tablename__):
            RefreshToken.__table__.create(bind=db_engine)
            logger.info(f"Created {RefreshToken.__tablename__} table")
    except Exception as e:
        logger.warning(f"Failed to create auth_refresh_tokens table: {e}")


def _add_staking_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create SUWP staking tables (token_claims, staking_positions, distribution_epochs, epoch_rewards) idempotently."""
    try:
        from bot.models.token_staking import (
            TokenClaim,
            StakingPosition,
            DistributionEpoch,
            EpochReward,
        )

        for model in (TokenClaim, StakingPosition, DistributionEpoch, EpochReward):
            if not inspector.has_table(model.__tablename__):
                model.__table__.create(bind=db_engine)
                logger.info(f"Created {model.__tablename__} table")
    except Exception as e:
        logger.warning(f"Failed to create staking tables: {e}")


def _add_hyperliquid_ecosystem_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create HyperLiquid ecosystem tables (staking, vaults, TWAP) idempotently."""
    try:
        from bot.models.hl_ecosystem import HLStakeRecord, HLVaultPosition, HLTwapOrder

        for model in (HLStakeRecord, HLVaultPosition, HLTwapOrder):
            if not inspector.has_table(model.__tablename__):
                model.__table__.create(bind=db_engine)
                logger.info(f"Created {model.__tablename__} table")
    except Exception as e:
        logger.warning(f"Failed to create HyperLiquid ecosystem tables: {e}")


def _add_cctp_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the CCTP deposit-relay tables idempotently.

    Money-path note: bot.models.cctp.CctpGenericDeposit was previously ONLY
    ever created as a side effect of api/main.py importing
    bot.services.cctp_generic_relayer before init_db ran. Any entrypoint that
    calls init_db without that import (bot-only process, worker, script,
    test bootstrap) silently skipped this table -- and record_burn() would
    then raise "relation does not exist" on a burn that already landed
    on-chain, i.e. an unrecoverable burn. Both models are now created here
    explicitly, and a creation failure is logged loudly (not swallowed to a
    generic warning) because that failure mode is unmintable USDC.
    """
    from bot.models.cctp import CctpDeposit, CctpGenericDeposit

    for model in (CctpDeposit, CctpGenericDeposit):
        try:
            if not inspector.has_table(model.__tablename__):
                model.__table__.create(bind=db_engine)
                logger.info(f"Created {model.__tablename__} table")
        except Exception as e:
            logger.error(
                f"CRITICAL: failed to create {model.__tablename__} table -- CCTP burns "
                f"recorded against this table will raise and cannot be relayed until this "
                f"is fixed: {e}"
            )


def _add_bridge_transfer_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the user-facing bridge_transfers table idempotently.

    Same reasoning as _add_cctp_tables: the row is created before the user
    signs anything, so if the table is missing the build call fails and no
    transaction is broadcast. That is the safe direction, but it is a hard
    outage for the bridge flow, so log a creation failure loudly rather than
    letting it pass as a warning.
    """
    from bot.models.bridge import BridgeTransfer

    try:
        if not inspector.has_table(BridgeTransfer.__tablename__):
            BridgeTransfer.__table__.create(bind=db_engine)
            logger.info(f"Created {BridgeTransfer.__tablename__} table")
    except Exception as e:
        logger.error(
            f"CRITICAL: failed to create {BridgeTransfer.__tablename__} table -- the bridge "
            f"flow cannot record transfers and will refuse to build them until this is "
            f"fixed: {e}"
        )


def _add_cctp_generic_deposit_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Additive columns for the generic-rail relayer's claim/lease + stall tracking.

    stall_count: transient/insufficient-gas errors (never terminal by count alone).
    claimed_at/claimed_by: lease so two relayer replicas never both broadcast the
        same receiveMessage (SELECT ... FOR UPDATE SKIP LOCKED claim, see
        CctpGenericRelayer._pending).
    """
    table = "cctp_generic_deposits"
    if not inspector.has_table(table):
        return
    try:
        cols = {c["name"] for c in inspector.get_columns(table)}
        additions = [
            ("stall_count", "INTEGER DEFAULT 0"),
            ("claimed_at", "TIMESTAMP"),
            ("claimed_by", "VARCHAR(120)"),
        ]
        with db_engine.begin() as conn:
            for name, coltype in additions:
                if name in cols:
                    continue
                if is_sqlite:
                    ddl = f"ALTER TABLE {table} ADD COLUMN {name} {coltype}"
                else:
                    ddl = f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {name} {coltype}"
                conn.execute(text(ddl))
                logger.info(f"Added {table}.{name}")
    except Exception as e:
        logger.error(
            f"CRITICAL: failed to add claim/stall columns to {table}: {e} -- the generic "
            "CCTP relayer's replica-safety and backoff logic will not work correctly until "
            "this is fixed."
        )


def _add_user_region_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add users.region (ISO-3166 alpha-2) for region-gated features, idempotently."""
    try:
        cols = {c["name"] for c in inspector.get_columns("users")}
        if "region" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE users ADD COLUMN region VARCHAR(8)"
            else:
                ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS region VARCHAR(8)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added users.region")
    except Exception as e:
        logger.warning(f"Failed to add users.region: {e}")


def _add_user_language_preference_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add users.language_preference for persisting locale choice, idempotently."""
    try:
        cols = {c["name"] for c in inspector.get_columns("users")}
        if "language_preference" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE users ADD COLUMN language_preference VARCHAR(10) DEFAULT 'en'"
            else:
                ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS language_preference VARCHAR(10) DEFAULT 'en'"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added users.language_preference")
    except Exception as e:
        logger.warning(f"Failed to add users.language_preference: {e}")


def _add_user_llm_model_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add users.llm_model for per-user LLM model preference, idempotently."""
    try:
        cols = {c["name"] for c in inspector.get_columns("users")}
        if "llm_model" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE users ADD COLUMN llm_model VARCHAR(64)"
            else:
                ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS llm_model VARCHAR(64)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added users.llm_model")
    except Exception as e:
        logger.warning(f"Failed to add users.llm_model: {e}")


def _add_treasury_tables_and_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Create treasury_positions table and add vault columns to distribution_epochs."""
    try:
        from bot.models.token_staking import TreasuryPosition

        if not inspector.has_table("treasury_positions"):
            TreasuryPosition.__table__.create(bind=db_engine)
            logger.info("Created treasury_positions table")
    except Exception as e:
        logger.warning(f"Failed to create treasury_positions table: {e}")

    if "distribution_epochs" in set(inspector.get_table_names()):
        cols = {c["name"] for c in inspector.get_columns("distribution_epochs")}
        new_columns = [
            ("direct_fees_usdc", "NUMERIC(18,6)"),
            ("treasury_yield_usdc", "NUMERIC(18,6)"),
            ("total_staker_usdc", "NUMERIC(18,6)"),
            ("treasury_aum_usdc", "NUMERIC(18,6)"),
        ]
        for col_name, col_type in new_columns:
            if col_name not in cols:
                if is_sqlite:
                    ddl = f"ALTER TABLE distribution_epochs ADD COLUMN {col_name} {col_type}"
                else:
                    ddl = f"ALTER TABLE distribution_epochs ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
                try:
                    with db_engine.begin() as conn:
                        conn.execute(text(ddl))
                    logger.info(f"Added distribution_epochs.{col_name}")
                except Exception as e:
                    logger.warning(f"Could not add {col_name}: {e}")


def _add_savings_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the savings_events audit table (Aave V3 deposit/withdraw log)."""
    try:
        from bot.models.savings import SavingsEvent

        if not inspector.has_table("savings_events"):
            SavingsEvent.__table__.create(bind=db_engine)
            logger.info("Created savings_events table")
    except Exception as e:
        logger.warning(f"Failed to create savings_events table: {e}")


def _add_savings_events_venue_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add savings_events.venue (nullable) so /earn can log a short, fixed
    action ("deposit"/"withdraw") that fits the existing action VARCHAR(16)
    while still carrying vault attribution. See bot/handlers/earn.py._log_event.
    """
    try:
        cols = [c["name"] for c in inspector.get_columns("savings_events")]
        if "venue" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE savings_events ADD COLUMN venue VARCHAR(32)"
            else:
                ddl = "ALTER TABLE savings_events ADD COLUMN IF NOT EXISTS venue VARCHAR(32)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added savings_events.venue")
    except Exception as e:
        logger.warning(f"Could not add savings_events.venue: {e}")


def _add_btc_swap_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the btc_swaps table (Atomiq BTC bridge swaps) idempotently."""
    try:
        from bot.models.btc_swap import BtcSwap

        if not inspector.has_table("btc_swaps"):
            BtcSwap.__table__.create(bind=db_engine)
            logger.info("Created btc_swaps table")
    except Exception as e:
        from sqlalchemy.exc import OperationalError

        if isinstance(e, OperationalError) or "already exists" in str(e).lower():
            logger.warning(f"Failed to create btc_swaps table: {e}")
        else:
            logger.exception("Failed to create btc_swaps table")


def _add_btc_swap_v2_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add escrow_address + last_error columns to btc_swaps idempotently."""
    if not inspector.has_table("btc_swaps"):
        return
    cols = {c["name"] for c in inspector.get_columns("btc_swaps")}
    for col_name in ("escrow_address", "last_error"):
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE btc_swaps ADD COLUMN {col_name} TEXT"
            else:
                ddl = f"ALTER TABLE btc_swaps ADD COLUMN IF NOT EXISTS {col_name} TEXT"
            try:
                with db_engine.begin() as conn:
                    conn.execute(text(ddl))
                logger.info(f"Added btc_swaps.{col_name}")
            except Exception as e:
                logger.warning(f"Could not add btc_swaps.{col_name}: {e}")


def _add_btc_swap_dst_chain_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add dst_chain column to btc_swaps (Citrea deposit destinations) idempotently."""
    if not inspector.has_table("btc_swaps"):
        return
    cols = {c["name"] for c in inspector.get_columns("btc_swaps")}
    if "dst_chain" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE btc_swaps ADD COLUMN dst_chain VARCHAR(32)"
        else:
            ddl = "ALTER TABLE btc_swaps ADD COLUMN IF NOT EXISTS dst_chain VARCHAR(32)"
        try:
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info("Added btc_swaps.dst_chain")
        except Exception as e:
            logger.warning(f"Could not add btc_swaps.dst_chain: {e}")


def _add_morpho_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the morpho_positions table (borrow-position health watchlist)."""
    try:
        from bot.models.morpho import MorphoPosition

        if not inspector.has_table("morpho_positions"):
            MorphoPosition.__table__.create(bind=db_engine)
            logger.info("Created morpho_positions table")
    except Exception as e:
        logger.warning(f"Failed to create morpho_positions table: {e}")


def _add_performance_indexes(db_engine, inspector, is_sqlite: bool) -> None:
    """Add indexes for high-traffic query patterns."""
    indexes = [
        ("ix_swap_transactions_user_id", "swap_transactions", "user_id"),
        ("ix_swap_transactions_user_created", "swap_transactions", "user_id, created_at DESC"),
        ("ix_swap_transactions_status", "swap_transactions", "status"),
        ("ix_agents_is_active", "agents", "is_active"),
        # Added by audit — pollers and services do full-table scans without these
        ("ix_swap_transactions_tx_hash", "swap_transactions", "tx_hash"),
        ("ix_wallets_user_id_id", "wallets", "user_id, id"),
        ("ix_referral_rewards_referral_id", "referral_rewards", "referral_id"),
        ("ix_limit_orders_user_id_status", "limit_orders", "user_id, status"),
        ("ix_dca_orders_status_next", "dca_orders", "status, next_execution_at"),
        ("ix_advanced_price_alerts_active", "advanced_price_alerts", "is_active, is_triggered"),
    ]
    for idx_name, table, columns in indexes:
        try:
            tables = set(inspector.get_table_names())
            if table in tables:
                with db_engine.begin() as conn:
                    if db_engine.dialect.name == "postgresql":
                        # Even when the index exists this waits for writers on the table.
                        conn.execute(text("SET LOCAL lock_timeout = '3s'"))
                    conn.execute(
                        text(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table}({columns})")
                    )
        except Exception:
            pass  # Index may already exist or table missing


def _add_performance_indexes_v2(db_engine, inspector, is_sqlite: bool) -> None:
    """Add second batch of indexes for high-traffic query patterns."""
    indexes = [
        ("ix_wallets_user_id_is_active", "wallets", "user_id, is_active"),
        ("ix_users_referred_by_user_id", "users", "referred_by_user_id"),
        ("ix_trader_profiles_public_rank", "trader_profiles", "is_public, rank_score"),
        ("ix_user_points_xp", "user_points", "xp"),
        ("ix_fee_transactions_collected", "fee_transactions", "collected"),
        ("ix_copy_follows_trader_id_is_active", "copy_follows", "trader_id, is_active"),
    ]
    for idx_name, table, columns in indexes:
        try:
            tables = set(inspector.get_table_names())
            if table in tables:
                with db_engine.begin() as conn:
                    conn.execute(
                        text(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table}({columns})")
                    )
        except Exception:
            pass  # Index may already exist or table missing


def _add_security_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create security tables (audit_logs, withdrawal_whitelist, backup_codes, spend_events) idempotently."""
    try:
        from bot.models.security import AuditLog, WithdrawalWhitelist, BackupCode, SpendEvent

        for model in (AuditLog, WithdrawalWhitelist, BackupCode, SpendEvent):
            if not inspector.has_table(model.__tablename__):
                model.__table__.create(bind=db_engine)
                logger.info(f"Created {model.__tablename__} table")
    except Exception as e:
        logger.warning(f"Failed to create security tables: {e}")


def _add_recovery_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create social-recovery tables (recovery_requests) idempotently."""
    try:
        from bot.models.recovery import RecoveryRequest

        if not inspector.has_table(RecoveryRequest.__tablename__):
            RecoveryRequest.__table__.create(bind=db_engine)
            logger.info("Created recovery_requests table")
    except Exception as e:
        logger.warning(f"Failed to create recovery tables: {e}")


def _add_phase4_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create Phase 4 tables (perps, points rewards) idempotently."""
    try:
        from bot.models.perps import PerpPosition, PerpOrder, HyperLiquidAccount
        from bot.models.token import PointsTier, FeeDiscount

        for model in (PerpPosition, PerpOrder, HyperLiquidAccount, PointsTier, FeeDiscount):
            if not inspector.has_table(model.__tablename__):
                model.__table__.create(bind=db_engine)
                logger.info(f"Created {model.__tablename__} table")
    except Exception as e:
        logger.warning(f"Failed to create Phase 4 tables: {e}")


def _add_subscription_started_at(db_engine, inspector, is_sqlite: bool) -> None:
    """Add started_at column to subscriptions table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("subscriptions")}
    if "started_at" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE subscriptions ADD COLUMN started_at TIMESTAMP"
        else:
            ddl = "ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS started_at TIMESTAMP"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_subscription_stripe_customer_id(db_engine, inspector, is_sqlite: bool) -> None:
    """Add stripe_customer_id to subscriptions idempotently.

    api-ts stamps this from the Stripe checkout webhook so the web dashboard can
    open a Stripe billing portal session (invoices, payment methods, cancel).
    `subscriptions` is python-owned, so the column is added here rather than by
    drizzle-kit.
    """
    cols = {c["name"] for c in inspector.get_columns("subscriptions")}
    if "stripe_customer_id" in cols:
        return

    if is_sqlite:
        ddl = "ALTER TABLE subscriptions ADD COLUMN stripe_customer_id VARCHAR(64)"
    else:
        ddl = "ALTER TABLE subscriptions " "ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(64)"
    with db_engine.begin() as conn:
        conn.execute(text(ddl))
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_subscriptions_stripe_customer_id "
                "ON subscriptions (stripe_customer_id)"
            )
        )


def _add_audit_org_agent_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add org_id / agent_id columns + indexes to audit_logs idempotently.

    api-ts (PolicyService / auditLog) writes these for the org-scoped audit
    trail. audit_logs is python-owned, so the columns are added here rather
    than via drizzle (which is scoped away from python tables).
    """
    cols = {c["name"] for c in inspector.get_columns("audit_logs")}

    new_columns = [
        ("org_id", "UUID" if not is_sqlite else "VARCHAR(36)"),
        ("agent_id", "VARCHAR(64)"),
    ]

    for col_name, col_type in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE audit_logs ADD COLUMN {col_name} {col_type}"
            else:
                ddl = f"ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # Indexes for enterprise org-wide / per-agent audit queries.
    if not is_sqlite:
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS audit_logs_org_created_idx "
                    "ON audit_logs (org_id, created_at)"
                )
            )
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS audit_logs_agent_created_idx "
                    "ON audit_logs (agent_id, created_at)"
                )
            )


def _add_discord_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add Discord user linking columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    new_columns = [
        ("discord_id", "VARCHAR(100)", "NULL"),
        ("discord_username", "VARCHAR(255)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _widen_money_columns_to_double(db_engine, inspector, is_sqlite: bool) -> None:
    """Widen the agent-billing money columns from REAL (float4) to DOUBLE PRECISION.

    MONEY-PATH. These were created as REAL, which is a 4-byte float with only
    ~7 significant decimal digits — a 24-bit mantissa. That is not enough for a
    running balance debited in sub-cent amounts. At a ~$100 balance the ULP is
    ~7.6e-6, so each ~$0.000728 LLM debit rounds by up to ~3.8e-6. Over 20k
    debits that bounds the error near $0.076; the expected drift is far smaller
    (a random walk, ~$0.0005) and its DIRECTION is not guaranteed. The number to
    care about is not the typical case but the failure mode: once
    balance/debit exceeds 2**24 — a balance over ~$12,200 — a debit can round to
    a complete no-op and the balance stops decreasing at all. Not reachable
    today, not absurd for a funded enterprise agent.

    Widening is safe and lossless: every float4 is exactly representable as a
    float8, so no value changes and no rewrite of meaning occurs. It does NOT
    make the columns exact — float8 is still binary floating point — but it
    removes the precision loss that is actually reachable at our amounts. The
    exact-integer (micro-dollar) representation is the follow-up; this is the
    part that is safe to ship without touching every read site.

    SQLite has a single REAL type that is already 8-byte, so this is a no-op
    there.

    RUNS AT EVERY BOOT, so it must issue ZERO DDL once migrated. float4 -> float8
    is not binary-coercible, so Postgres rewrites the heap and rebuilds indexes
    under ACCESS EXCLUSIVE. Re-issuing a same-type ALTER is *accepted* by
    Postgres but is not free — it still takes that lock. A queued ACCESS
    EXCLUSIVE blocks every reader behind it, so on a busy agent_credits an
    unconditional ALTER could stall startup past the healthcheck, get the
    container killed, and requeue the same lock on restart — a billing outage in
    a restart loop. Hence: skip when the column is already double precision, and
    bound the wait with lock_timeout so a contended boot fails fast and
    retries later instead of hanging.
    """
    if is_sqlite:
        return

    # (table, columns) — every REAL money column created by the agent-billing
    # DDL above. api_credits is created by SQLAlchemy's Float (already float8),
    # so it is deliberately absent — and it must STAY absent: it is not in
    # api-ts's drizzle tablesFilter, so nothing narrows it.
    targets = {
        "agent_credits": ("balance", "lifetime_purchased", "lifetime_used"),
        "agent_credit_topups": ("amount_usd", "credits_added"),
        # Not an accumulating balance, so precision is not reachable here the
        # same way — included so the column matches its api-ts declaration.
        # A declaration that disagrees with the column is the same class of
        # latent bug this function exists to remove.
        "agent_subscriptions": ("amount_usd",),
    }

    existing = set(inspector.get_table_names())
    pending: list[tuple[str, str]] = []
    for table, columns in targets.items():
        if table not in existing:
            continue
        types = {c["name"]: str(c["type"]).upper() for c in inspector.get_columns(table)}
        for column in columns:
            current = types.get(column)
            if current is None:
                continue
            # Already float8 — the steady state. Emit no DDL at all.
            if "DOUBLE" in current or "FLOAT8" in current:
                continue
            pending.append((table, column))

    if not pending:
        return

    # ALL-OR-NOTHING. Per-column failure would leave a half-migrated table
    # (balance float4, lifetime_used float8) that boots green and is visible
    # only in a startup warning nobody greps — and drizzle would then see a
    # partial mismatch. One transaction, so a timeout rolls back cleanly and the
    # next boot retries the whole set.
    try:
        with db_engine.begin() as conn:
            # Fail fast instead of queueing behind a live debit and taking the
            # service down with us. Unapplied columns are simply retried next boot.
            conn.execute(text("SET LOCAL lock_timeout = '3s'"))
            for table, column in pending:
                conn.execute(
                    text(f"ALTER TABLE {table} ALTER COLUMN {column} TYPE DOUBLE PRECISION")
                )
        logger.info(
            "Widened %d money column(s) to DOUBLE PRECISION: %s",
            len(pending),
            ", ".join(f"{t}.{c}" for t, c in pending),
        )
    except Exception as e:
        # Never crash boot on DDL. Escalated to ERROR with a stable token so it
        # is alertable — a money column silently left at float4 is not a warning.
        logger.error(
            "MONEY_COLUMN_WIDEN_FAILED: could not widen %s to DOUBLE PRECISION: %s",
            ", ".join(f"{t}.{c}" for t, c in pending),
            e,
        )


def _widen_totp_secret(db_engine, inspector, is_sqlite: bool) -> None:
    """Widen users.totp_secret to hold an encrypted secret (~208 chars).

    Older deployments created the column as VARCHAR(64) for a plaintext TOTP
    seed. Encryption-at-rest stores a much longer ciphertext, so Postgres must
    widen the column. SQLite ignores VARCHAR lengths, so this is a no-op there.
    """
    if is_sqlite:
        return
    cols = {c["name"] for c in inspector.get_columns("users")}
    if "totp_secret" not in cols:
        return
    try:
        with db_engine.begin() as conn:
            conn.execute(text("ALTER TABLE users ALTER COLUMN totp_secret TYPE TEXT"))
        logger.info("Widened users.totp_secret to TEXT")
    except Exception as e:
        logger.warning(f"Could not widen users.totp_secret: {e}")


def _encrypt_plaintext_totp_secrets(db_engine, is_sqlite: bool) -> None:
    """Backfill: encrypt any legacy plaintext TOTP secrets in place.

    Idempotent — already-encrypted rows decrypt cleanly and are skipped. This
    remediates the historical plaintext exposure for users who never re-trigger
    a 2FA read. Best-effort: failures are logged, never fatal to startup.

    Fast path (Postgres): a cheap regex EXISTS check runs first. Every row's
    decrypt attempt below pays a real PBKDF2 key derivation (native C++ if the
    compiled core loaded, a much slower pure-Python fallback otherwise)
    regardless of whether it succeeds — so once a deployment's legacy-plaintext
    rows are all healed, the unconditional per-row loop still re-derives a key
    for every totp_secret on every single boot, inside one open transaction,
    with no per-row logging and no timeout. At enough rows (or on the slow
    fallback path) that made this step — and therefore DATABASE_AVAILABLE,
    which gates /health readiness — take minutes, well past Railway's 5-minute
    healthcheck window, with zero log output the whole time it was stuck. The
    EXISTS check below is the exact shape _is_legacy_plaintext_secret tests,
    in SQL: once nothing matches, every remaining row is either already
    correctly encrypted or corrupted, and the loop would do no work either way.
    """
    try:
        from bot.config.settings import settings
        from bot.utils.encryption import encrypt_private_key, decrypt_private_key
    except Exception as e:
        logger.warning(f"Skipping TOTP backfill (imports unavailable): {e}")
        return

    import base64
    import re

    def _is_legacy_plaintext_secret(value) -> bool:
        # Only heal values that actually look like a legacy base32 TOTP secret;
        # never re-encrypt corrupted ciphertext (that would destroy it).
        if not isinstance(value, str) or not re.fullmatch(r"[A-Z2-7]+=*", value):
            return False
        try:
            # Pad to an 8-char boundary first: a genuine secret may be stored
            # unpadded, and b32decode rejects unpadded input.
            padded = value + "=" * (-len(value) % 8)
            base64.b32decode(padded, casefold=False)
        except Exception:
            return False
        return True

    if not is_sqlite:
        try:
            with db_engine.connect() as probe:
                any_candidate = probe.execute(
                    text(
                        "SELECT EXISTS(SELECT 1 FROM users " "WHERE totp_secret ~ '^[A-Z2-7]+=*$')"
                    )
                ).scalar()
            if not any_candidate:
                return
        except Exception as e:
            # Never let the fast path itself block the real migration --
            # fall through to the full (slower but correct) loop below. This
            # is the one path that can silently regress to the exact stall
            # this fix exists to prevent (e.g. a `users` table too large for
            # the probe's own seq scan to finish inside statement_timeout),
            # so it must be visible at prod's default log level, not DEBUG.
            logger.warning(f"TOTP backfill fast-path check failed, running full scan: {e}")

    key = settings.encryption_key
    try:
        with db_engine.begin() as conn:
            rows = conn.execute(
                text("SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL")
            ).fetchall()
            migrated = 0
            skipped = 0
            for row in rows:
                stored = row[1]
                try:
                    decrypt_private_key(stored, key)
                    continue  # already encrypted
                except Exception:
                    pass  # decrypt failed — only heal if it's real plaintext
                if not _is_legacy_plaintext_secret(stored):
                    logger.warning(
                        "User %s TOTP secret failed to decrypt and is not valid "
                        "legacy base32; skipping to avoid corrupting it.",
                        row[0],
                    )
                    skipped += 1
                    continue
                encrypted = encrypt_private_key(stored, key)
                conn.execute(
                    text("UPDATE users SET totp_secret = :s WHERE id = :id"),
                    {"s": encrypted, "id": row[0]},
                )
                migrated += 1
            if migrated or skipped:
                logger.info(
                    "TOTP backfill: encrypted %s legacy plaintext, skipped %s " "corrupted/invalid",
                    migrated,
                    skipped,
                )
    except Exception as e:
        logger.warning(f"TOTP secret backfill skipped: {e}")


def _fix_user_nullability(db_engine, inspector, is_sqlite: bool) -> None:
    """
    Ensure telegram_id is nullable for WhatsApp-only users.

    For Postgres: Uses ALTER COLUMN to drop NOT NULL constraint.
    For SQLite: Column nullability cannot be altered without table recreation.
                New databases are created correctly; existing ones may need manual migration.
    """
    if not is_sqlite:
        try:
            with db_engine.begin() as conn:
                conn.execute(text("ALTER TABLE users ALTER COLUMN telegram_id DROP NOT NULL"))
        except Exception:
            # Column may already be nullable
            pass


def _widen_user_telegram_id(db_engine, inspector, is_sqlite: bool) -> None:
    """Widen users.telegram_id from INTEGER to BIGINT.

    Telegram user IDs now exceed 2^31 (INT4 max), causing
    psycopg2.errors.NumericValueOutOfRange on INSERT. Idempotent: queries
    information_schema and no-ops if the column is already bigint.

    SQLite treats INTEGER as 64-bit storage so no migration is required.
    """
    if is_sqlite:
        return
    try:
        with db_engine.begin() as conn:
            current_type = conn.execute(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_name = 'users' AND column_name = 'telegram_id'"
                )
            ).scalar()
            if current_type == "integer":
                conn.execute(text("ALTER TABLE users ALTER COLUMN telegram_id TYPE BIGINT"))
                logger.info("Widened users.telegram_id from INTEGER to BIGINT")
    except Exception as exc:
        logger.warning(f"Could not widen users.telegram_id to BIGINT: {exc}")


def _add_user_core_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add core User model columns that may be missing on older deployments."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    new_columns = [
        ("whatsapp_id", "VARCHAR(255)", "NULL"),
        ("default_slippage", "INTEGER", "50"),
        ("notifications_enabled", "BOOLEAN", "TRUE"),
        # recovery_email had no migration; an api-ts drizzle push --force dropped it from
        # the shared DB, so passkey register/complete (and any User SELECT) 500'd with
        # "column users.recovery_email does not exist". Restore it idempotently.
        ("recovery_email", "VARCHAR(255)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _reconcile_user_columns(db_engine, is_sqlite: bool) -> None:
    """Add any User-model column missing from the live ``users`` table.

    The shared Postgres has had python-owned columns (recovery_email,
    recovery_setup_at, …) dropped by api-ts ``drizzle-kit push --force``. Rather than
    chase each one with a bespoke migration, add any column the SQLAlchemy model
    declares but the table lacks — as NULLABLE, best-effort, per-column guarded — so a
    plain ``SELECT * FROM users`` (every User query) can never 500 on a missing column.
    """
    from bot.models.user import User

    try:
        insp = inspect(db_engine)  # fresh inspector: reflect columns added earlier this run
        existing = {c["name"] for c in insp.get_columns("users")}
    except Exception as e:
        logger.warning(f"_reconcile_user_columns: could not read users columns: {e}")
        return

    for col in User.__table__.columns:
        if col.name in existing:
            continue
        try:
            coltype = col.type.compile(dialect=db_engine.dialect)
            if is_sqlite:
                ddl = f'ALTER TABLE users ADD COLUMN "{col.name}" {coltype}'
            else:
                ddl = f'ALTER TABLE users ADD COLUMN IF NOT EXISTS "{col.name}" {coltype}'
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.warning(f"Reconciled missing users column: {col.name} {coltype}")
        except Exception as e:
            logger.warning(f"_reconcile_user_columns: could not add {col.name}: {e}")


def _add_tos_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add Terms of Service columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    new_columns = [
        ("tos_accepted", "BOOLEAN", "FALSE"),
        ("tos_accepted_at", "TIMESTAMP", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_referral_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add referral tracking columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    # Columns for quick referral stats access (denormalized for performance)
    new_columns = [
        ("referred_by_user_id", "INTEGER", "NULL"),
        ("total_referral_rewards", "FLOAT", "0.0"),
        ("referral_count", "INTEGER", "0"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_push_token_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add push notification token column to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    if "push_token" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE users ADD COLUMN push_token VARCHAR(255) DEFAULT NULL"
        else:
            ddl = "ALTER TABLE users ADD COLUMN IF NOT EXISTS push_token VARCHAR(255) DEFAULT NULL"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_passkey_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add terminal passkey lookup columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    new_columns = [
        ("passkey_credential_id", "VARCHAR(512)", "NULL"),
        ("passkey_user_handle", "VARCHAR(255)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    with db_engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_users_passkey_credential_id "
                "ON users(passkey_credential_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_users_passkey_user_handle "
                "ON users(passkey_user_handle)"
            )
        )


def _add_user_settings_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add panic sell and 2FA columns to users table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("users")}

    new_columns = [
        ("panic_sell_enabled", "BOOLEAN", "FALSE"),
        ("two_fa_enabled", "BOOLEAN", "FALSE"),
        ("totp_secret", "VARCHAR(64)", "NULL"),
        ("two_fa_threshold", "INTEGER", "1000"),
        ("gas_mode", "VARCHAR(10)", "'auto'"),  # read/written by api-ts (webapp gas settings)
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE users ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_referral_tier_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add referral_tier column to referral_rewards table idempotently."""
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    if "referral_rewards" not in tables:
        return

    cols = {c["name"] for c in inspector.get_columns("referral_rewards")}

    if "referral_tier" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE referral_rewards ADD COLUMN referral_tier INTEGER DEFAULT 1"
        else:
            ddl = "ALTER TABLE referral_rewards ADD COLUMN IF NOT EXISTS referral_tier INTEGER DEFAULT 1"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_referral_referee_id_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Give a legacy ``referrals`` table the columns bot/models/referral.py reads (idempotent).

    A table created by the api-ts schema names the referred user ``referred_id`` and has no
    ``is_active``; the ORM model reads ``referee_id`` and ``is_active``, so every ORM query on
    it failed. Adds both, copies referred_id into referee_id, and (Postgres) relaxes the
    legacy NOT NULL so inserts that only set referee_id succeed. referred_id is kept.

    Last, in its own transaction, referee_id gets the unique index the ORM model declares
    (one referrer per user). If duplicates already exist they are logged and left alone, and
    the index is a plain one. A lock wait is cut off after 3 s, and the next boot retries.
    """
    try:
        if "referrals" not in set(inspector.get_table_names()):
            return
        cols = {c["name"]: c for c in inspector.get_columns("referrals")}
        exists = "" if is_sqlite else "IF NOT EXISTS "
        true = "1" if is_sqlite else "TRUE"

        with db_engine.begin() as conn:
            if not is_sqlite:
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
            if "referee_id" not in cols:
                conn.execute(text(f"ALTER TABLE referrals ADD COLUMN {exists}referee_id INTEGER"))
            if "is_active" not in cols:
                conn.execute(
                    text(
                        f"ALTER TABLE referrals ADD COLUMN {exists}is_active BOOLEAN DEFAULT {true}"
                    )
                )
            if "referred_id" in cols:
                conn.execute(
                    text(
                        "UPDATE referrals SET referee_id = referred_id"
                        " WHERE referee_id IS NULL AND referred_id IS NOT NULL"
                    )
                )
                if not is_sqlite and not cols["referred_id"].get("nullable", True):
                    conn.execute(
                        text("ALTER TABLE referrals ALTER COLUMN referred_id DROP NOT NULL")
                    )
        if "referee_id" not in cols:
            logger.info("Added referrals.referee_id (copied from referred_id)")
    except Exception as e:
        logger.warning(f"Failed to reconcile referrals.referee_id: {e}")
        return

    try:
        # A new inspector: the one passed in has cached the table as it was.
        fresh = inspect(db_engine)
        unique = [c["column_names"] for c in fresh.get_unique_constraints("referrals")]
        unique += [i["column_names"] for i in fresh.get_indexes("referrals") if i["unique"]]
        if ["referee_id"] in unique:
            return
        with db_engine.begin() as conn:
            if not is_sqlite:
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
            duplicated = conn.execute(
                text(
                    "SELECT COUNT(*) FROM (SELECT referee_id FROM referrals"
                    " WHERE referee_id IS NOT NULL"
                    " GROUP BY referee_id HAVING COUNT(*) > 1) AS d"
                )
            ).scalar()
            if duplicated:
                logger.warning(
                    "referrals.referee_id is not unique: %s user(s) have more than one referral "
                    "row. Remove the extra rows, and the next start adds the unique index.",
                    duplicated,
                )
                conn.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_referrals_referee_id"
                        " ON referrals(referee_id)"
                    )
                )
            else:
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS ux_referrals_referee_id"
                        " ON referrals(referee_id)"
                    )
                )
    except Exception as e:
        logger.warning(f"Failed to index referrals.referee_id: {e}")


def _add_referral_v2_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add Referral v2 columns to referrals, referral_codes, and referral_payouts (idempotent)."""
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    # referrals.referee_swap_rebate_remaining — first-5-swaps 10% fee rebate counter.
    # IMPORTANT: The column DEFAULT 5 applies to NEW rows only. All rows that existed
    # before this deploy are backfilled to 0 in the same transaction so pre-existing
    # referees do not receive a free rebate retroactively. Only referees whose Referral
    # row is created AFTER this migration (i.e. new sign-ups) get the default of 5.
    if "referrals" in tables:
        cols = {c["name"] for c in inspector.get_columns("referrals")}
        if "referee_swap_rebate_remaining" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE referrals ADD COLUMN referee_swap_rebate_remaining INTEGER DEFAULT 5"
            else:
                ddl = "ALTER TABLE referrals ADD COLUMN IF NOT EXISTS referee_swap_rebate_remaining INTEGER DEFAULT 5"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
                # Backfill all existing rows to 0 — they were created before the rebate
                # feature and must not receive the 5-swap discount retroactively.
                # This UPDATE runs only once: the outer `if col not in cols` guard is
                # skipped on subsequent deploys once the column exists.
                conn.execute(text("UPDATE referrals SET referee_swap_rebate_remaining = 0"))

    # referral_codes.referrer_tier — volume-milestone tier (standard/power/elite)
    if "referral_codes" in tables:
        cols = {c["name"] for c in inspector.get_columns("referral_codes")}
        if "referrer_tier" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE referral_codes ADD COLUMN referrer_tier VARCHAR(20) DEFAULT 'standard'"
            else:
                ddl = "ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS referrer_tier VARCHAR(20) DEFAULT 'standard'"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    _add_legacy_referral_stat_columns(db_engine, inspector, tables, is_sqlite)

    # referral_payouts.needs_review — large-claim flag (>$500 held for manual review)
    if "referral_payouts" in tables:
        cols = {c["name"] for c in inspector.get_columns("referral_payouts")}
        if "needs_review" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE referral_payouts ADD COLUMN needs_review BOOLEAN DEFAULT FALSE"
            else:
                ddl = "ALTER TABLE referral_payouts ADD COLUMN IF NOT EXISTS needs_review BOOLEAN DEFAULT FALSE"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # referral_rewards.payout_id — FK to referral_payouts; set atomically with is_paid=True
    # so reject_referral_claim can find reward rows without timestamp correlation.
    if "referral_rewards" in tables:
        cols = {c["name"] for c in inspector.get_columns("referral_rewards")}
        if "payout_id" not in cols:
            if is_sqlite:
                ddl = "ALTER TABLE referral_rewards ADD COLUMN payout_id INTEGER REFERENCES referral_payouts(id)"
            else:
                ddl = "ALTER TABLE referral_rewards ADD COLUMN IF NOT EXISTS payout_id INTEGER REFERENCES referral_payouts(id)"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
                # Index for reject-path lookup by payout_id
                conn.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS ix_referral_rewards_payout_id "
                        "ON referral_rewards(payout_id)"
                    )
                )


def _add_legacy_referral_stat_columns(db_engine, inspector, tables, is_sqlite: bool) -> None:
    """Add the ORM columns that api-ts-created referral tables lack (idempotent).

    The first Drizzle migration created referral_codes with total_referrals /
    total_rewards and referral_rewards with a status string. bot/models/referral.py
    reads times_used / total_rewards_earned / last_used_at and is_paid / paid_at, so
    every ORM query on such a table failed. Existing totals are carried over when a
    column is first added; the legacy columns are kept.

    MONEY-PATH: is_paid = FALSE makes a reward claimable, so a legacy row counts as
    unpaid only while its status is still 'pending' (or unset).
    """
    new_columns = {
        "referral_codes": [
            ("times_used", "INTEGER DEFAULT 0"),
            ("total_rewards_earned", "FLOAT DEFAULT 0.0"),
            ("last_used_at", "TIMESTAMP"),
        ],
        "referral_rewards": [
            ("is_paid", "BOOLEAN DEFAULT FALSE"),
            ("paid_at", "TIMESTAMP"),
        ],
    }
    # (table, new column) -> (legacy column, copy statement)
    backfills = {
        ("referral_codes", "times_used"): (
            "total_referrals",
            "UPDATE referral_codes SET times_used = total_referrals"
            " WHERE times_used = 0 AND total_referrals > 0",
        ),
        ("referral_codes", "total_rewards_earned"): (
            "total_rewards",
            "UPDATE referral_codes SET total_rewards_earned = total_rewards"
            " WHERE total_rewards_earned = 0 AND total_rewards > 0",
        ),
        ("referral_rewards", "is_paid"): (
            "status",
            "UPDATE referral_rewards SET is_paid = TRUE WHERE status <> 'pending'",
        ),
    }
    if_not_exists = "" if is_sqlite else "IF NOT EXISTS "

    for table, columns in new_columns.items():
        if table not in tables:
            continue
        existing = {c["name"] for c in inspector.get_columns(table)}
        missing = [(name, ddl) for name, ddl in columns if name not in existing]
        if not missing:
            continue
        # One transaction per table: a column is never visible without its backfill.
        with db_engine.begin() as conn:
            for name, ddl in missing:
                conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {if_not_exists}{name} {ddl}"))
                legacy_column, copy_sql = backfills.get((table, name), (None, None))
                if legacy_column in existing:
                    conn.execute(text(copy_sql))
        logger.info(f"Added {table} columns: {', '.join(name for name, _ in missing)}")


def _add_swap_price_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add per-token price columns to swap_transactions for PnL tracking."""
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    new_columns = [
        ("from_token_price_usd", "FLOAT", "NULL"),
        ("to_token_price_usd", "FLOAT", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_swap_realized_output_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add realized (post-fill) output columns to swap_transactions.

    Everything else on the row is the quote's projection, written before the
    transaction was broadcast. These record what actually settled, which is the
    prerequisite for measuring fill-vs-quote accuracy at all.

    Additive and idempotent, per the runtime-migration contract in
    docs/development/migrations.md — existing rows keep NULL, which reads as
    "not observed" rather than "received nothing".
    """
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    new_columns = [
        ("realized_to_amount", "VARCHAR(78)"),
        ("realized_to_amount_usd", "FLOAT"),
    ]

    for col_name, col_type in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type}"
            else:
                ddl = (
                    f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_swap_error_category_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add the classified failure-cause column to swap_transactions.

    Populated from error_guidance.classify_swap_failure for analytics on why
    swaps fail (gas, balance, slippage, simulation revert, timeout, etc.).
    """
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    if "error_category" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE swap_transactions ADD COLUMN error_category VARCHAR(40)"
        else:
            ddl = (
                "ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS error_category VARCHAR(40)"
            )
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_swap_nonce_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add the pre-broadcast EVM identity columns to swap_transactions.

    (sender_address, nonce) is recorded BEFORE send_raw_transaction, so it
    survives the one failure mode that loses tx_hash: the RPC call times out,
    or the process dies, between the broadcast and the hash write. A row with
    no hash cannot be looked up by tx_poller at all (it filters on
    tx_hash IS NOT NULL) and so waited on a human to read the chain — while
    also blocking resume_dca, which refuses while a tranche's swap is UNKNOWN.

    Additive and idempotent. Both columns are nullable with no default: NULL
    means "no nonce identity recorded" (every pre-existing row, plus every
    Solana/Tron row, which have no account nonce), never nonce 0.

    Also backfills the one place a nonce was previously persisted:
    swap_engine's _persist_0x_crosschain_route_data wrote it as
    route_data["intended_nonce"], a JSON blob no index or query could filter
    on. Those rows are migrated into the column here so the poller's
    resolution pass sees them, and the engine now writes the column directly.
    The JSON key is left in place on historical rows rather than rewritten —
    reading it back out is a one-way migration and route_data is otherwise
    untouched by this change.
    """
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    specs = (("sender_address", "VARCHAR(64)"), ("nonce", "INTEGER"))
    added = False
    for col_name, col_type in specs:
        if col_name in cols:
            continue
        if is_sqlite:
            ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type}"
        else:
            ddl = f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))
        added = True

    # Partial index for the poller's hashless-resolution pass. That query is
    # the only reader of these columns and selects a handful of rows out of
    # the whole swap history, so an unqualified index would be mostly dead
    # weight; Postgres can restrict it to exactly the rows that pass.
    try:
        if is_sqlite:
            ddl = (
                "CREATE INDEX IF NOT EXISTS ix_swap_transactions_nonce_unresolved "
                "ON swap_transactions(sender_address, nonce)"
            )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
        else:
            # CONCURRENTLY so this does not hold a write lock on
            # swap_transactions for the length of the build. It runs on the
            # boot path, and swap_transactions is the hottest table there is
            # — blocking inserts on it would stall live swaps while the index
            # builds. CONCURRENTLY cannot run inside a transaction, hence the
            # AUTOCOMMIT isolation level.
            ddl = (
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS "
                "ix_swap_transactions_nonce_unresolved "
                "ON swap_transactions(sender_address, nonce) "
                "WHERE tx_hash IS NULL AND nonce IS NOT NULL"
            )
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
                conn.execute(text(ddl))
    except Exception as e:
        # An index is an optimisation, not a correctness requirement — the
        # poller's pass is bounded by created_at anyway.
        logger.warning("Could not create ix_swap_transactions_nonce_unresolved: %s", e)

    # Backfill route_data["intended_nonce"] -> nonce.
    #
    # Deliberately NOT gated on `added`: if this fails on the single boot that
    # adds the columns — the LIKE scan plus per-row UPDATEs is exactly the
    # shape that trips the 30s statement timeout this engine sets — it would
    # otherwise never be retried on any later boot, and those rows would stay
    # unreachable forever. The `nonce IS NULL` predicate already makes it
    # idempotent, so re-running it every boot is free once it has succeeded.
    #
    # Bounded to rows that actually carry the key, and deliberately NOT given
    # a sender_address:
    # the 0x cross-chain path never recorded one, and inventing it here
    # (e.g. from the user's current wallet) could attribute a nonce to an
    # address that never held it. A nonce with no sender still tells the
    # poller the row is incomplete; resolution requires both, so these rows
    # stay unresolved rather than being resolved against a guess.
    try:
        with db_engine.begin() as conn:
            rows = conn.execute(
                text(
                    "SELECT id, route_data FROM swap_transactions "
                    "WHERE nonce IS NULL AND route_data IS NOT NULL "
                    "AND route_data LIKE '%intended_nonce%'"
                )
            ).fetchall()
            migrated = 0
            for row in rows:
                try:
                    blob = json.loads(row[1] or "{}")
                except (TypeError, ValueError):
                    continue
                value = blob.get("intended_nonce")
                if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                    continue
                conn.execute(
                    text("UPDATE swap_transactions SET nonce = :n WHERE id = :i"),
                    {"n": value, "i": row[0]},
                )
                migrated += 1
            if migrated:
                logger.info("Backfilled %d swap nonce(s) from route_data", migrated)
    except Exception as e:
        logger.warning("Could not backfill swap nonces from route_data: %s", e)


def _add_swap_intended_hash_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add the pre-broadcast transaction hash to swap_transactions.

    An EVM transaction hash is keccak256 of the signed payload, so it is fully
    determined at SIGNING time — one step before send_raw_transaction, which is
    exactly where the hash is lost when the RPC call times out or the process
    dies. Recording it at signing therefore removes both ambiguities the
    (sender_address, nonce) pair added by _add_swap_nonce_columns cannot
    resolve:

      1. A nonce identifies a slot, not a transaction. Most executors send an
         ERC20 approval and re-fetch the nonce for the swap, so a success at
         the recorded nonce may belong to an approval whose swap never
         followed.
      2. If a broadcast never landed, the wallet's next send takes the same
         nonce and passes the (sender, nonce) checks identically.

    A hash is immune to both, so with intended_tx_leg beside it this is what
    lets the poller conclude COMPLETED — which the nonce path deliberately
    never does. The nonce columns stay: they prove the complementary half
    (nonce never consumed, so nothing can land and no funds moved), which
    needs no explorer and which a hash lookup alone cannot tell apart from
    "mined but not yet visible".

    intended_tx_leg ("swap" or "prep") is not optional decoration. A hash says
    WHICH transaction, not which LEG, and executors record on every send — so
    a process killed during an approval's receipt wait leaves the approval's
    mined, successful hash here with no swap ever built. Only a "swap" leg may
    settle an outcome; see SwapTransaction.intended_tx_leg.

    Additive and idempotent, per docs/development/migrations.md. Nullable with
    no default: NULL means "no hash was recorded" on every pre-existing row,
    every non-EVM row, and any send whose recording failed. VARCHAR(66) is
    0x + 64 hex exactly.

    No backfill is possible or attempted. The hash of a transaction that was
    signed before this column existed is not recoverable from anything the
    database kept, so historical hashless rows stay on the nonce path, which is
    precisely why that path is retained rather than replaced.
    """
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    for col_name, col_type in (
        ("intended_tx_hash", "VARCHAR(66)"),
        ("intended_tx_leg", "VARCHAR(16)"),
    ):
        if col_name in cols:
            continue
        if is_sqlite:
            ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type}"
        else:
            ddl = f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))

    # Attempted on every boot, NOT only when the column was just added, and
    # that is deliberate. A database created fresh gets this column from
    # SQLAlchemy's create_all (it is on the model), so the add above is a
    # no-op there — and an index created only in the add branch would exist
    # on every upgraded database and on no new one, which is a schema
    # difference waiting to confuse someone reading a plan. The statement is
    # IF NOT EXISTS, so the steady-state cost is a catalog lookup.
    #
    # Deliberately NOT partial, unlike the nonce index above. Its reader is
    # tx_poller's _hash_claimed_elsewhere, which asks
    #   WHERE (tx_hash IN (...) OR intended_tx_hash IN (...)) AND id != :id
    # for every candidate in a pass. Postgres cannot prove a predicate like
    # "tx_hash IS NULL AND intended_tx_hash IS NOT NULL" from that query, so a
    # partial index would be unusable there and the guard would sequentially
    # scan the whole swap history once per candidate. A plain index on the
    # column is what that lookup can actually use.
    try:
        ddl = (
            "CREATE INDEX IF NOT EXISTS ix_swap_transactions_intended_hash "
            "ON swap_transactions(intended_tx_hash)"
        )
        with db_engine.begin() as conn:
            conn.execute(text(ddl))
    except Exception as e:
        # An index is an optimisation, not a correctness requirement — the
        # poller's pass is bounded by created_at anyway.
        logger.warning("Could not create ix_swap_transactions_intended_hash: %s", e)


def _add_swap_execution_savings_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add execution-savings receipt columns to swap_transactions.

    Persists what the quote race already computed and discarded: how much
    better the winning venue was than the runner-up. `price_improvement_usd`
    is the USD value of that edge (clamped to >=0 by the engine before
    writing); `runner_up_provider` is who the winner beat (NULL when only one
    quote raced). Additive and idempotent, per
    docs/development/migrations.md — existing rows keep NULL, read as
    "not measured" rather than "zero savings".
    """
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    new_columns = [
        ("price_improvement_usd", "FLOAT"),
        ("runner_up_provider", "VARCHAR(50)"),
    ]

    for col_name, col_type in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type}"
            else:
                ddl = (
                    f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_user_settings_mev_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add MEV protection toggle to user_settings table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("user_settings")}

    if "mev_protection_enabled" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE user_settings ADD COLUMN mev_protection_enabled BOOLEAN DEFAULT TRUE"
        else:
            ddl = "ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS mev_protection_enabled BOOLEAN DEFAULT TRUE"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_user_settings_proactive_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add proactive-alerts opt-in flag to user_settings (DEFAULT OFF)."""
    cols = {c["name"] for c in inspector.get_columns("user_settings")}

    if "proactive_alerts_enabled" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE user_settings ADD COLUMN proactive_alerts_enabled BOOLEAN DEFAULT FALSE"
        else:
            ddl = "ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS proactive_alerts_enabled BOOLEAN DEFAULT FALSE"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_quicktrade_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add quick-trade preset columns to user_settings table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("user_settings")}

    new_columns = [
        ("quickbuy_amounts", "VARCHAR(200)", "'0.1,0.5,1,5'"),
        ("first_trade_completed", "BOOLEAN", "FALSE"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = (
                    f"ALTER TABLE user_settings ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                )
            else:
                ddl = f"ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_user_settings_trading_prefs(db_engine, inspector, is_sqlite: bool) -> None:
    """Add trading preference columns to user_settings table idempotently.

    Adds:
    - tx_speed_preset: transaction priority-fee preset (slow/normal/fast), default 'normal'
    - default_output_token: user's preferred sell-to token (e.g. USDC), nullable
    """
    cols = {c["name"] for c in inspector.get_columns("user_settings")}

    new_columns = [
        ("tx_speed_preset", "VARCHAR(10)", "'normal'"),
        ("default_output_token", "VARCHAR(20)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = (
                    f"ALTER TABLE user_settings ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                )
            else:
                ddl = f"ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _is_lock_timeout(error: OperationalError) -> bool:
    """True when Postgres gave up waiting for a lock (SQLSTATE 55P03)."""
    # psycopg2 calls it pgcode, psycopg 3 sqlstate.
    return "55P03" in (getattr(error.orig, "pgcode", None), getattr(error.orig, "sqlstate", None))


def _add_advanced_order_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add advanced order columns to limit_orders table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("limit_orders")}

    new_columns = [
        ("trailing_percent", "FLOAT", "NULL"),
        ("highest_price_seen", "FLOAT", "NULL"),
        ("parent_order_id", "INTEGER", "NULL"),
        ("portion_percent", "FLOAT", "NULL"),
        # Why the order ended without executing — see LimitOrder.error_message.
        # VARCHAR(500) matches the model; both backends accept the unsized
        # form, but keep it explicit so Postgres does not get a TEXT column
        # the model believes is bounded.
        ("error_message", "VARCHAR(500)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE limit_orders ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE limit_orders ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            try:
                with db_engine.begin() as conn:
                    if db_engine.dialect.name == "postgresql":
                        # A table _reconcile_cross_orm_tables found busy is still busy here.
                        # Waiting for statement_timeout would fail the whole schema init.
                        conn.execute(text("SET LOCAL lock_timeout = '3s'"))
                    conn.execute(text(ddl))
            except OperationalError as e:
                if not _is_lock_timeout(e):
                    raise
                logger.warning(
                    "limit_orders is locked by another transaction; its missing columns were "
                    "not added. Features that read them fail until a restart adds them."
                )
                return


def _add_prediction_redeem_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add on-chain redemption columns to prediction_positions idempotently.

    Resolved winning Polymarket positions are surfaced as "Claimable" until the
    user redeems them on-chain (CTF/NegRiskAdapter ``redeemPositions``). These
    columns track that redemption so a claimed position drops off the list and
    its redeem tx is traceable. Additive + idempotent — safe to run repeatedly.
    """
    cols = {c["name"] for c in inspector.get_columns("prediction_positions")}

    new_columns = [
        ("claimed", "BOOLEAN", "FALSE"),
        ("redeem_tx_hash", "VARCHAR(255)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                # SQLite has no boolean literal; 0/NULL map cleanly.
                sqlite_default = "0" if col_type == "BOOLEAN" else default
                ddl = (
                    f"ALTER TABLE prediction_positions ADD COLUMN "
                    f"{col_name} {col_type} DEFAULT {sqlite_default}"
                )
            else:
                ddl = (
                    f"ALTER TABLE prediction_positions ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type} DEFAULT {default}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_encryption_columns(db_engine, inspector, table_name: str, is_sqlite: bool) -> None:
    """Add envelope encryption columns to a wallet table idempotently."""
    cols = {c["name"] for c in inspector.get_columns(table_name)}

    # Columns to add for KMS envelope encryption
    new_columns = [
        ("encryption_scheme", "VARCHAR(50)", "'legacy_fernet_v1'"),
        ("kms_wrapped_dek", "TEXT", "NULL"),
        ("aesgcm_nonce", "VARCHAR(32)", "NULL"),
        ("kms_key_id", "VARCHAR(255)", "NULL"),
        ("key_version", "INTEGER", "1"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_turnkey_columns(
    db_engine, inspector, table_name: str, is_sqlite: bool, include_sub_org: bool = False
) -> None:
    """Add Turnkey wallet infrastructure columns to a wallet table idempotently."""
    cols = {c["name"] for c in inspector.get_columns(table_name)}

    # Columns for Turnkey integration
    new_columns = [
        ("wallet_provider", "VARCHAR(20)", "'local'"),
        ("turnkey_wallet_id", "VARCHAR(100)", "NULL"),
        ("turnkey_account_id", "VARCHAR(100)", "NULL"),
        ("backup_key_exported_at", "TIMESTAMP", "NULL"),
    ]

    # User wallets also need sub-organization tracking
    if include_sub_org:
        new_columns.append(("turnkey_sub_org_id", "VARCHAR(100)", "NULL"))

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


# Migrations that could not apply. Non-empty => /health/ready returns 503 (fail closed).
SCHEMA_FAILURES: dict[str, str] = {}
WALLET_PROOF_DDL_ATTEMPTS = 4


def _add_wallet_ownership_proof_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """wallets.ownership_proof / proof_chain_id / proved_at (mirrors api-ts drizzle 0058). Additive + idempotent.

    The one-time backfill runs ONLY when the proof column is first created. It marks as
    'signin_legacy' (proven, kind/chain unknown) just the rows the web sign-in itself created:
    keyless external/ledger wallet, user.telegram_id NULL, username == web_<addr[:8]> (sol_<addr[:8]>
    for Solana) and it is that user's ONLY wallet. Everything else stays unproven.
    """
    cols = {c["name"] for c in inspector.get_columns("wallets")}
    ts = "TIMESTAMP" if is_sqlite else "TIMESTAMPTZ"
    fresh = "ownership_proof" not in cols
    adds = [("ownership_proof", "VARCHAR(24)"), ("proof_chain_id", "INTEGER"), ("proved_at", ts)]

    # ALTER(s) + backfill in ONE transaction (Postgres DDL is transactional) so a concurrent booter /
    # sign-in cannot slip a row in between; the table lock held by ALTER serialises replicas.
    def _apply() -> None:
        nonlocal adds, fresh
        with db_engine.begin() as conn:
            if not is_sqlite:
                # Serialise replicas booting together; second one re-checks columns under the lock.
                conn.execute(
                    text(
                        "SELECT pg_advisory_xact_lock(hashtext('migrate:wallets_ownership_proof'))"
                    )
                )
                # Read-only catalog check: ADD COLUMN IF NOT EXISTS still takes ACCESS EXCLUSIVE
                # on wallets before checking, so only ALTER when something is really missing.
                existing = {
                    r[0]
                    for r in conn.execute(
                        text(
                            "SELECT column_name FROM information_schema.columns "
                            "WHERE table_name = 'wallets' AND table_schema = current_schema()"
                        )
                    )
                }
                adds = [(n, t) for n, t in adds if n not in existing]
                fresh = "ownership_proof" not in existing
                if not adds:
                    return
                # Fail fast instead of queueing behind a live transaction on wallets. A timeout
                # rolls back the whole transaction (ALTERs + backfill); next boot retries.
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
            for name, typ in adds:
                if is_sqlite and name in cols:
                    continue
                ddl = f"ALTER TABLE wallets ADD COLUMN {name} {typ}"
                if not is_sqlite:
                    ddl = f"ALTER TABLE wallets ADD COLUMN IF NOT EXISTS {name} {typ}"
                conn.execute(text(ddl))
            if fresh and not is_sqlite:
                _backfill_wallet_signin_legacy(conn)

    last_err: Exception | None = None
    for attempt in range(1, WALLET_PROOF_DDL_ATTEMPTS + 1):
        try:
            _apply()
            SCHEMA_FAILURES.pop("wallets_ownership_proof", None)
            return
        except Exception as e:
            if is_sqlite:
                raise
            last_err = e
            logger.warning(
                "WALLET_PROOF_COLUMNS_RETRY: attempt %d/%d failed: %s",
                attempt,
                WALLET_PROOF_DDL_ATTEMPTS,
                e,
            )
            if attempt < WALLET_PROOF_DDL_ATTEMPTS:
                time.sleep(min(2.0 * attempt, 10.0))
    # The Wallet ORM model already maps these columns, so every Wallet query errors until they
    # exist. Fail closed: surface to /health/ready (503) instead of silently continuing.
    SCHEMA_FAILURES["wallets_ownership_proof"] = str(last_err)[:300]
    logger.error(
        "WALLET_PROOF_COLUMNS_FAILED: could not add wallets ownership-proof columns after %d "
        "attempts; readiness will report not-ready: %s",
        WALLET_PROOF_DDL_ATTEMPTS,
        last_err,
    )


def _backfill_wallet_signin_legacy(conn) -> None:
    """One-time backfill; caller runs it in the same transaction that added the column."""
    conn.execute(text("""
                UPDATE wallets w SET ownership_proof = 'signin_legacy', proved_at = w.created_at
                FROM users u
                WHERE u.id = w.user_id AND u.telegram_id IS NULL
                  AND w.ownership_proof IS NULL
                  AND w.wallet_provider IN ('external', 'ledger')
                  AND w.encrypted_private_key IS NULL
                  AND w.turnkey_sub_org_id IS NULL AND w.turnkey_wallet_id IS NULL
                  AND ((w.chain_type = 'evm' AND u.username = 'web_' || left(lower(w.address), 8))
                    OR (w.chain_type = 'solana' AND u.username = 'sol_' || left(w.address, 8)))
                  AND (SELECT count(*) FROM wallets x WHERE x.user_id = w.user_id) = 1
            """))


def _add_internal_wallet_lifecycle_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Lifecycle metadata for internally-provisioned wallets. Additive + idempotent.

    All nullable and unset for the operational hot wallets that predate them, so
    existing deposit/gas-payer rows are untouched by this migration.
    """
    cols = {c["name"] for c in inspector.get_columns("hot_wallets")}

    new_columns = [
        ("purpose", "VARCHAR(200)", "NULL"),
        ("owner", "VARCHAR(100)", "NULL"),
        ("expires_at", "TIMESTAMP", "NULL"),
        ("retired_at", "TIMESTAMP", "NULL"),
        ("retired_reason", "VARCHAR(200)", "NULL"),
        ("retired_by", "VARCHAR(100)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE hot_wallets ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = (
                    f"ALTER TABLE hot_wallets ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type} DEFAULT {default}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # The audit sweep scans by expiry.
    with db_engine.begin() as conn:
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_hot_wallets_expires_at ON hot_wallets(expires_at)")
        )


def _add_swap_agent_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add agent linkage columns to swap_transactions idempotently."""
    cols = {c["name"] for c in inspector.get_columns("swap_transactions")}

    new_columns = [
        ("agent_id", "INTEGER", "NULL"),
        ("agent_uuid", "VARCHAR(36)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE swap_transactions ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))

    # Index for efficient agent swap lookups
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_swap_transactions_agent_id "
                "ON swap_transactions(agent_id)"
            )
        )


def _add_smart_notification_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add smart notification columns to advanced_price_alerts and user_settings idempotently."""
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    # --- advanced_price_alerts: PnL alert fields ---
    if "advanced_price_alerts" in tables:
        cols = {c["name"] for c in inspector.get_columns("advanced_price_alerts")}

        new_columns = [
            ("pnl_threshold_percent", "FLOAT", "NULL"),
            ("token_address", "VARCHAR(100)", "NULL"),
        ]

        for col_name, col_type, default in new_columns:
            if col_name not in cols:
                if is_sqlite:
                    ddl = f"ALTER TABLE advanced_price_alerts ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                else:
                    ddl = f"ALTER TABLE advanced_price_alerts ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
                with db_engine.begin() as conn:
                    conn.execute(text(ddl))

    # --- user_settings: notification preference fields ---
    if "user_settings" in tables:
        cols = {c["name"] for c in inspector.get_columns("user_settings")}

        new_columns = [
            ("quiet_hours_start", "INTEGER", "NULL"),
            ("quiet_hours_end", "INTEGER", "NULL"),
            ("quiet_hours_timezone", "VARCHAR(50)", "'UTC'"),
            ("notification_batching", "BOOLEAN", "TRUE"),
        ]

        for col_name, col_type, default in new_columns:
            if col_name not in cols:
                if is_sqlite:
                    ddl = f"ALTER TABLE user_settings ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                else:
                    ddl = f"ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
                with db_engine.begin() as conn:
                    conn.execute(text(ddl))


def _add_stars_payment_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add Telegram Stars payment columns to x402_payments table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("x402_payments")}

    new_columns = [
        ("payment_method", "VARCHAR(32)", "'crypto'"),
        ("stars_amount", "INTEGER", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = (
                    f"ALTER TABLE x402_payments ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                )
            else:
                ddl = f"ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _create_gamification_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create gamification tables (daily_quests, user_quests, jackpot_pools) idempotently."""
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        # --- daily_quests ---
        if "daily_quests" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS daily_quests (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        date VARCHAR(10) NOT NULL,
                        quest_type VARCHAR(50) NOT NULL,
                        description VARCHAR(255) NOT NULL,
                        target_value INTEGER NOT NULL,
                        points_reward INTEGER NOT NULL,
                        xp_reward INTEGER DEFAULT 0,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS daily_quests (
                        id SERIAL PRIMARY KEY,
                        date VARCHAR(10) NOT NULL,
                        quest_type VARCHAR(50) NOT NULL,
                        description VARCHAR(255) NOT NULL,
                        target_value INTEGER NOT NULL,
                        points_reward INTEGER NOT NULL,
                        xp_reward INTEGER DEFAULT 0,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))

        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_daily_quests_date ON daily_quests(date)"))

        # --- user_quests ---
        if "user_quests" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS user_quests (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL REFERENCES users(id),
                        quest_id INTEGER NOT NULL REFERENCES daily_quests(id),
                        progress INTEGER DEFAULT 0,
                        is_completed BOOLEAN DEFAULT FALSE,
                        completed_at DATETIME,
                        claimed BOOLEAN DEFAULT FALSE,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS user_quests (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER NOT NULL REFERENCES users(id),
                        quest_id INTEGER NOT NULL REFERENCES daily_quests(id),
                        progress INTEGER DEFAULT 0,
                        is_completed BOOLEAN DEFAULT FALSE,
                        completed_at TIMESTAMP,
                        claimed BOOLEAN DEFAULT FALSE,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))

        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_user_quests_user_id ON user_quests(user_id)")
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_user_quests_user_quest ON user_quests(user_id, quest_id)"
            )
        )

        # --- jackpot_pools ---
        if "jackpot_pools" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS jackpot_pools (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        date VARCHAR(10) NOT NULL UNIQUE,
                        total_pool_usd FLOAT DEFAULT 0.0,
                        winner_user_id INTEGER REFERENCES users(id),
                        winner_payout_usd FLOAT,
                        is_drawn BOOLEAN DEFAULT FALSE,
                        drawn_at DATETIME,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS jackpot_pools (
                        id SERIAL PRIMARY KEY,
                        date VARCHAR(10) NOT NULL UNIQUE,
                        total_pool_usd FLOAT DEFAULT 0.0,
                        winner_user_id INTEGER REFERENCES users(id),
                        winner_payout_usd FLOAT,
                        is_drawn BOOLEAN DEFAULT FALSE,
                        drawn_at TIMESTAMP,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))

        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_jackpot_pools_date ON jackpot_pools(date)")
        )


def _create_agent_billing_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create agent pay-per-call billing tables idempotently.

    Backs the x402 prepaid-credit metering + crypto-native subscription surface
    (api-ts middleware/x402Payment.ts and routes/agent.ts). These are defined in
    api-ts's Drizzle schema, but drizzle-kit is tablesFilter-scoped away from
    shared/python-owned tables, so python-api (the authority for the shared DB)
    must create them here. Additive + idempotent.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        # --- agent_credits (prepaid balance; 1 credit ~= $0.001 USD) ---
        if "agent_credits" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_credits (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        agent_id INTEGER NOT NULL UNIQUE,
                        balance REAL NOT NULL DEFAULT 0,
                        lifetime_purchased REAL NOT NULL DEFAULT 0,
                        lifetime_used REAL NOT NULL DEFAULT 0,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_credits (
                        id SERIAL PRIMARY KEY,
                        agent_id INTEGER NOT NULL UNIQUE,
                        balance DOUBLE PRECISION NOT NULL DEFAULT 0,
                        lifetime_purchased DOUBLE PRECISION NOT NULL DEFAULT 0,
                        lifetime_used DOUBLE PRECISION NOT NULL DEFAULT 0,
                        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
                        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
                    )
                """))

        # --- agent_credit_topups (on-chain USDC topup ledger; idempotent on tx_hash) ---
        if "agent_credit_topups" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_credit_topups (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        agent_id INTEGER NOT NULL,
                        tx_hash VARCHAR(128) NOT NULL UNIQUE,
                        chain VARCHAR(32) NOT NULL DEFAULT 'base',
                        amount_usd REAL NOT NULL,
                        credits_added REAL NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_credit_topups (
                        id SERIAL PRIMARY KEY,
                        agent_id INTEGER NOT NULL,
                        tx_hash VARCHAR(128) NOT NULL UNIQUE,
                        chain VARCHAR(32) NOT NULL DEFAULT 'base',
                        amount_usd DOUBLE PRECISION NOT NULL,
                        credits_added DOUBLE PRECISION NOT NULL,
                        created_at TIMESTAMP NOT NULL DEFAULT NOW()
                    )
                """))

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_agent_credit_topups_agent_id "
                "ON agent_credit_topups(agent_id)"
            )
        )

        # --- agent_subscriptions (USDC -> time-bound tier; idempotent on tx_hash) ---
        if "agent_subscriptions" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_subscriptions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        agent_id INTEGER NOT NULL UNIQUE,
                        tier VARCHAR(20) NOT NULL,
                        tx_hash VARCHAR(128) NOT NULL UNIQUE,
                        chain VARCHAR(32) NOT NULL DEFAULT 'base',
                        amount_usd REAL NOT NULL,
                        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        expires_at DATETIME NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS agent_subscriptions (
                        id SERIAL PRIMARY KEY,
                        agent_id INTEGER NOT NULL UNIQUE,
                        tier VARCHAR(20) NOT NULL,
                        tx_hash VARCHAR(128) NOT NULL UNIQUE,
                        chain VARCHAR(32) NOT NULL DEFAULT 'base',
                        amount_usd DOUBLE PRECISION NOT NULL,
                        started_at TIMESTAMP NOT NULL DEFAULT NOW(),
                        expires_at TIMESTAMP NOT NULL,
                        created_at TIMESTAMP NOT NULL DEFAULT NOW()
                    )
                """))

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_agent_subscriptions_agent_id "
                "ON agent_subscriptions(agent_id)"
            )
        )


def _create_recurring_subscriptions_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the recurring_subscriptions table idempotently.

    Backs true crypto auto-renew via Base Spend Permissions (api-ts
    lib/spendPermission.ts + RecurringBillingService). Stores the user-signed
    SpendPermission + signature so the operator can periodically call spend().
    Amounts/timestamps that exceed JS/SQL int range (uint160/uint256) are stored
    as decimal strings. Additive + idempotent (authoritative shared-DB path).
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "recurring_subscriptions" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS recurring_subscriptions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER,
                        agent_id INTEGER,
                        account VARCHAR(64) NOT NULL,
                        spender VARCHAR(64) NOT NULL,
                        token VARCHAR(64) NOT NULL,
                        allowance VARCHAR(80) NOT NULL,
                        period_seconds INTEGER NOT NULL,
                        start_ts INTEGER NOT NULL,
                        end_ts INTEGER NOT NULL,
                        salt VARCHAR(80) NOT NULL,
                        signature TEXT NOT NULL,
                        tier VARCHAR(20),
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        approved_tx VARCHAR(128),
                        next_charge_at DATETIME,
                        last_charge_at DATETIME,
                        last_charge_tx VARCHAR(128),
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS recurring_subscriptions (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER,
                        agent_id INTEGER,
                        account VARCHAR(64) NOT NULL,
                        spender VARCHAR(64) NOT NULL,
                        token VARCHAR(64) NOT NULL,
                        allowance VARCHAR(80) NOT NULL,
                        period_seconds BIGINT NOT NULL,
                        start_ts BIGINT NOT NULL,
                        end_ts BIGINT NOT NULL,
                        salt VARCHAR(80) NOT NULL,
                        signature TEXT NOT NULL,
                        tier VARCHAR(20),
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        approved_tx VARCHAR(128),
                        next_charge_at TIMESTAMP,
                        last_charge_at TIMESTAMP,
                        last_charge_tx VARCHAR(128),
                        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
                        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
                    )
                """))

        # Idempotency: one row per (account, spender, token, salt) permission.
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ux_recurring_subscriptions_permission "
                "ON recurring_subscriptions(account, spender, token, salt)"
            )
        )
        # Scheduler query: due active charges.
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_recurring_subscriptions_due "
                "ON recurring_subscriptions(status, next_charge_at)"
            )
        )


def _add_copy_trade_paper_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add paper_entry_price_usd to copy_trades table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("copy_trades")}
    if "paper_entry_price_usd" not in cols:
        if is_sqlite:
            ddl = "ALTER TABLE copy_trades ADD COLUMN paper_entry_price_usd FLOAT"
        else:
            ddl = "ALTER TABLE copy_trades ADD COLUMN IF NOT EXISTS paper_entry_price_usd FLOAT"
        with db_engine.begin() as conn:
            conn.execute(text(ddl))


def _add_copy_trading_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add enhanced copy trading columns to copy_follows table idempotently."""
    cols = {c["name"] for c in inspector.get_columns("copy_follows")}

    new_columns = [
        ("auto_sell_enabled", "BOOLEAN", "TRUE"),
        ("chains_filter", "VARCHAR(200)", "NULL"),
        ("min_trade_usd", "FLOAT", "NULL"),
        ("min_wallet_pnl_pct", "FLOAT", "NULL"),
        ("min_token_age_hours", "FLOAT", "NULL"),
        ("consecutive_failures", "INTEGER", "0"),
        ("auto_paused_at", "TIMESTAMP", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = f"ALTER TABLE copy_follows ADD COLUMN {col_name} {col_type} DEFAULT {default}"
            else:
                ddl = f"ALTER TABLE copy_follows ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _add_alert_action_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add optional suggested-swap-action columns to advanced_price_alerts idempotently."""
    cols = {c["name"] for c in inspector.get_columns("advanced_price_alerts")}

    new_columns = [
        ("action_side", "VARCHAR(4)", "NULL"),
        ("action_chain", "VARCHAR(50)", "NULL"),
        ("action_amount", "VARCHAR(64)", "NULL"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = (
                    f"ALTER TABLE advanced_price_alerts ADD COLUMN {col_name} "
                    f"{col_type} DEFAULT {default}"
                )
            else:
                ddl = (
                    f"ALTER TABLE advanced_price_alerts ADD COLUMN IF NOT EXISTS "
                    f"{col_name} {col_type} DEFAULT {default}"
                )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


@contextmanager
def get_session() -> Generator[Session, None, None]:
    """Get a database session with automatic cleanup."""
    if SessionLocal is None:
        raise RuntimeError("Database not initialized. Call init_db first.")

    session = SessionLocal()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


# --- Async DB helpers (avoid blocking the event loop) ---

T = TypeVar("T")

# Dedicated thread pool for DB operations — avoids starving the default executor
_db_executor = ThreadPoolExecutor(max_workers=DB_EXECUTOR_WORKERS, thread_name_prefix="db")


async def run_in_db(fn: Callable[..., T], *args, **kwargs) -> T:
    """Run a synchronous DB operation in a thread pool to avoid blocking the event loop.

    Usage:
        result = await run_in_db(lambda: _do_db_work(user_id, data))

    Or with a named function:
        def _update_status(swap_id, status):
            with get_session() as session:
                tx = session.query(SwapTransaction).filter_by(id=swap_id).first()
                if tx:
                    tx.status = status

        await run_in_db(_update_status, swap_id, new_status)
    """
    loop = asyncio.get_running_loop()
    if kwargs:
        return await loop.run_in_executor(_db_executor, lambda: fn(*args, **kwargs))
    return await loop.run_in_executor(_db_executor, fn, *args)


def _add_user_settings_granular_notify_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add granular per-event notification preference columns to user_settings (idempotent)."""
    cols = {c["name"] for c in inspector.get_columns("user_settings")}

    new_columns = [
        ("notify_copy_executed", "BOOLEAN", "TRUE"),
        ("notify_order_triggered", "BOOLEAN", "TRUE"),
        ("notify_portfolio_milestone", "BOOLEAN", "FALSE"),
        ("notify_risk_event", "BOOLEAN", "TRUE"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name not in cols:
            if is_sqlite:
                ddl = (
                    f"ALTER TABLE user_settings ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                )
            else:
                ddl = f"ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS {col_name} {col_type} DEFAULT {default}"
            with db_engine.begin() as conn:
                conn.execute(text(ddl))


def _create_referral_earnings_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create referral_earnings ledger table for multi-stream commissions (idempotent).

    Records every individual commission credit across three streams:
      - swap:      percentage of fee from a referred user's swap
      - perps:     volume-tiered percentage (20%%–80%%) of fee from a referred user's perp trade
      - milestone: fixed bonus when the referrer reaches a verified-referral count threshold

    The table is append-only; negative adjustments (e.g. clawbacks) use a negative
    amount_usd row with the same stream_type.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "referral_earnings" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS referral_earnings (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        referrer_id INTEGER NOT NULL REFERENCES users(id),
                        referred_id INTEGER,
                        stream_type VARCHAR(20) NOT NULL,
                        amount_usd FLOAT NOT NULL,
                        token VARCHAR(20),
                        swap_id INTEGER,
                        perp_order_id INTEGER,
                        milestone_count INTEGER,
                        commission_rate FLOAT,
                        metadata TEXT,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS referral_earnings (
                        id SERIAL PRIMARY KEY,
                        referrer_id INTEGER NOT NULL REFERENCES users(id),
                        referred_id INTEGER,
                        stream_type VARCHAR(20) NOT NULL,
                        amount_usd FLOAT NOT NULL,
                        token VARCHAR(20),
                        swap_id INTEGER,
                        perp_order_id INTEGER,
                        milestone_count INTEGER,
                        commission_rate FLOAT,
                        metadata TEXT,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created referral_earnings table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_referral_earnings_referrer_id"
                " ON referral_earnings(referrer_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_referral_earnings_referred_id"
                " ON referral_earnings(referred_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_referral_earnings_stream_type"
                " ON referral_earnings(stream_type)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_referral_earnings_created_at"
                " ON referral_earnings(created_at)"
            )
        )
        # MONEY-PATH: partial UNIQUE indexes are the DB backstop against
        # double-crediting a single swap/perp order. The service layer also
        # SELECT-before-INSERTs, but these guarantee atomic dedupe under races.
        # Partial indexes are supported by both SQLite (>=3.8.0) and PostgreSQL.
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_referral_earnings_swap"
                " ON referral_earnings(swap_id) WHERE stream_type = 'swap'"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_referral_earnings_perp_order"
                " ON referral_earnings(perp_order_id) WHERE stream_type = 'perps'"
            )
        )


def _create_referral_milestones_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create referral_milestones table to track fixed-payout milestone bonuses (idempotent).

    Each row represents one milestone a referrer has unlocked:
      milestone_count: 5 | 10 | 20 | 50 | 100 (open-ended; service layer defines values)
      earned_at:       when the threshold was crossed
      earning_id:      FK -> referral_earnings.id (the credit row for this bonus)

    The UNIQUE constraint on (referrer_id, milestone_count) prevents double-crediting.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "referral_milestones" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS referral_milestones (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        referrer_id INTEGER NOT NULL REFERENCES users(id),
                        milestone_count INTEGER NOT NULL,
                        bonus_usd FLOAT NOT NULL,
                        earned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        earning_id INTEGER REFERENCES referral_earnings(id)
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS referral_milestones (
                        id SERIAL PRIMARY KEY,
                        referrer_id INTEGER NOT NULL REFERENCES users(id),
                        milestone_count INTEGER NOT NULL,
                        bonus_usd FLOAT NOT NULL,
                        earned_at TIMESTAMP DEFAULT NOW(),
                        earning_id INTEGER REFERENCES referral_earnings(id)
                    )
                """))
            logger.info("Created referral_milestones table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_referral_milestones_referrer_id"
                " ON referral_milestones(referrer_id)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_referral_milestones_referrer_count"
                " ON referral_milestones(referrer_id, milestone_count)"
            )
        )


def _add_referral_stream_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add stream-support columns to the referrals table (idempotent).

    verified_at:          NULL until the referee passes fraud/activity checks.
                          Service layer sets this; NULL means unverified (uncounted
                          for milestone purposes).
    perps_volume_14d_usd: Rolling 14-day perp trading volume for the referee,
                          updated by the perps commission service. Determines the
                          volume-tiered commission rate (20%%–80%%).
    """
    cols = {c["name"] for c in inspector.get_columns("referrals")}

    new_columns = [
        ("verified_at", "TIMESTAMP", None),
        ("perps_volume_14d_usd", "FLOAT", "0.0"),
    ]

    for col_name, col_type, default in new_columns:
        if col_name in cols:
            continue
        try:
            if default is None:
                if is_sqlite:
                    ddl = f"ALTER TABLE referrals ADD COLUMN {col_name} {col_type}"
                else:
                    ddl = f"ALTER TABLE referrals ADD COLUMN IF NOT EXISTS {col_name} {col_type}"
            else:
                if is_sqlite:
                    ddl = (
                        f"ALTER TABLE referrals ADD COLUMN {col_name} {col_type} DEFAULT {default}"
                    )
                else:
                    ddl = (
                        f"ALTER TABLE referrals ADD COLUMN IF NOT EXISTS"
                        f" {col_name} {col_type} DEFAULT {default}"
                    )
            with db_engine.begin() as conn:
                conn.execute(text(ddl))
            logger.info(f"Added referrals.{col_name}")
        except Exception as e:
            logger.warning(f"Failed to add referrals.{col_name}: {e}")


def _backfill_referral_verified_at(db_engine, inspector, is_sqlite: bool) -> None:
    """One-time backfill of referrals.verified_at for already-active referees.

    verified_at was added but nothing in the codebase ever set it, so every
    referral stayed unverified and the milestone bonus stream (5/10/20/50/100
    verified referrals) was permanently unreachable. record_reward() now calls
    verify_referral() on each recorded swap commission, but that only fixes
    referrals going forward — a referee who already swapped would stay
    unverified until their next swap.

    This stamps verified_at on any active referral whose referee already has at
    least one recorded referral reward, i.e. a real fee-paying swap that already
    cleared the min-volume guard. Uses the reward's created_at as the timestamp
    so the verification date reflects when the activity actually happened.

    Idempotent: only touches rows where verified_at IS NULL, so re-running is a
    no-op. Milestone bonuses for backfilled referrals are credited by
    _check_and_award_milestones on the referrer's next referral event.
    """
    cols = {c["name"] for c in inspector.get_columns("referrals")}
    if "verified_at" not in cols:
        return
    tables = set(inspector.get_table_names())
    if "referral_rewards" not in tables:
        return

    try:
        with db_engine.begin() as conn:
            result = conn.execute(
                text(
                    "UPDATE referrals SET verified_at = ("
                    "  SELECT MIN(rr.created_at) FROM referral_rewards rr"
                    "  WHERE rr.referral_id = referrals.id"
                    ") "
                    "WHERE verified_at IS NULL "
                    "AND EXISTS ("
                    "  SELECT 1 FROM referral_rewards rr2 WHERE rr2.referral_id = referrals.id"
                    ")"
                )
            )
        if result.rowcount:
            logger.info(f"Backfilled referrals.verified_at for {result.rowcount} referral(s)")
    except Exception as e:
        logger.warning(f"Failed to backfill referrals.verified_at: {e}")


# ---------------------------------------------------------------------------
# Bucket 2 — community payment tools
# ---------------------------------------------------------------------------


def _create_tips_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the tips table (in-chat tipping ledger) idempotently.

    Holds every tip event: pending (waiting for on-chain send), claimed
    (recipient confirmed), or refunded (sender reclaimed unclaimed tip).
    amount uses NUMERIC(18,6) to preserve fractional token amounts exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "tips" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS tips (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        sender_id INTEGER NOT NULL REFERENCES users(id),
                        recipient_id INTEGER REFERENCES users(id),
                        recipient_username VARCHAR(128),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        claimed_at DATETIME
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS tips (
                        id SERIAL PRIMARY KEY,
                        sender_id INTEGER NOT NULL REFERENCES users(id),
                        recipient_id INTEGER REFERENCES users(id),
                        recipient_username VARCHAR(128),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        created_at TIMESTAMP DEFAULT NOW(),
                        claimed_at TIMESTAMP
                    )
                """))
            logger.info("Created tips table")

        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_tips_sender_id ON tips(sender_id)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_tips_recipient_id ON tips(recipient_id)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_tips_chat_id ON tips(chat_id)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_tips_status ON tips(status)"))
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_tips_sender_status ON tips(sender_id, status)")
        )


def _create_lucky_boxes_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create lucky_boxes and lucky_box_claims tables idempotently.

    lucky_boxes:       red-packet pool created by a user in a chat.
    lucky_box_claims:  one row per (box, claimer) — UNIQUE constraint prevents
                       double-claiming.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "lucky_boxes" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lucky_boxes (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        remaining_amount NUMERIC(18,6) NOT NULL,
                        total_count INTEGER NOT NULL,
                        claimed_count INTEGER NOT NULL DEFAULT 0,
                        split_mode VARCHAR(20) NOT NULL DEFAULT 'random',
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        expires_at DATETIME NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lucky_boxes (
                        id SERIAL PRIMARY KEY,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        remaining_amount NUMERIC(18,6) NOT NULL,
                        total_count INTEGER NOT NULL,
                        claimed_count INTEGER NOT NULL DEFAULT 0,
                        split_mode VARCHAR(20) NOT NULL DEFAULT 'random',
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        expires_at TIMESTAMP NOT NULL,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created lucky_boxes table")

        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_lucky_boxes_creator_id ON lucky_boxes(creator_id)")
        )
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_lucky_boxes_chat_id ON lucky_boxes(chat_id)")
        )
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_lucky_boxes_status ON lucky_boxes(status)")
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_lucky_boxes_creator_status"
                " ON lucky_boxes(creator_id, status)"
            )
        )

    with db_engine.begin() as conn:
        if "lucky_box_claims" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lucky_box_claims (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        lucky_box_id INTEGER NOT NULL REFERENCES lucky_boxes(id),
                        claimer_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        claimed_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lucky_box_claims (
                        id SERIAL PRIMARY KEY,
                        lucky_box_id INTEGER NOT NULL REFERENCES lucky_boxes(id),
                        claimer_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        claimed_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created lucky_box_claims table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_lucky_box_claims_lucky_box_id"
                " ON lucky_box_claims(lucky_box_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_lucky_box_claims_claimer_id"
                " ON lucky_box_claims(claimer_id)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_lucky_box_claims_box_claimer"
                " ON lucky_box_claims(lucky_box_id, claimer_id)"
            )
        )


def _create_split_bills_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create split_bills and split_bill_shares tables idempotently.

    split_bills:       header record for a group bill-splitting session.
    split_bill_shares: one row per debtor — UNIQUE on (split_bill_id, debtor_id)
                       prevents duplicate share entries.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "split_bills" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS split_bills (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        description TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS split_bills (
                        id SERIAL PRIMARY KEY,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        description TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created split_bills table")

        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_split_bills_creator_id ON split_bills(creator_id)")
        )
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_split_bills_chat_id ON split_bills(chat_id)")
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_split_bills_creator_status"
                " ON split_bills(creator_id, status)"
            )
        )

    with db_engine.begin() as conn:
        if "split_bill_shares" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS split_bill_shares (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        split_bill_id INTEGER NOT NULL REFERENCES split_bills(id),
                        debtor_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        paid_at DATETIME
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS split_bill_shares (
                        id SERIAL PRIMARY KEY,
                        split_bill_id INTEGER NOT NULL REFERENCES split_bills(id),
                        debtor_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        paid_at TIMESTAMP
                    )
                """))
            logger.info("Created split_bill_shares table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_split_bill_shares_split_bill_id"
                " ON split_bill_shares(split_bill_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_split_bill_shares_debtor_id"
                " ON split_bill_shares(debtor_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_split_bill_shares_debtor_status"
                " ON split_bill_shares(debtor_id, status)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_split_bill_shares_bill_debtor"
                " ON split_bill_shares(split_bill_id, debtor_id)"
            )
        )


def _create_airdrop_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create airdrop_campaigns and airdrop_claims tables idempotently.

    airdrop_campaigns: campaign definition (total budget, per-user amount, eligibility).
    airdrop_claims:    one row per (campaign, claimer) — UNIQUE constraint prevents
                       double-claiming even if the handler is called twice.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "airdrop_campaigns" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS airdrop_campaigns (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        per_user_amount NUMERIC(18,6),
                        criteria TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        expires_at DATETIME,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS airdrop_campaigns (
                        id SERIAL PRIMARY KEY,
                        creator_id INTEGER NOT NULL REFERENCES users(id),
                        chat_id VARCHAR(64) NOT NULL,
                        token VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        total_amount NUMERIC(18,6) NOT NULL,
                        per_user_amount NUMERIC(18,6),
                        criteria TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'active',
                        expires_at TIMESTAMP,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created airdrop_campaigns table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_airdrop_campaigns_creator_id"
                " ON airdrop_campaigns(creator_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_airdrop_campaigns_chat_id"
                " ON airdrop_campaigns(chat_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_airdrop_campaigns_status"
                " ON airdrop_campaigns(status)"
            )
        )

    with db_engine.begin() as conn:
        if "airdrop_claims" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS airdrop_claims (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        campaign_id INTEGER NOT NULL REFERENCES airdrop_campaigns(id),
                        claimer_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        claimed_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS airdrop_claims (
                        id SERIAL PRIMARY KEY,
                        campaign_id INTEGER NOT NULL REFERENCES airdrop_campaigns(id),
                        claimer_id INTEGER NOT NULL REFERENCES users(id),
                        amount NUMERIC(18,6) NOT NULL,
                        tx_hash VARCHAR(128),
                        claimed_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created airdrop_claims table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_airdrop_claims_campaign_id"
                " ON airdrop_claims(campaign_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_airdrop_claims_claimer_id"
                " ON airdrop_claims(claimer_id)"
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_airdrop_claims_campaign_claimer"
                " ON airdrop_claims(campaign_id, claimer_id)"
            )
        )


# ---------------------------------------------------------------------------
# Bucket 3 — gamified trading battles
# ---------------------------------------------------------------------------


def _create_battles_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the battles table (directional up/down bet) idempotently.

    One row per battle.  The row is open (status='open') until expiry_at,
    at which point the settlement service writes settle_price, outcome, pnl_usd,
    and transitions status -> 'settled' (or 'voided' if data is unavailable).

    All USD and price columns use NUMERIC for exact decimal arithmetic.
    perp_order_id links to perp_orders when backing='perps'.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "battles" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS battles (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL,
                        market VARCHAR(50) NOT NULL,
                        direction VARCHAR(10) NOT NULL,
                        stake_usd NUMERIC(18,6) NOT NULL,
                        backing VARCHAR(20) NOT NULL DEFAULT 'perps',
                        leverage NUMERIC(10,2),
                        entry_price NUMERIC(20,8) NOT NULL,
                        expiry_at DATETIME NOT NULL,
                        settle_price NUMERIC(20,8),
                        outcome VARCHAR(10),
                        pnl_usd NUMERIC(18,6),
                        perp_order_id INTEGER,
                        status VARCHAR(20) NOT NULL DEFAULT 'open',
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        settled_at DATETIME
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS battles (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER NOT NULL,
                        market VARCHAR(50) NOT NULL,
                        direction VARCHAR(10) NOT NULL,
                        stake_usd NUMERIC(18,6) NOT NULL,
                        backing VARCHAR(20) NOT NULL DEFAULT 'perps',
                        leverage NUMERIC(10,2),
                        entry_price NUMERIC(20,8) NOT NULL,
                        expiry_at TIMESTAMP NOT NULL,
                        settle_price NUMERIC(20,8),
                        outcome VARCHAR(10),
                        pnl_usd NUMERIC(18,6),
                        perp_order_id INTEGER,
                        status VARCHAR(20) NOT NULL DEFAULT 'open',
                        created_at TIMESTAMP DEFAULT NOW(),
                        settled_at TIMESTAMP
                    )
                """))
            logger.info("Created battles table")

        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_battles_user_id ON battles(user_id)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_battles_status ON battles(status)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_battles_expiry_at ON battles(expiry_at)"))
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_battles_user_status" " ON battles(user_id, status)")
        )


# ---------------------------------------------------------------------------
# On-chain fee-cashback rewards (weekly Merkle epochs)
# ---------------------------------------------------------------------------


def _create_onchain_rewards_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create reward_epochs + reward_entries idempotently.

    MONEY-PATH: the UNIQUE(epoch_id, user_id) constraint on reward_entries is the
    DB backstop against a user being paid twice for the same epoch; the entry
    ``status`` state machine (see bot/models/onchain_rewards.py) is the guard
    against settling one entry both on-chain and custodially.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "reward_epochs" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS reward_epochs (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        epoch_index INTEGER NOT NULL UNIQUE,
                        starts_at DATETIME NOT NULL,
                        ends_at DATETIME NOT NULL,
                        status VARCHAR(20) NOT NULL DEFAULT 'accruing',
                        total_amount_usd FLOAT NOT NULL DEFAULT 0,
                        entry_count INTEGER NOT NULL DEFAULT 0,
                        merkle_root VARCHAR(66),
                        published_tx_hash VARCHAR(80),
                        claim_deadline DATETIME,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        finalized_at DATETIME,
                        published_at DATETIME
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS reward_epochs (
                        id SERIAL PRIMARY KEY,
                        epoch_index INTEGER NOT NULL UNIQUE,
                        starts_at TIMESTAMP NOT NULL,
                        ends_at TIMESTAMP NOT NULL,
                        status VARCHAR(20) NOT NULL DEFAULT 'accruing',
                        total_amount_usd FLOAT NOT NULL DEFAULT 0,
                        entry_count INTEGER NOT NULL DEFAULT 0,
                        merkle_root VARCHAR(66),
                        published_tx_hash VARCHAR(80),
                        claim_deadline TIMESTAMP,
                        created_at TIMESTAMP DEFAULT NOW(),
                        finalized_at TIMESTAMP,
                        published_at TIMESTAMP
                    )
                """))
            logger.info("Created reward_epochs table")

        if "reward_entries" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS reward_entries (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        epoch_id INTEGER NOT NULL REFERENCES reward_epochs(id),
                        user_id INTEGER NOT NULL REFERENCES users(id),
                        cashback_usd FLOAT NOT NULL DEFAULT 0,
                        carryover_usd FLOAT NOT NULL DEFAULT 0,
                        amount_usd FLOAT NOT NULL DEFAULT 0,
                        fee_basis_usd FLOAT NOT NULL DEFAULT 0,
                        claim_address VARCHAR(64),
                        leaf_index INTEGER,
                        amount_base_units VARCHAR(40),
                        merkle_proof TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'claimable',
                        claimed_tx_hash VARCHAR(80),
                        settled_at DATETIME,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        UNIQUE (epoch_id, user_id)
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS reward_entries (
                        id SERIAL PRIMARY KEY,
                        epoch_id INTEGER NOT NULL REFERENCES reward_epochs(id),
                        user_id INTEGER NOT NULL REFERENCES users(id),
                        cashback_usd FLOAT NOT NULL DEFAULT 0,
                        carryover_usd FLOAT NOT NULL DEFAULT 0,
                        amount_usd FLOAT NOT NULL DEFAULT 0,
                        fee_basis_usd FLOAT NOT NULL DEFAULT 0,
                        claim_address VARCHAR(64),
                        leaf_index INTEGER,
                        amount_base_units VARCHAR(40),
                        merkle_proof TEXT,
                        status VARCHAR(20) NOT NULL DEFAULT 'claimable',
                        claimed_tx_hash VARCHAR(80),
                        settled_at TIMESTAMP,
                        created_at TIMESTAMP DEFAULT NOW(),
                        CONSTRAINT uq_reward_entries_epoch_user UNIQUE (epoch_id, user_id)
                    )
                """))
            logger.info("Created reward_entries table")

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_reward_entries_user_id" " ON reward_entries(user_id)"
            )
        )
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_reward_entries_status" " ON reward_entries(status)")
        )
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_reward_epochs_status" " ON reward_epochs(status)")
        )


def _create_swap_route_candidates_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the swap_route_candidates table idempotently.

    EXECUTION INTELLIGENCE: stores every route the aggregator offered for a
    quote, not just the one executed. The rejected alternatives are the only
    basis on which a routing decision can be evaluated after the fact, and
    they were previously discarded at quote time (api-ts persisted just
    ``JSON.stringify(quote._rawQuote)`` for the chosen route).

    Written by BOTH stacks — api-ts (SwapService quote path) and the python
    bot (socket_api route list) — so the table is created here, which is the
    authoritative shared-DB path. Additive and idempotent.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    if "swap_route_candidates" in tables:
        return

    pk = "id INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "id SERIAL PRIMARY KEY"
    bool_default = "0" if is_sqlite else "FALSE"

    with db_engine.begin() as conn:
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS swap_route_candidates (
                    {pk},
                    quote_id VARCHAR(128) NOT NULL,
                    swap_id INTEGER,
                    user_id INTEGER,
                    agent_id INTEGER,
                    from_chain VARCHAR(50) NOT NULL,
                    to_chain VARCHAR(50) NOT NULL,
                    from_token VARCHAR(40) NOT NULL,
                    to_token VARCHAR(40) NOT NULL,
                    from_amount_usd DOUBLE PRECISION,
                    provider VARCHAR(50),
                    tool VARCHAR(80),
                    quoted_to_amount VARCHAR(78),
                    quoted_to_amount_usd DOUBLE PRECISION,
                    quoted_gas_usd DOUBLE PRECISION,
                    quoted_fee_usd DOUBLE PRECISION,
                    quoted_duration_s INTEGER,
                    rank INTEGER,
                    was_selected BOOLEAN NOT NULL DEFAULT {bool_default},
                    route_hash VARCHAR(64),
                    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    -- Mirror the model's ForeignKeys (see note above).
                    FOREIGN KEY (swap_id) REFERENCES swap_transactions (id),
                    FOREIGN KEY (user_id) REFERENCES users (id)
                )
                """.replace("DOUBLE PRECISION", "REAL" if is_sqlite else "DOUBLE PRECISION")))

        for idx, cols in (
            ("ix_swap_route_candidates_quote_id", "quote_id"),
            ("ix_swap_route_candidates_swap_id", "swap_id"),
            ("ix_swap_route_candidates_user_id", "user_id"),
            ("ix_swap_route_candidates_agent_id", "agent_id"),
            ("ix_swap_route_candidates_created_at", "created_at"),
            ("ix_swap_route_candidates_route_hash", "route_hash"),
            # Cohort lookups for the execution-percentile benchmark.
            (
                "ix_swap_route_candidates_shape",
                "from_chain, to_chain, from_token, to_token",
            ),
        ):
            conn.execute(
                text(f"CREATE INDEX IF NOT EXISTS {idx} " f"ON swap_route_candidates ({cols})")
            )

    logger.info("Created swap_route_candidates table")


def _create_swap_execution_marks_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the swap_execution_marks table idempotently.

    EXECUTION INTELLIGENCE (phase 2): post-trade price marks for completed
    swaps, written by the ``execution_scorer`` background service. Splits
    execution quality into realized-vs-quoted (our slippage accuracy, known at
    fill) and markout (price drift after the fill, only knowable later).

    UNIQUE(swap_id, horizon) is what makes the scorer idempotent — a restart or
    an overlapping pass re-inserts nothing rather than double-writing.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    if "swap_execution_marks" in tables:
        return

    pk = "id INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "id SERIAL PRIMARY KEY"
    float_type = "REAL" if is_sqlite else "DOUBLE PRECISION"

    with db_engine.begin() as conn:
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS swap_execution_marks (
                    {pk},
                    swap_id INTEGER NOT NULL,
                    horizon VARCHAR(8) NOT NULL,
                    to_token_price_usd {float_type},
                    fill_price_usd {float_type},
                    realized_vs_quoted_bps {float_type},
                    markout_bps {float_type},
                    scored_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    CONSTRAINT uq_swap_execution_marks_swap_horizon
                        UNIQUE (swap_id, horizon),
                    -- Mirrors SwapExecutionMark.swap_id's ForeignKey. Without
                    -- it the two creation paths diverge: create_all() runs
                    -- BEFORE _ensure_schema() and builds the FK version, so on
                    -- a real boot this DDL never runs — but on any path where
                    -- it does, the schema would silently lack the constraint.
                    FOREIGN KEY (swap_id) REFERENCES swap_transactions (id)
                )
                """))
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_swap_execution_marks_swap_id "
                "ON swap_execution_marks (swap_id)"
            )
        )

    logger.info("Created swap_execution_marks table")


def _backfill_execution_timestamp_defaults(db_engine, inspector, is_sqlite: bool) -> None:
    """Add DB-level defaults to execution-intelligence timestamp columns.

    SQLAlchemy's ``default=`` is applied in PYTHON, not by the database, so a
    table built by ``create_all()`` gets ``NOT NULL`` with NO ``DEFAULT``
    clause. api-ts/Drizzle declares ``.defaultNow()``, assumes a DB default
    exists, and emits ``default`` in its INSERT — which resolves to NULL and
    violates NOT NULL.

    This bit production: every counterfactual-capture insert failed with the
    table already created, so no ALTER of the model alone can fix existing
    deployments. Idempotent; Postgres only (SQLite tables are created fresh
    from the DDL above, which already carries the default).
    """
    if is_sqlite:
        return

    targets = [
        ("swap_route_candidates", "created_at"),
        ("swap_execution_marks", "scored_at"),
    ]
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    for table, column in targets:
        if table not in tables:
            continue
        try:
            cols = {c["name"]: c for c in inspector.get_columns(table)}
            col = cols.get(column)
            if col is None or col.get("default") is not None:
                continue
            with db_engine.begin() as conn:
                conn.execute(
                    text(
                        f"ALTER TABLE {table} "
                        f"ALTER COLUMN {column} SET DEFAULT CURRENT_TIMESTAMP"
                    )
                )
            logger.info(f"Set DB default on {table}.{column}")
        except Exception as e:
            logger.warning(f"Could not set default on {table}.{column}: {e}")


def _create_token_intel_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create Token Intel / Dev Tracking tables idempotently.

    deployer_watches: a user's watchlist of deployer addresses.
    deployer_watch_hits: new-token-deploy events matched against a watch.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    pk = "id INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "id SERIAL PRIMARY KEY"
    ts_type = "DATETIME" if is_sqlite else "TIMESTAMP"
    ts_default = "CURRENT_TIMESTAMP" if is_sqlite else "NOW()"

    with db_engine.begin() as conn:
        if "deployer_watches" not in tables:
            conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS deployer_watches (
                    {pk},
                    user_id INTEGER NOT NULL REFERENCES users(id),
                    deployer_address VARCHAR(255) NOT NULL,
                    chain VARCHAR(50) NOT NULL DEFAULT 'ethereum',
                    label VARCHAR(100),
                    created_at {ts_type} DEFAULT {ts_default},
                    CONSTRAINT uq_deployer_watch_user_addr_chain
                        UNIQUE (user_id, deployer_address, chain)
                )
            """))

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_deployer_watches_user_id "
                "ON deployer_watches(user_id)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_deployer_watches_deployer_address "
                "ON deployer_watches(deployer_address)"
            )
        )

        if "deployer_watch_hits" not in tables:
            conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS deployer_watch_hits (
                    {pk},
                    watch_id INTEGER NOT NULL REFERENCES deployer_watches(id),
                    token_address VARCHAR(255) NOT NULL,
                    chain VARCHAR(50) NOT NULL DEFAULT 'ethereum',
                    detected_at {ts_type} DEFAULT {ts_default}
                )
            """))

        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_deployer_watch_hits_watch_id "
                "ON deployer_watch_hits(watch_id)"
            )
        )


def _create_aegis_trust_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the aegis_user_trust table (Phase 2.3 per-user trust adaptation) idempotently.

    RECORD-ONLY: nothing reads this table to gate/throttle anything yet — see
    bot/models/aegis_trust.py and bot/services/aegis_trust.py module docstrings.
    """
    try:
        from bot.models.aegis_trust import AegisUserTrust

        if not inspector.has_table(AegisUserTrust.__tablename__):
            AegisUserTrust.__table__.create(bind=db_engine)
            logger.info("Created aegis_user_trust table")
    except Exception as e:
        logger.warning(f"Failed to create aegis_user_trust table: {e}")


def _add_approval_requests_notify_columns(db_engine, inspector, is_sqlite: bool) -> None:
    """Add Python-owned Telegram-notification bookkeeping columns to
    ``approval_requests`` (owned/created by api-ts — schema at
    ``api-ts/src/db/schema/approvals.ts``), idempotently.

    ``notified_at`` / ``notify_chat_id`` / ``notify_message_id`` are
    PYTHON-OWNED — api-ts must NOT write them. They only track whether/where
    ``bot/services/approval_notifier.py`` has DM'd the owning Telegram user
    for a given row, so the notifier never double-sends and the decision
    handler (``bot/handlers/approvals.py``) can edit the original message in
    place. No-op (via ``has_table``) until api-ts has actually created the
    table.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "approval_requests" not in tables:
        return

    try:
        cols = {c["name"] for c in inspector.get_columns("approval_requests")}
    except Exception as e:
        logger.warning(f"Could not inspect approval_requests columns: {e}")
        return

    additions = []
    if "notified_at" not in cols:
        ts_type = "DATETIME" if is_sqlite else "TIMESTAMP"
        additions.append(f"ADD COLUMN notified_at {ts_type}")
    if "notify_chat_id" not in cols:
        bigint_type = "BIGINT" if not is_sqlite else "INTEGER"
        additions.append(f"ADD COLUMN notify_chat_id {bigint_type}")
    if "notify_message_id" not in cols:
        additions.append("ADD COLUMN notify_message_id INTEGER")

    if not additions:
        return

    try:
        with db_engine.begin() as conn:
            if is_sqlite:
                # SQLite doesn't support multi-column ALTER TABLE ADD COLUMN
                # in one statement.
                for addition in additions:
                    conn.execute(text(f"ALTER TABLE approval_requests {addition}"))
            else:
                for addition in additions:
                    conn.execute(
                        text(
                            f"ALTER TABLE approval_requests "
                            f"{addition.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS')}"
                        )
                    )
        logger.info(f"Added approval_requests notify columns: {additions}")
    except Exception as e:
        logger.warning(f"Failed to add approval_requests notify columns: {e}")


def _create_agent_webhook_deliveries_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create agent_webhook_deliveries idempotently (durable approval-decision webhooks).

    Python-owned table — ``approval_requests`` (id: uuid, agent_id: varchar(64))
    is owned by api-ts (``api-ts/src/db/schema/approvals.ts``); this table only
    references it by id/agent_id string values, it never creates or alters
    that table. ``id`` is a text/uuid primary key assigned by this bot on
    enqueue (not autoincrement) so a delivery row can be created without a
    round-trip to read back an identity value. Includes ``claimed_at`` from
    the start (unlike the upstream port, which added it in a follow-up
    migration) so ``WebhookDispatcher`` can reclaim rows stranded in
    ``status='sending'`` by a crash mid-POST.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "agent_webhook_deliveries" in tables:
        return

    json_type = "TEXT" if is_sqlite else "JSONB"
    ts_type = "DATETIME" if is_sqlite else "TIMESTAMP"

    try:
        with db_engine.begin() as conn:
            conn.execute(text(f"""
                    CREATE TABLE IF NOT EXISTS agent_webhook_deliveries (
                        id VARCHAR(36) PRIMARY KEY,
                        approval_id VARCHAR(36) NOT NULL,
                        agent_id TEXT,
                        url VARCHAR(1024) NOT NULL,
                        payload_json {json_type} NOT NULL,
                        signature_ts VARCHAR(32),
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        attempts INTEGER NOT NULL DEFAULT 0,
                        claimed_at {ts_type},
                        next_attempt_at {ts_type},
                        last_error TEXT,
                        created_at {ts_type} NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        delivered_at {ts_type}
                    )
                    """))
            for idx, cols in (
                ("ix_agent_webhook_deliveries_status_next", "status, next_attempt_at"),
                ("ix_agent_webhook_deliveries_approval_id", "approval_id"),
            ):
                conn.execute(
                    text(f"CREATE INDEX IF NOT EXISTS {idx} ON agent_webhook_deliveries ({cols})")
                )
        logger.info("Created agent_webhook_deliveries table")
    except Exception as e:
        logger.warning(f"Failed to create agent_webhook_deliveries table: {e}")


def _add_agents_owner_user_id_column(db_engine, inspector, is_sqlite: bool) -> None:
    """Add agents.owner_user_id (nullable FK -> users.id) idempotently.

    Shared column: api-ts already ships this on agents.ts's ownerUserId via
    Drizzle. This migration exists for any Python-provisioned database
    (sqlite dev/tests, or Postgres where the Python side runs first) so it
    also gets the column. Additive/nullable; never touches agents creation.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "agents" not in tables:
        return
    try:
        cols = {c["name"] for c in inspector.get_columns("agents")}
    except Exception as e:
        logger.warning(f"Could not inspect agents columns: {e}")
        return
    if "owner_user_id" in cols:
        return
    try:
        with db_engine.begin() as conn:
            conn.execute(text("ALTER TABLE agents ADD COLUMN owner_user_id INTEGER"))
        logger.info("Added agents.owner_user_id column")
    except Exception as e:
        logger.warning(f"Failed to add agents.owner_user_id column: {e}")


def _repair_agent_link_codes_id_sequence(db_engine, inspector, is_sqlite: bool) -> None:
    """Give an existing Postgres agent_link_codes.id a sequence if it has none.

    Earlier builds of _create_agent_link_codes_table created the table with a
    bare "INTEGER PRIMARY KEY" on Postgres (no default), so api-ts's
    `insert ... values (default, ...)` failed and /v1/agent/link/code 500'd in
    production. Idempotent: only acts when the column has no default.
    """
    if is_sqlite:
        return
    try:
        with db_engine.begin() as conn:
            has_default = conn.execute(
                text(
                    "SELECT column_default IS NOT NULL OR is_identity = 'YES' "
                    "FROM information_schema.columns "
                    "WHERE table_name = 'agent_link_codes' AND column_name = 'id'"
                )
            ).scalar()
            if has_default:
                return
            conn.execute(
                text(
                    "ALTER TABLE agent_link_codes "
                    "ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY"
                )
            )
            # Start above any rows inserted by hand so the identity never collides.
            conn.execute(
                text(
                    "SELECT setval(pg_get_serial_sequence('agent_link_codes', 'id'), "
                    "COALESCE((SELECT MAX(id) FROM agent_link_codes), 0) + 1, false)"
                )
            )
        logger.info("Repaired agent_link_codes.id: added identity sequence")
    except Exception as e:
        logger.warning(f"Failed to repair agent_link_codes.id sequence: {e}")


def _create_agent_link_codes_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create agent_link_codes idempotently (agent ownership linking).

    Matches api-ts's shipped Drizzle schema (agentLinkCodes.ts) exactly:
    agent_id is an INTEGER FK to agents.id (NOT agents.uuid), code_hash is a
    UNIQUE varchar(64) sha256 hex digest of a code minted+shown once by
    api-ts's POST /v1/agent/link/code, expires_at/used_at/created_at are
    timestamps. Exists for any Python-provisioned database that hasn't seen
    api-ts's migration yet.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "agent_link_codes" in tables:
        _repair_agent_link_codes_id_sequence(db_engine, inspector, is_sqlite)
        return

    ts_type = "DATETIME" if is_sqlite else "TIMESTAMP"
    # SQLite: INTEGER PRIMARY KEY AUTOINCREMENT. Postgres: a bare
    # "INTEGER PRIMARY KEY" has NO sequence, so api-ts's Drizzle insert
    # (`values (default, ...)` for id) fails with a NOT NULL violation and
    # POST /v1/agent/link/code 500s. Use SERIAL there (= Drizzle's serial()).
    id_col = "id INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "id SERIAL PRIMARY KEY"

    try:
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    f"CREATE TABLE IF NOT EXISTS agent_link_codes ("
                    f"{id_col}, "
                    f"agent_id INTEGER NOT NULL, "
                    f"code_hash VARCHAR(64) NOT NULL, "
                    f"expires_at {ts_type} NOT NULL, "
                    f"used_at {ts_type}, "
                    f"created_at {ts_type} NOT NULL DEFAULT CURRENT_TIMESTAMP)"
                )
            )
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS ix_agent_link_codes_code_hash "
                    "ON agent_link_codes (code_hash)"
                )
            )
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_agent_link_codes_agent_id "
                    "ON agent_link_codes (agent_id)"
                )
            )
        logger.info("Created agent_link_codes table")
    except Exception as e:
        logger.warning(f"Failed to create agent_link_codes table: {e}")


# ---------------------------------------------------------------------------
# Market data parity Phase 1 — normalized OHLCV candles
# ---------------------------------------------------------------------------


def _ensure_index_lock_safe(db_engine, is_sqlite: bool, index_name: str, create_sql: str) -> None:
    """Create an index on a hot ingestion table without risking the whole boot.

    `CREATE INDEX IF NOT EXISTS` takes a SHARE lock on the table *before* the
    existence check, so on tables under continuous write load (market_candles,
    perp_metrics, ...) it queues behind writers until statement_timeout — and
    because _ensure_schema failures abort all of DB init, one slow lock put the
    API in degraded mode and failed the Railway healthcheck on every deploy.

    So: check the catalog first (lock-free), and only when the index is truly
    missing attempt the build under a short lock_timeout in its own
    transaction. A build that can't get the lock is logged and skipped — the
    operator should run CREATE INDEX CONCURRENTLY instead of blocking boots.
    """
    try:
        with db_engine.connect() as conn:
            if is_sqlite:
                row = conn.execute(
                    text("SELECT 1 FROM sqlite_master WHERE type='index' AND name=:n"),
                    {"n": index_name},
                ).first()
            else:
                row = conn.execute(
                    text("SELECT 1 FROM pg_indexes WHERE indexname=:n"),
                    {"n": index_name},
                ).first()
        if row is not None:
            return
    except Exception as e:
        logger.warning(f"Index existence check failed for {index_name}: {e}")

    try:
        with db_engine.begin() as conn:
            if not is_sqlite:
                conn.execute(text("SET LOCAL lock_timeout = '10s'"))
            conn.execute(text(create_sql))
        logger.info(f"Created index {index_name}")
    except Exception as e:
        logger.warning(
            f"Skipped index {index_name} (table busy or build too slow — "
            f"create it manually with CREATE INDEX CONCURRENTLY): {e}"
        )


def _create_market_candles_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the market_candles table idempotently.

    Backs the Historical API (GET /v1/data/history/ohlcv) per
    docs/plans/market-data-parity.md. One row per (symbol, chain, timeframe, ts)
    candle; populated by bot/services/market_data.py (Phase 2 — not yet
    implemented as of this migration). open/high/low/close/volume use
    NUMERIC(38,18) for exact decimal arithmetic across chains with wildly
    different token decimals.

    Mirrors api-ts's Drizzle schema (marketCandles.ts) exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "market_candles" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS market_candles (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        symbol VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        token_address VARCHAR(255),
                        timeframe VARCHAR(10) NOT NULL,
                        ts DATETIME NOT NULL,
                        open NUMERIC(38,18) NOT NULL,
                        high NUMERIC(38,18) NOT NULL,
                        low NUMERIC(38,18) NOT NULL,
                        close NUMERIC(38,18) NOT NULL,
                        volume NUMERIC(38,18),
                        source VARCHAR(20) NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS market_candles (
                        id SERIAL PRIMARY KEY,
                        symbol VARCHAR(20) NOT NULL,
                        chain VARCHAR(50) NOT NULL,
                        token_address VARCHAR(255),
                        timeframe VARCHAR(10) NOT NULL,
                        ts TIMESTAMPTZ NOT NULL,
                        open NUMERIC(38,18) NOT NULL,
                        high NUMERIC(38,18) NOT NULL,
                        low NUMERIC(38,18) NOT NULL,
                        close NUMERIC(38,18) NOT NULL,
                        volume NUMERIC(38,18),
                        source VARCHAR(20) NOT NULL,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created market_candles table")

    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "uq_market_candles_symbol_chain_timeframe_ts",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_market_candles_symbol_chain_timeframe_ts "
        "ON market_candles(symbol, chain, timeframe, ts)",
    )
    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "ix_market_candles_symbol_chain_timeframe_ts",
        "CREATE INDEX IF NOT EXISTS ix_market_candles_symbol_chain_timeframe_ts "
        "ON market_candles(symbol, chain, timeframe, ts DESC)",
    )


def _create_api_usage_daily_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the api_usage_daily table idempotently.

    Per-caller (`api_key_id`), per-route, per-day request counter backing
    /v1/data/* metering (see `callerKeyOf()` in api-ts/src/routes/data.ts).
    One row per (api_key_id, route, day); `count` increments per request and
    `last_used_at` records the most recent hit.

    Mirrors api-ts's Drizzle schema (apiUsageDaily.ts) exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "api_usage_daily" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS api_usage_daily (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        api_key_id TEXT NOT NULL,
                        route TEXT NOT NULL,
                        day DATE NOT NULL,
                        count INTEGER NOT NULL DEFAULT 0,
                        last_used_at DATETIME
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS api_usage_daily (
                        id BIGSERIAL PRIMARY KEY,
                        api_key_id TEXT NOT NULL,
                        route TEXT NOT NULL,
                        day DATE NOT NULL,
                        count BIGINT NOT NULL DEFAULT 0,
                        last_used_at TIMESTAMPTZ
                    )
                """))
            logger.info("Created api_usage_daily table")

    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "uq_api_usage_daily_key_route_day",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_api_usage_daily_key_route_day "
        "ON api_usage_daily(api_key_id, route, day)",
    )
    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "ix_api_usage_daily_key_day",
        "CREATE INDEX IF NOT EXISTS ix_api_usage_daily_key_day "
        "ON api_usage_daily(api_key_id, day)",
    )


# ---------------------------------------------------------------------------
# Market data parity Round 5 — perps / predictions / lend time series
# ---------------------------------------------------------------------------


def _create_perp_metrics_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the perp_metrics table idempotently.

    Backs /v1/data/perps/* per docs/plans/market-data-parity.md (Round 5).
    One row per (venue, symbol, ts) snapshot of a perp market — funding
    rate, open interest, mark/index price, 24h volume — captured every 60s
    from Hyperliquid REST metaAndAssetCtxs
    (bot/services/hyperliquid_client.py).

    Mirrors api-ts's Drizzle schema (perpMetrics.ts) exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "perp_metrics" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS perp_metrics (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        venue TEXT NOT NULL,
                        symbol TEXT NOT NULL,
                        ts DATETIME NOT NULL,
                        funding_rate NUMERIC(38,18),
                        open_interest NUMERIC(38,18),
                        mark_price NUMERIC(38,18),
                        index_price NUMERIC(38,18),
                        volume_24h NUMERIC(38,18),
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS perp_metrics (
                        id BIGSERIAL PRIMARY KEY,
                        venue TEXT NOT NULL,
                        symbol TEXT NOT NULL,
                        ts TIMESTAMPTZ NOT NULL,
                        funding_rate NUMERIC(38,18),
                        open_interest NUMERIC(38,18),
                        mark_price NUMERIC(38,18),
                        index_price NUMERIC(38,18),
                        volume_24h NUMERIC(38,18),
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created perp_metrics table")

    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "uq_perp_metrics_venue_symbol_ts",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_perp_metrics_venue_symbol_ts "
        "ON perp_metrics(venue, symbol, ts)",
    )
    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "ix_perp_metrics_venue_symbol_ts",
        "CREATE INDEX IF NOT EXISTS ix_perp_metrics_venue_symbol_ts "
        "ON perp_metrics(venue, symbol, ts DESC)",
    )


def _create_prediction_snapshots_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the prediction_snapshots table idempotently.

    Backs /v1/data/predictions/* per docs/plans/market-data-parity.md
    (Round 5). One row per (venue, market_id, outcome, ts) odds snapshot,
    captured every 5 minutes for the top ~100 active markets by volume from
    Polymarket Gamma (bot/services/polymarket_api.py).

    Mirrors api-ts's Drizzle schema (predictionSnapshots.ts) exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "prediction_snapshots" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS prediction_snapshots (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        venue TEXT NOT NULL,
                        market_id TEXT NOT NULL,
                        condition_id TEXT,
                        question TEXT,
                        outcome TEXT NOT NULL,
                        ts DATETIME NOT NULL,
                        price NUMERIC(38,18),
                        volume NUMERIC(38,18),
                        liquidity NUMERIC(38,18),
                        end_date DATETIME,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS prediction_snapshots (
                        id BIGSERIAL PRIMARY KEY,
                        venue TEXT NOT NULL,
                        market_id TEXT NOT NULL,
                        condition_id TEXT,
                        question TEXT,
                        outcome TEXT NOT NULL,
                        ts TIMESTAMPTZ NOT NULL,
                        price NUMERIC(38,18),
                        volume NUMERIC(38,18),
                        liquidity NUMERIC(38,18),
                        end_date TIMESTAMPTZ,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created prediction_snapshots table")

    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "uq_prediction_snapshots_venue_market_id_outcome_ts",
        "CREATE UNIQUE INDEX IF NOT EXISTS "
        "uq_prediction_snapshots_venue_market_id_outcome_ts "
        "ON prediction_snapshots(venue, market_id, outcome, ts)",
    )
    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "ix_prediction_snapshots_venue_market_id_ts",
        "CREATE INDEX IF NOT EXISTS ix_prediction_snapshots_venue_market_id_ts "
        "ON prediction_snapshots(venue, market_id, ts DESC)",
    )


def _create_lend_metrics_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the lend_metrics table idempotently.

    Backs /v1/data/lend/* per docs/plans/market-data-parity.md (Round 5).
    One row per (venue, market_id, ts) snapshot of a lending market —
    supply/borrow APY, TVL, utilization — captured every 10 minutes from
    Morpho GraphQL (bot/services/morpho_api.py).

    Mirrors api-ts's Drizzle schema (lendMetrics.ts) exactly.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    with db_engine.begin() as conn:
        if "lend_metrics" not in tables:
            if is_sqlite:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lend_metrics (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        venue TEXT NOT NULL,
                        market_id TEXT NOT NULL,
                        chain_id INTEGER,
                        loan_symbol TEXT,
                        collateral_symbol TEXT,
                        ts DATETIME NOT NULL,
                        supply_apy NUMERIC(38,18),
                        borrow_apy NUMERIC(38,18),
                        tvl NUMERIC(38,18),
                        utilization NUMERIC(38,18),
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )
                """))
            else:
                conn.execute(text("""
                    CREATE TABLE IF NOT EXISTS lend_metrics (
                        id BIGSERIAL PRIMARY KEY,
                        venue TEXT NOT NULL,
                        market_id TEXT NOT NULL,
                        chain_id INTEGER,
                        loan_symbol TEXT,
                        collateral_symbol TEXT,
                        ts TIMESTAMPTZ NOT NULL,
                        supply_apy NUMERIC(38,18),
                        borrow_apy NUMERIC(38,18),
                        tvl NUMERIC(38,18),
                        utilization NUMERIC(38,18),
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
            logger.info("Created lend_metrics table")

    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "uq_lend_metrics_venue_market_id_ts",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_lend_metrics_venue_market_id_ts "
        "ON lend_metrics(venue, market_id, ts)",
    )
    _ensure_index_lock_safe(
        db_engine,
        is_sqlite,
        "ix_lend_metrics_venue_market_id_ts",
        "CREATE INDEX IF NOT EXISTS ix_lend_metrics_venue_market_id_ts "
        "ON lend_metrics(venue, market_id, ts DESC)",
    )


def _create_x402_payment_ids_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create x402_payment_ids idempotently (x402 v2 payment-identifier extension).

    Mirrors api-ts db/schema/x402Channels.ts `x402PaymentIds` (ADR 0003). Maps a
    client payment id to the request fingerprint and the settlement it produced,
    so a retried request returns the original settlement instead of paying (or
    failing) twice. MONEY-PATH.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "x402_payment_ids" in tables:
        return
    ts = "DATETIME DEFAULT CURRENT_TIMESTAMP" if is_sqlite else "TIMESTAMP DEFAULT NOW()"
    json_type = "TEXT" if is_sqlite else "JSONB"
    with db_engine.begin() as conn:
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS x402_payment_ids (
                    payment_id VARCHAR(160) PRIMARY KEY,
                    fingerprint VARCHAR(64) NOT NULL,
                    payer VARCHAR(64),
                    settle {json_type} NOT NULL,
                    uses INTEGER NOT NULL DEFAULT 1,
                    created_at {ts}
                )
                """))


def _create_x402_channels_table(db_engine, inspector, is_sqlite: bool) -> None:
    """Create x402_channels idempotently (x402 v2 batch-settlement channel store).

    Mirrors api-ts db/schema/x402Channels.ts (ADR 0003). One row per payment
    channel; `data` holds the @x402/evm Channel record (latest signed cumulative
    voucher + claim state). MONEY-PATH: losing a row loses the right to claim
    the vouchers it holds, so this is durable storage, never a cache.
    `version` is the optimistic-concurrency counter api-ts uses for CAS.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return
    if "x402_channels" in tables:
        return
    ts = "DATETIME DEFAULT CURRENT_TIMESTAMP" if is_sqlite else "TIMESTAMP DEFAULT NOW()"
    json_type = "TEXT" if is_sqlite else "JSONB"
    with db_engine.begin() as conn:
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS x402_channels (
                    channel_id VARCHAR(80) PRIMARY KEY,
                    network VARCHAR(64),
                    payer VARCHAR(64),
                    data {json_type} NOT NULL,
                    version INTEGER NOT NULL DEFAULT 0,
                    created_at {ts},
                    updated_at {ts}
                )
                """))
        conn.execute(
            text("CREATE INDEX IF NOT EXISTS ix_x402_channels_network ON x402_channels(network)")
        )


def _create_tenant_bot_tables(db_engine, is_sqlite: bool) -> None:
    """Create the hosted-bot tables idempotently.

    Mirrors api-ts's Drizzle schema (db/schema/tenantBots.ts) per ADR 0003. api-ts
    writes them; bot/services/tenant_bot_runtime.py reads tenant_bots.
    """
    ts = "DATETIME DEFAULT CURRENT_TIMESTAMP" if is_sqlite else "TIMESTAMP DEFAULT NOW()"
    dt = "DATETIME" if is_sqlite else "TIMESTAMP"
    json_type = "TEXT" if is_sqlite else "JSONB"
    uuid_type = "TEXT" if is_sqlite else "UUID"
    pk = "TEXT PRIMARY KEY" if is_sqlite else "UUID PRIMARY KEY DEFAULT gen_random_uuid()"
    # organizations and users belong to other modules and may not exist yet on a
    # fresh database, so only references between these three tables are declared.
    statements = (
        f"""CREATE TABLE IF NOT EXISTS tenant_bots (
            id {pk},
            organization_id {uuid_type} NOT NULL,
            created_by INTEGER,
            name VARCHAR(120) NOT NULL,
            brief TEXT,
            telegram_bot_id BIGINT,
            telegram_username VARCHAR(64),
            bot_token_ciphertext TEXT,
            bot_token_nonce VARCHAR(64),
            bot_token_hash VARCHAR(64) UNIQUE,
            webhook_secret VARCHAR(64),
            status VARCHAR(20) NOT NULL DEFAULT 'draft',
            branding {json_type} NOT NULL DEFAULT '{{}}',
            skills {json_type} NOT NULL DEFAULT '[]',
            token_chain VARCHAR(32),
            token_address VARCHAR(100),
            token_symbol VARCHAR(32),
            messages_handled INTEGER NOT NULL DEFAULT 0,
            last_update_at {dt},
            provisioned_at {dt},
            created_at {ts} NOT NULL,
            updated_at {ts} NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS tenant_bots_org_idx ON tenant_bots (organization_id)",
        f"""CREATE TABLE IF NOT EXISTS tenant_bot_automations (
            id {pk},
            bot_id {uuid_type} NOT NULL REFERENCES tenant_bots(id) ON DELETE CASCADE,
            kind VARCHAR(32) NOT NULL,
            name VARCHAR(120) NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            cron VARCHAR(64) NOT NULL,
            chat_id VARCHAR(64),
            last_run_at {dt},
            next_run_at {dt},
            consecutive_failures INTEGER NOT NULL DEFAULT 0,
            created_at {ts} NOT NULL,
            updated_at {ts} NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS tenant_bot_automations_bot_idx "
        "ON tenant_bot_automations (bot_id)",
        "CREATE INDEX IF NOT EXISTS tenant_bot_automations_due_idx "
        "ON tenant_bot_automations (enabled, next_run_at)",
        f"""CREATE TABLE IF NOT EXISTS tenant_bot_runs (
            id {pk},
            automation_id {uuid_type} NOT NULL
                REFERENCES tenant_bot_automations(id) ON DELETE CASCADE,
            bot_id {uuid_type} NOT NULL REFERENCES tenant_bots(id) ON DELETE CASCADE,
            status VARCHAR(16) NOT NULL,
            reason TEXT,
            started_at {ts} NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS tenant_bot_runs_bot_idx ON tenant_bot_runs (bot_id, started_at)",
    )
    try:
        with db_engine.begin() as conn:
            for stmt in statements:
                conn.execute(text(stmt))
    except Exception as e:
        logger.warning(f"Failed to create tenant bot tables: {e}")


def _create_autopilot_tables(db_engine, inspector, is_sqlite: bool) -> None:
    """Create the autopilot tables idempotently.

    Mirrors api-ts's Drizzle schema (db/schema/autopilot.ts) per ADR 0003 — the
    two stacks share one database and either may be the first to reach a fresh
    one. Columns that Drizzle declares as Postgres enums are plain VARCHARs
    here: the values are identical strings on the wire, and whichever service
    creates the table first wins (both sides guard on existence). Python does
    not read these tables today; this exists so a Python-first deploy does not
    leave the autopilot without a schema.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    if "autopilot_agents" in tables:
        return

    ts = "DATETIME DEFAULT CURRENT_TIMESTAMP" if is_sqlite else "TIMESTAMP DEFAULT NOW()"
    pk = "INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "SERIAL PRIMARY KEY"
    json_type = "TEXT" if is_sqlite else "JSONB"
    dt = "DATETIME" if is_sqlite else "TIMESTAMP"
    real = "REAL" if is_sqlite else "REAL"

    with db_engine.begin() as conn:
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS autopilot_agents (
                    id {pk},
                    slug VARCHAR(64) NOT NULL UNIQUE,
                    name VARCHAR(120) NOT NULL,
                    description TEXT,
                    mode VARCHAR(16) NOT NULL DEFAULT 'paper',
                    status VARCHAR(16) NOT NULL DEFAULT 'paused',
                    chain VARCHAR(32) NOT NULL,
                    base_token VARCHAR(64) NOT NULL,
                    base_token_symbol VARCHAR(20) NOT NULL DEFAULT 'USDC',
                    wallet_address VARCHAR(64),
                    executor_agent_id INTEGER,
                    starting_equity_usd {real} NOT NULL DEFAULT 0,
                    thesis_engine VARCHAR(32) NOT NULL DEFAULT 'rules',
                    rules {json_type} NOT NULL DEFAULT '{{}}',
                    last_cycle_at {dt},
                    created_at {ts} NOT NULL,
                    updated_at {ts} NOT NULL
                )
            """))
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS autopilot_cycles (
                    id {pk},
                    agent_id INTEGER NOT NULL,
                    status VARCHAR(16) NOT NULL DEFAULT 'running',
                    stage VARCHAR(24) NOT NULL DEFAULT 'read',
                    candidates_scanned INTEGER NOT NULL DEFAULT 0,
                    theses_formed INTEGER NOT NULL DEFAULT 0,
                    decisions_sealed INTEGER NOT NULL DEFAULT 0,
                    decisions_executed INTEGER NOT NULL DEFAULT 0,
                    equity_usd {real},
                    error TEXT,
                    started_at {ts} NOT NULL,
                    finished_at {dt}
                )
            """))
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS autopilot_decisions (
                    id {pk},
                    agent_id INTEGER NOT NULL,
                    cycle_id INTEGER,
                    action VARCHAR(8) NOT NULL,
                    chain VARCHAR(32) NOT NULL,
                    token_address VARCHAR(64) NOT NULL,
                    token_symbol VARCHAR(32) NOT NULL,
                    size_usd {real} NOT NULL DEFAULT 0,
                    confidence {real},
                    headline TEXT,
                    thesis {json_type},
                    seal_algo VARCHAR(32) NOT NULL,
                    commitment VARCHAR(64) NOT NULL,
                    nonce VARCHAR(64) NOT NULL,
                    sealed_at {ts} NOT NULL,
                    seal_tx_hash VARCHAR(128),
                    seal_chain VARCHAR(32),
                    gate_passed BOOLEAN NOT NULL DEFAULT FALSE,
                    gates {json_type} NOT NULL DEFAULT '[]',
                    rejection_reason TEXT,
                    status VARCHAR(16) NOT NULL DEFAULT 'sealed',
                    tx_hash VARCHAR(128),
                    quote_id VARCHAR(128),
                    executed_at {dt},
                    fill_price_usd {real},
                    fill_amount VARCHAR(78),
                    realized_slippage_bps INTEGER,
                    execution_error TEXT,
                    revealed_at {dt},
                    created_at {ts} NOT NULL
                )
            """))
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS autopilot_positions (
                    id {pk},
                    agent_id INTEGER NOT NULL,
                    chain VARCHAR(32) NOT NULL,
                    token_address VARCHAR(64) NOT NULL,
                    token_symbol VARCHAR(32) NOT NULL,
                    status VARCHAR(16) NOT NULL DEFAULT 'open',
                    amount VARCHAR(78) NOT NULL DEFAULT '0',
                    cost_basis_usd {real} NOT NULL DEFAULT 0,
                    avg_entry_price_usd {real},
                    last_price_usd {real},
                    unrealized_pnl_usd {real},
                    realized_pnl_usd {real} NOT NULL DEFAULT 0,
                    take_profit_pct {real},
                    stop_loss_pct {real},
                    invalidation TEXT,
                    entry_decision_id INTEGER,
                    exit_decision_id INTEGER,
                    opened_at {ts} NOT NULL,
                    closed_at {dt},
                    updated_at {ts} NOT NULL
                )
            """))
        conn.execute(text(f"""
                CREATE TABLE IF NOT EXISTS autopilot_journal (
                    id {pk},
                    agent_id INTEGER NOT NULL,
                    cycle_id INTEGER,
                    decision_id INTEGER,
                    stage VARCHAR(24) NOT NULL,
                    level VARCHAR(16) NOT NULL DEFAULT 'info',
                    message TEXT NOT NULL,
                    data {json_type},
                    created_at {ts} NOT NULL
                )
            """))
        for stmt in (
            "CREATE INDEX IF NOT EXISTS autopilot_agents_status_idx ON autopilot_agents(status)",
            "CREATE INDEX IF NOT EXISTS autopilot_cycles_agent_idx "
            "ON autopilot_cycles(agent_id, started_at)",
            "CREATE INDEX IF NOT EXISTS autopilot_decisions_agent_idx "
            "ON autopilot_decisions(agent_id, sealed_at)",
            "CREATE INDEX IF NOT EXISTS autopilot_decisions_commitment_idx "
            "ON autopilot_decisions(commitment)",
            "CREATE INDEX IF NOT EXISTS autopilot_decisions_status_idx "
            "ON autopilot_decisions(status)",
            "CREATE INDEX IF NOT EXISTS autopilot_positions_agent_idx "
            "ON autopilot_positions(agent_id, status)",
            "CREATE INDEX IF NOT EXISTS autopilot_journal_agent_idx "
            "ON autopilot_journal(agent_id, created_at)",
        ):
            conn.execute(text(stmt))


def _create_agent_session_delegations(db_engine, inspector, is_sqlite: bool) -> None:
    """Create agent_session_delegations + indexes idempotently (additive only).

    MONEY-PATH: the partial UNIQUE index guarantees at most one ACTIVE-or-PENDING (setup in
    flight) session delegation per (agent, chain). Mirrors api-ts agentSessionDelegations.ts and
    api-ts/drizzle/0052_agent_session_delegations.sql. Partial indexes are supported
    by both SQLite (>=3.8.0) and PostgreSQL.
    """
    try:
        tables = set(inspector.get_table_names())
    except Exception:
        return

    try:
        with db_engine.begin() as conn:
            if "agent_session_delegations" not in tables:
                pk = "INTEGER PRIMARY KEY AUTOINCREMENT" if is_sqlite else "SERIAL PRIMARY KEY"
                ts = "DATETIME" if is_sqlite else "TIMESTAMP"
                now = "CURRENT_TIMESTAMP" if is_sqlite else "NOW()"
                conn.execute(text(f"""
                    CREATE TABLE IF NOT EXISTS agent_session_delegations (
                        id {pk},
                        agent_id INTEGER NOT NULL,
                        chain_id INTEGER NOT NULL,
                        owner_address VARCHAR(64) NOT NULL,
                        session_wallet_id INTEGER NOT NULL,
                        session_address VARCHAR(64) NOT NULL,
                        delegator_impl VARCHAR(64) NOT NULL,
                        swap_delegation TEXT NOT NULL,
                        gas_delegation TEXT,
                        per_tx_cap_wei VARCHAR(78) NOT NULL,
                        daily_cap_wei VARCHAR(78) NOT NULL,
                        period_start {ts} NOT NULL,
                        status VARCHAR(20) NOT NULL DEFAULT 'pending',
                        setup_tx_hash VARCHAR(255),
                        revoke_tx_hash VARCHAR(255),
                        created_at {ts} NOT NULL DEFAULT {now},
                        updated_at {ts} NOT NULL DEFAULT {now},
                        revoked_at {ts}
                    )
                """))
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_agent_session_delegations_agent_chain "
                    "ON agent_session_delegations(agent_id, chain_id)"
                )
            )
            # Replace a legacy index whose predicate covered only 'active'.
            if is_sqlite:
                idx_def_sql = (
                    "SELECT sql FROM sqlite_master "
                    "WHERE type = 'index' AND name = 'uq_agent_session_delegations_active'"
                )
            else:
                idx_def_sql = (
                    "SELECT indexdef FROM pg_indexes "
                    "WHERE indexname = 'uq_agent_session_delegations_active'"
                )
            idx_def = conn.execute(text(idx_def_sql)).scalar()
            if idx_def is not None and "pending" not in str(idx_def):
                conn.execute(text("DROP INDEX IF EXISTS uq_agent_session_delegations_active"))
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_session_delegations_active "
                    "ON agent_session_delegations(agent_id, chain_id) "
                    "WHERE status IN ('active', 'pending')"
                )
            )
    except Exception as e:
        logger.warning(f"Failed to create agent_session_delegations ({type(e).__name__}): {e}")
