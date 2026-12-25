"""Background monitor for HyperLiquid ecosystem state (TWAP, staking, vaults).

Webhooks don't exist for these, so we poll: running TWAPs are reconciled against
the on-chain ``twapHistory`` state (executed size + terminal status), undelegations
are cleared once their 1-day lockup passes, and vault equity/PnL is refreshed so
the portfolio stays accurate. Mirrors the PerpsMonitor lifecycle.
"""

import asyncio
import logging
from typing import Optional
from datetime import datetime, timezone, timedelta
from decimal import Decimal

from bot.services.hyperliquid_client import hyperliquid_client
from bot.models.perps import HyperLiquidAccount
from bot.models.hl_ecosystem import HLTwapOrder, HLStakeRecord, HLVaultPosition
from database.db import get_session

logger = logging.getLogger(__name__)

_TWAP_TERMINAL = ("finished", "terminated", "error")


def _twap_entry_status(entry: Optional[dict]) -> Optional[str]:
    return ((entry or {}).get("status") or {}).get("status")


class HLEcosystemMonitor:
    """Polls and reconciles HyperLiquid staking, vault, and TWAP state."""

    POLL_INTERVAL = 60  # seconds

    def __init__(self):
        self._running = False
        self._task = None
        self._bot = None
        self._ambiguous_twaps: set[int] = set()  # row ids already logged as ambiguous

    async def start(self, bot=None):
        if self._running:
            return
        self._bot = bot
        self._running = True
        self._task = asyncio.create_task(self._monitor_loop())
        logger.info("HyperLiquid ecosystem monitor started")

    async def stop(self):
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        logger.info("HyperLiquid ecosystem monitor stopped")

    async def _monitor_loop(self):
        import time as _time
        from bot.utils.redis_cache import redis_cache

        while self._running:
            try:
                await self._tick()
                await redis_cache.set(
                    "service:hl_ecosystem_monitor:heartbeat", _time.time(), ttl_seconds=180
                )
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error(f"HL ecosystem monitor error: {e}")
            await asyncio.sleep(self.POLL_INTERVAL)

    async def _tick(self):
        await self._sync_twaps()
        await self._clear_unlocked_undelegations()
        await self._refresh_vault_positions()

    @staticmethod
    def _match_twap_entry(history: list, market: str, side: str, created_at) -> Optional[dict]:
        """Closest twapHistory entry by coin + side + start time (5-minute window).

        Only a similarity test: two like orders can both match one entry. Callers
        go through ``_resolve_twap_entry``, which prefers the venue's twapId.
        """
        coin = market.split("-")[0].upper()
        want_side = "B" if side == "long" else "A"
        created = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
        created_ms = int(created.timestamp() * 1000)
        best, best_dt = None, 5 * 60 * 1000
        for e in history:
            st = e.get("state", {})
            if (st.get("coin", "") or "").upper() != coin or st.get("side") != want_side:
                continue
            ts = int(st.get("timestamp", 0) or e.get("time", 0) or 0)
            dt = abs(ts - created_ms)
            if dt <= best_dt:
                best, best_dt = e, dt
        return best

    def _resolve_twap_entry(self, history: list, row, rows: list) -> Optional[dict]:
        """Return the twapHistory entry that belongs to ``row``, or None.

        An entry with a ``twapId`` belongs to that order and no other. The venue
        documents the field as optional, so an entry without one is matched by
        coin/side/start time, but only if it is the sole order that fits this row
        and no other row in ``rows`` (the user's nearby orders in any status, as a
        closed or cancelled one still owns its entry) could own it. Otherwise the
        row stays open: its own slice fills or its deadline will close it.
        """

        def pick(entries):
            # One order can have several records (activated, then finished).
            return next((e for e in entries if _twap_entry_status(e) in _TWAP_TERMINAL), entries[0])

        by_id: dict = {}
        without_id = []
        for e in history:
            if e.get("twapId") is None:
                without_id.append(e)
            else:
                by_id.setdefault(str(e["twapId"]), []).append(e)

        if row.twap_id in by_id:
            return pick(by_id[row.twap_id])

        def fits(entry, r):
            return self._match_twap_entry([entry], r.market, r.side, r.created_at) is not None

        candidates = [e for e in without_id if fits(e, row)]
        if not candidates:
            return None
        starts = {(e.get("state") or {}).get("timestamp") for e in candidates}
        ended = [e for e in candidates if _twap_entry_status(e) in _TWAP_TERMINAL]
        rivals = [
            r.id
            for r in rows
            if r.id != row.id and r.twap_id not in by_id and any(fits(e, r) for e in candidates)
        ]
        if len(starts) == 1 and len(ended) <= 1 and not rivals:
            return pick(candidates)
        if row.id not in self._ambiguous_twaps:
            self._ambiguous_twaps.add(row.id)
            logger.warning(
                "TWAP row %s (twapId %s): history match is ambiguous "
                "(%d candidate orders, rival rows %s); leaving it open",
                row.id,
                row.twap_id,
                len(starts),
                rivals,
            )
        return None

    async def _sync_twaps(self):
        """Reconcile running TWAPs against on-chain state.

        Exact ``filled_size`` and notional come from per-twapId slice fills
        (userTwapSliceFills — the ground truth for amount); terminal status
        (finished/terminated/error) comes from the twapHistory entry that belongs
        to this order (see ``_resolve_twap_entry``). A TWAP is also resolved when
        its exact fill reaches the ordered size.
        """
        now = datetime.now(timezone.utc)
        with get_session() as session:
            user_ids = [
                uid
                for (uid,) in session.query(HLTwapOrder.user_id)
                .filter(HLTwapOrder.status == "running")
                .distinct()
                .all()
            ]
        for user_id in user_ids:
            try:
                with get_session() as session:
                    acct = (
                        session.query(HyperLiquidAccount)
                        .filter_by(user_id=user_id, is_active=True)
                        .first()
                    )
                    addr = acct.hl_address if acct else None
                if not addr:
                    continue
                filled_by_id = await hyperliquid_client.get_twap_filled_by_id(addr)
                history = await hyperliquid_client.get_twap_history(addr)
                notes = []
                with get_session() as session:
                    rows = (
                        session.query(HLTwapOrder)
                        .filter_by(user_id=user_id, status="running")
                        .all()
                    )
                    if not rows:
                        continue
                    # Closed rows still own their history entry, so load every order
                    # that could compete for one (two 5-minute match windows apart).
                    oldest = min(t.created_at for t in rows) - timedelta(minutes=10)
                    nearby = (
                        session.query(HLTwapOrder)
                        .filter(HLTwapOrder.user_id == user_id, HLTwapOrder.created_at >= oldest)
                        .all()
                    )
                    for t in rows:
                        # Exact fill for THIS twap by id (ground truth).
                        exact = filled_by_id.get(str(t.twap_id))
                        filled = exact["sz"] if exact else None
                        ntl = exact["ntl"] if exact else 0.0
                        if filled is not None:
                            t.filled_size = Decimal(str(filled))

                        ordered = float(t.size or 0)
                        entry = self._resolve_twap_entry(history, t, nearby)
                        status = _twap_entry_status(entry)
                        # Fall back to executedNtl from history if no slice fills yet.
                        if entry and not ntl:
                            ntl = float((entry.get("state", {}) or {}).get("executedNtl", 0) or 0)

                        terminal = None
                        if status in _TWAP_TERMINAL:
                            terminal = status
                        elif filled is not None and ordered > 0 and filled >= ordered * 0.999:
                            terminal = "finished"
                        else:
                            created = t.created_at or now
                            if created.tzinfo is None:
                                created = created.replace(tzinfo=timezone.utc)
                            if now >= created + timedelta(minutes=int(t.minutes) + 10):
                                # Safety net: window long past, stop polling.
                                terminal = "finished"

                        if terminal:
                            t.status = terminal
                            t.finished_at = now
                            self._ambiguous_twaps.discard(t.id)
                            notes.append(
                                (
                                    terminal,
                                    t.side,
                                    float(t.filled_size or 0),
                                    ordered,
                                    t.market,
                                    ntl,
                                )
                            )
                for status, side, exec_sz, total_sz, market, ntl in notes:
                    verb = {
                        "finished": "completed",
                        "terminated": "stopped early",
                        "error": "errored",
                    }.get(status, status)
                    await self._notify_user(
                        user_id,
                        f"\U0001f552 TWAP {verb}: {side.upper()} {market} — "
                        f"filled {exec_sz:g}/{total_sz:g} (${ntl:,.2f}).",
                    )
            except Exception as e:
                logger.debug("twap sync failed for user %s: %s", user_id, e)

    async def _clear_unlocked_undelegations(self):
        """Notify + clear stake records whose 1-day undelegation lockup has passed."""
        now = datetime.now(timezone.utc)
        to_notify = []
        with get_session() as session:
            locked = (
                session.query(HLStakeRecord).filter(HLStakeRecord.locked_until.isnot(None)).all()
            )
            for r in locked:
                lu = r.locked_until
                if lu and lu.tzinfo is None:
                    lu = lu.replace(tzinfo=timezone.utc)
                if lu and now >= lu:
                    r.locked_until = None
                    to_notify.append((r.user_id, r.validator_name or r.validator[:10]))
        for user_id, name in to_notify:
            await self._notify_user(
                user_id,
                f"\U0001f53a Unstaking from {name} unlocked — HYPE is back in your staking balance "
                "(`/stakemove <amount> out` to move it to spot).",
            )

    async def _refresh_vault_positions(self):
        """Refresh stored vault equity/PnL so the portfolio view stays accurate."""
        with get_session() as session:
            rows = session.query(HLVaultPosition).filter(HLVaultPosition.is_open.is_(True)).all()
            user_ids = {r.user_id for r in rows}
        for user_id in user_ids:
            try:
                with get_session() as session:
                    account = (
                        session.query(HyperLiquidAccount)
                        .filter_by(user_id=user_id, is_active=True)
                        .first()
                    )
                    addr = account.hl_address if account else None
                if not addr:
                    continue
                equities = {
                    (e.get("vaultAddress", "") or "").lower(): float(e.get("equity", 0) or 0)
                    for e in await hyperliquid_client.get_user_vault_equities(addr)
                }
                with get_session() as session:
                    positions = (
                        session.query(HLVaultPosition)
                        .filter_by(user_id=user_id, is_open=True)
                        .all()
                    )
                    for p in positions:
                        eq = equities.get(p.vault_address.lower())
                        if eq is not None:
                            p.equity_usd = Decimal(str(round(eq, 2)))
                            p.is_open = eq > 0
            except Exception as e:
                logger.debug("vault refresh failed for user %s: %s", user_id, e)

    async def _notify_user(self, user_id: int, message: str):
        if not self._bot:
            return
        try:
            from bot.models.user import User

            with get_session() as session:
                user = session.query(User).get(user_id)
                if user and user.telegram_id:
                    await self._bot.send_message(
                        chat_id=user.telegram_id, text=message, parse_mode="Markdown"
                    )
        except Exception as e:
            logger.error(f"Failed to notify user {user_id}: {e}")


# Global instance
hl_ecosystem_monitor = HLEcosystemMonitor()
