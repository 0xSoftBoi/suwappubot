"""Who acted on which card, and which later swap that probably led to.

An intent is a note, not a permission. It names a market and nothing else, and no
quote, build or execution route reads this table. The live path is the normal
ticket: it quotes, reviews and signs by itself.

``link_outcomes`` only reads ``swap_transactions``. A link means "the same person
completed a swap in the same token on the same chain within half an hour". That
is likely, not proven, and nothing should present it as more.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import and_, exists, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import aliased

from bot.config.settings import settings
from bot.config.tokens import get_token_address
from bot.models.social_paper import SocialTradeIntent
from bot.models.swap import SwapStatus, SwapTransaction
from bot.services.social_feed.actions import actions_paused, card_action, registry_symbol
from bot.services.social_feed.feed import find_visible_root
from bot.services.social_feed.paper import ReadRisk
from bot.services.social_feed.paper_market import Refused
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

MATCH_WINDOW = timedelta(minutes=30)
# A swap started inside the window can settle much later, so keep looking.
SETTLE_WINDOW = timedelta(hours=24)
# Two taps in a row are one decision.
REPEAT_WINDOW = timedelta(seconds=10)
INTERVAL_SECONDS = 60
BATCH_SIZE = 500


async def record_intent(
    user_id: int, event_id: str, kind: str, shown_risk: Optional[str], read_risk: ReadRisk
) -> dict:
    """Write down a tap on a card and return which market to open, if any.

    ``shown_risk`` is the warning status the client says was on screen. It is kept
    next to the server's own reading and decides nothing.
    """

    def _market() -> tuple[str, str]:
        with get_session() as session:
            row = find_visible_root(session, user_id, event_id)
            if row is None:
                raise Refused("event_gone")
            return row[0].chain or "", row[0].token or ""

    chain, token = await run_in_db(_market)
    risk = await read_risk(chain, token)

    def _write() -> dict:
        now = datetime.utcnow()
        with get_session() as session:
            row = find_visible_root(session, user_id, event_id)
            if row is None:
                raise Refused("event_gone")
            event = row[0]
            action = card_action(
                event, now, paused=actions_paused(session), risk_status=risk.get("status")
            )
            allowed = action["paper"] if kind == "paper" else action
            answer = {
                "kind": kind,
                "eligible": allowed["eligible"],
                "reasonCode": allowed["reasonCode"],
                "reason": allowed["reason"],
                "market": {"chain": chain, "token": token} if allowed["eligible"] else None,
            }
            status = "open" if allowed["eligible"] else "blocked"
            repeat = (
                session.query(SocialTradeIntent)
                .filter(
                    SocialTradeIntent.user_id == user_id,
                    SocialTradeIntent.event_root_id == event.root_id,
                    SocialTradeIntent.kind == kind,
                    SocialTradeIntent.status == status,
                    SocialTradeIntent.created_at >= now - REPEAT_WINDOW,
                )
                .first()
            )
            if repeat is not None:
                return {"id": repeat.intent_id, **answer}
            intent = SocialTradeIntent(
                intent_id=str(uuid.uuid4()),
                user_id=user_id,
                kind=kind,
                event_root_id=event.root_id,
                chain=chain,
                token=registry_symbol(chain, token),
                token_address=get_token_address(token, chain),
                risk={**risk, "shown": shown_risk or "unchecked"},
                eligible=allowed["eligible"],
                reason_code=allowed["reasonCode"],
                status=status,
                created_at=now,
            )
            session.add(intent)
            session.flush()
            return {"id": intent.intent_id, **answer}

    return await run_in_db(_write)


def _same_market(chain_column, token_column):
    token = func.lower(token_column)
    return and_(
        func.lower(chain_column) == func.lower(SocialTradeIntent.chain),
        or_(
            token == func.lower(SocialTradeIntent.token),
            token == func.lower(SocialTradeIntent.token_address),
        ),
    )


def link_outcomes(now: Optional[datetime] = None) -> dict[str, int]:
    """Link open live intents to swaps that completed, and expire the rest.

    A swap goes to the last tap before it, and to one intent at most:
    ``matched_swap_id`` is unique, so two workers can't both count it.
    """
    now = now or datetime.utcnow()
    counts = {"matched": 0, "expired": 0}
    with get_session() as session:
        taken = aliased(SocialTradeIntent)
        pairs = (
            session.query(SocialTradeIntent, SwapTransaction.id)
            .join(
                SwapTransaction,
                and_(
                    SwapTransaction.user_id == SocialTradeIntent.user_id,
                    SwapTransaction.created_at >= SocialTradeIntent.created_at,
                    SwapTransaction.created_at <= SocialTradeIntent.created_at + MATCH_WINDOW,
                ),
            )
            .filter(
                SocialTradeIntent.status == "open",
                SocialTradeIntent.kind == "live",
                SocialTradeIntent.created_at >= now - MATCH_WINDOW - SETTLE_WINDOW,
                SwapTransaction.status == SwapStatus.COMPLETED.value,
                # Agents and automatic copies trade by themselves, not from a tap.
                SwapTransaction.agent_id.is_(None),
                or_(
                    SwapTransaction.idempotency_key.is_(None),
                    ~SwapTransaction.idempotency_key.startswith("copy_", autoescape=True),
                ),
                or_(
                    _same_market(SwapTransaction.to_chain, SwapTransaction.to_token),
                    _same_market(SwapTransaction.from_chain, SwapTransaction.from_token),
                ),
                ~exists().where(taken.matched_swap_id == SwapTransaction.id),
            )
            .order_by(
                SwapTransaction.created_at.asc(),
                SwapTransaction.id.asc(),
                SocialTradeIntent.id.desc(),
            )
            .limit(BATCH_SIZE)
            # Another worker on the same pass takes other rows.
            .with_for_update(of=SocialTradeIntent, skip_locked=True)
            .all()
        )
        used_swaps: set[int] = set()
        for intent, swap_id in pairs:
            if swap_id in used_swaps or intent.status != "open":
                continue
            used_swaps.add(swap_id)
            try:
                with session.begin_nested():
                    intent.status, intent.matched_swap_id = "matched", swap_id
                    intent.matched_at = now
                    session.flush()
                counts["matched"] += 1
            except IntegrityError:
                session.expire(intent)  # The other worker linked this swap.

        counts["expired"] = (
            session.query(SocialTradeIntent)
            .filter(
                SocialTradeIntent.status == "open",
                SocialTradeIntent.created_at < now - MATCH_WINDOW - SETTLE_WINDOW,
            )
            .update({"status": "expired"}, synchronize_session=False)
        )
    return counts


class SocialIntentLinker:
    def __init__(self, interval_seconds: int = INTERVAL_SECONDS):
        self._interval = interval_seconds
        self._task: Optional[asyncio.Task] = None

    async def start(self) -> None:
        if self._task is None and settings.SOCIAL_FEED_ENABLED:
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _loop(self) -> None:
        while True:
            try:
                await run_in_db(link_outcomes)
            except Exception:
                logger.exception("[social_feed] linking intents failed")
            await asyncio.sleep(self._interval)


social_intent_linker = SocialIntentLinker()
