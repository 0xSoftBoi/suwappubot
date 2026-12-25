"""Paper accounts, previews, fills and paper copies.

Every fill is priced here, from a price this server just fetched. Nothing the
client sends sets a price, a cost or a limit, and nothing here can reach the swap
engine, a wallet or a signer.

The account row is locked while a fill is written, so two taps can't spend the
same dollar. Network calls happen before that, never inside a database session.
"""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal, localcontext
from typing import Awaitable, Callable, Optional

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from bot.config.tokens import get_token_address
from bot.models.social_feed import SocialTradeEvent
from bot.models.social_paper import (
    SocialPaperAccount,
    SocialPaperFill,
    SocialPaperPosition,
    SocialPaperPreview,
    SocialTradeIntent,
)
from bot.services.social_feed import paper_market
from bot.services.social_feed.actions import (
    REASONS,
    STALE_AFTER,
    actions_paused,
    apply_risk,
    market_action,
    registry_symbol,
)
from bot.services.social_feed.feed import find_visible_root
from bot.services.social_feed.paper_market import Priced, Refused
from bot.services.social_feed.serialize import iso
from bot.services.social_feed.visibility import TRADE_TYPES, token_key
from bot.utils.money import d, q_usd, quantize
from bot.utils.redis_cache import redis_cache
from database.db import get_session, run_in_db

MODE = "paper"
STARTING_USD = Decimal("10000")

PREVIEW_TTL = timedelta(seconds=20)
# Past its expiry a preview is priced again. Past this it is refused.
PREVIEW_MAX_AGE = timedelta(minutes=15)
PREVIEW_KEEP = timedelta(days=30)
# How far a new price may be from the one shown, either way.
MAX_PRICE_MOVE = Decimal("0.01")

MIN_TRADE_USD = Decimal("1")
# Limits on getting in. Selling is always allowed at whatever it is worth.
MIN_LIQUIDITY_USD = Decimal("10000")
MAX_BUY_IMPACT = Decimal("0.10")
MAX_POSITIONS = 50

COPY_TRADE_USD = Decimal("100")
COPY_DAILY_USD = Decimal("1000")

MARK_CACHE_SECONDS = 30

# Looks up the token warnings for (chain, token). It lives with the API routes, so
# it is passed in.
ReadRisk = Callable[[str, str], Awaitable[dict]]


def num(value: Optional[Decimal]) -> Optional[str]:
    """Decimal text without an exponent or padding zeros. Money is never a float."""
    if value is None:
        return None
    text = format(d(value), "f")
    text = text.rstrip("0").rstrip(".") if "." in text else text
    return "0" if text in ("", "-0") else text


# -- accounts ----------------------------------------------------------------


def _open_account(session: Session, user_id: int, lock: bool = False):
    query = session.query(SocialPaperAccount).filter(
        SocialPaperAccount.user_id == user_id, SocialPaperAccount.closed_at.is_(None)
    )
    return (query.with_for_update() if lock else query).first()


def _ensure_account(session: Session, user_id: int, lock: bool = False) -> SocialPaperAccount:
    account = _open_account(session, user_id, lock)
    if account is not None:
        return account
    last = (
        session.query(func.max(SocialPaperAccount.number))
        .filter(SocialPaperAccount.user_id == user_id)
        .scalar()
    )
    try:
        with session.begin_nested():
            session.add(
                SocialPaperAccount(
                    user_id=user_id,
                    number=int(last or 0) + 1,
                    starting_usd=STARTING_USD,
                    cash_usd=STARTING_USD,
                    realized_pnl_usd=Decimal(0),
                )
            )
            session.flush()
    except IntegrityError:
        pass  # Another request opened it first.
    return _open_account(session, user_id, lock)


def _account_header(account: Optional[SocialPaperAccount]) -> dict:
    return {
        "number": account.number if account else 1,
        "startingUsd": num(account.starting_usd if account else STARTING_USD),
        "openedAt": iso(account.opened_at) if account else None,
    }


def _held(session: Session, account_id: int, key: str) -> Optional[SocialPaperPosition]:
    return (
        session.query(SocialPaperPosition).filter_by(account_id=account_id, token_key=key).first()
    )


# -- pricing a request ---------------------------------------------------------


@dataclass(frozen=True)
class _Plan:
    """What is being traded, settled before any price is fetched."""

    account_id: int
    chain: str
    token: str
    address: str
    key: str
    side: str
    event_root_id: Optional[str]
    held_units: Decimal
    cash: Decimal
    action: dict


def _plan(
    user_id: int,
    event_id: Optional[str],
    chain: Optional[str],
    token: Optional[str],
    side: Optional[str],
) -> _Plan:
    with get_session() as session:
        occurred_at = root_id = None
        if event_id:
            row = find_visible_root(session, user_id, event_id)
            if row is None:
                raise Refused("event_gone")
            event = row[0]
            chain, token, occurred_at = event.chain, event.token, event.occurred_at
            root_id = event.root_id
            side = side or ("sell" if event.side == "sell" else "buy")
        chain, side = (chain or "").strip().lower(), side or "buy"
        action = market_action(
            chain,
            token,
            datetime.utcnow(),
            # Being old is a reason not to follow someone in. It never traps a holder.
            occurred_at=occurred_at if side == "buy" else None,
            paused=actions_paused(session),
        )
        if not action["paper"]["eligible"]:
            raise Refused(action["paper"]["reasonCode"])
        address = get_token_address(token or "", chain) or ""
        account = _ensure_account(session, user_id)
        key = token_key(chain, address)
        position = _held(session, account.id, key)
        return _Plan(
            account_id=account.id,
            chain=chain,
            token=registry_symbol(chain, token or ""),
            address=address,
            key=key,
            side=side,
            event_root_id=root_id,
            held_units=position.units if position else Decimal(0),
            cash=account.cash_usd,
            action=action,
        )


async def _fee_rate(user_id: int) -> Decimal:
    """The platform fee this person would pay on a real swap."""
    from bot.services.fee_service import fee_service
    from bot.services.x402_service import x402_service

    try:
        tier = await x402_service.get_tier(user_id)
    except Exception:
        tier = None  # Same fallback as a real quote: the standard rate.
    return Decimal(fee_service.get_fee_bps(tier)) / 10000


async def _price(
    user_id: int, chain: str, address: str, side: str, *, cash=None, units=None, market=None
) -> Priced:
    """Fetch what is missing, price the trade and hold a buy to the limits."""
    if market is None:
        market = await paper_market.fetch_price(chain, address)
    if side == "buy" and market.liquidity < MIN_LIQUIDITY_USD:
        raise Refused("low_liquidity")
    rate = await _fee_rate(user_id)
    if side == "sell":
        return await paper_market.price_sell(chain, address, units, market, rate)
    priced = await paper_market.price_buy(chain, address, cash, market, rate)
    if priced.impact_rate > MAX_BUY_IMPACT:
        raise Refused("high_impact")
    return priced


def _priced_columns(priced: Priced) -> dict:
    return {
        "units": priced.units,
        "cash_usd": priced.cash,
        "fill_price_usd": priced.fill_price,
        "market_price_usd": priced.market.price,
        "liquidity_usd": priced.market.liquidity,
        "price_source": priced.market.source,
        "priced_at": priced.market.at,
        "fee_usd": priced.fee,
        "impact_usd": priced.impact,
        "network_fee_usd": priced.network_fee,
        "cost_basis": priced.basis,
        "quote_source": priced.quote_source,
    }


COST_NOTES = {
    "quote": "Based on a live quote for this size",
    "model": "Estimated from pool size, because no live quote was available",
}


def _trade_payload(row) -> dict:
    """The part a preview and a fill have in common."""
    with localcontext() as ctx:
        ctx.prec = 60
        if row.side == "buy":
            value = row.cash_usd - row.fee_usd - (row.network_fee_usd or 0)
        else:
            value = row.units * row.market_price_usd
        percent = quantize(d(row.impact_usd) / value * 100, 4) if value else Decimal(0)
    return {
        "eventId": row.event_root_id,
        "market": {"chain": row.chain, "token": row.token},
        "side": row.side,
        "units": num(row.units),
        "amountUsd": num(row.cash_usd),
        "fillPriceUsd": num(row.fill_price_usd),
        "price": {
            "usd": num(row.market_price_usd),
            "source": row.price_source,
            "at": iso(row.priced_at),
            "liquidityUsd": num(row.liquidity_usd),
        },
        "costs": {
            "platformFeeUsd": num(row.fee_usd),
            "priceImpactUsd": num(row.impact_usd),
            "priceImpactPercent": num(percent),
            # Null when no source gave one. It is then not charged either.
            "networkFeeUsd": num(row.network_fee_usd),
            "basis": row.cost_basis,
            "quoteSource": row.quote_source,
            "note": COST_NOTES[row.cost_basis],
        },
        "risk": row.risk,
    }


# -- previews ------------------------------------------------------------------


async def preview(
    user_id: int,
    *,
    read_risk: ReadRisk,
    event_id: Optional[str] = None,
    chain: Optional[str] = None,
    token: Optional[str] = None,
    side: Optional[str] = None,
    amount_usd: Optional[Decimal] = None,
    percent: Optional[Decimal] = None,
) -> dict:
    """Price one trade and keep it for a few seconds. ``percent`` is of a holding."""
    plan = await run_in_db(_plan, user_id, event_id, chain, token, side)
    risk = await read_risk(plan.chain, plan.token)

    if plan.side == "buy":
        cash = q_usd(amount_usd)
        if cash < MIN_TRADE_USD:
            raise Refused("amount_too_small")
        if cash > plan.cash:
            raise Refused("not_enough_cash")
        priced = await _price(user_id, plan.chain, plan.address, "buy", cash=cash)
    else:
        if plan.held_units <= 0:
            raise Refused("not_enough_held")
        market = await paper_market.fetch_price(plan.chain, plan.address)
        units = _units_to_sell(plan.held_units, amount_usd, percent, market.price)
        priced = await _price(user_id, plan.chain, plan.address, "sell", units=units, market=market)

    def _store() -> dict:
        now = datetime.utcnow()
        with get_session() as session:
            session.query(SocialPaperPreview).filter(
                SocialPaperPreview.user_id == user_id,
                SocialPaperPreview.created_at < now - PREVIEW_KEEP,
            ).delete(synchronize_session=False)
            row = SocialPaperPreview(
                preview_id=str(uuid.uuid4()),
                user_id=user_id,
                account_id=plan.account_id,
                event_root_id=plan.event_root_id,
                side=plan.side,
                chain=plan.chain,
                token=plan.token,
                token_key=plan.key,
                risk=risk,
                created_at=now,
                expires_at=now + PREVIEW_TTL,
                **_priced_columns(priced),
            )
            session.add(row)
            session.flush()
            action = _with_risk(plan.action, plan.side, risk)["paper"]
            change = -row.cash_usd if row.side == "buy" else row.cash_usd
            return {
                "mode": MODE,
                "previewId": row.preview_id,
                **_trade_payload(row),
                "cashAfterUsd": num(plan.cash + change),
                "requiresAcknowledgement": action["requiresAcknowledgement"],
                "acknowledgement": action["reason"],
                "expiresAt": iso(row.expires_at),
                "expiresInSeconds": int(PREVIEW_TTL.total_seconds()),
            }

    return await run_in_db(_store)


def _with_risk(action: dict, side: str, risk: dict) -> dict:
    # Warnings are about getting in. Nobody has to accept them to get out.
    return apply_risk(action, risk.get("status")) if side == "buy" else action


def _units_to_sell(
    held: Decimal, amount_usd: Optional[Decimal], percent: Optional[Decimal], price: Decimal
) -> Decimal:
    with localcontext() as ctx:
        ctx.prec = 60
        if percent is not None:
            wanted = held if percent == 100 else held * percent / 100
        else:
            wanted = d(amount_usd) / price
        units = quantize(wanted, paper_market.UNIT_PLACES)
        if units > held:
            raise Refused("not_enough_held")
        if units != held and units * price < MIN_TRADE_USD:
            raise Refused("amount_too_small")
        return units


# -- fills ---------------------------------------------------------------------


def _fill_payload(row: SocialPaperFill, account_number: int) -> dict:
    return {
        "mode": MODE,
        "fillId": row.fill_id,
        "accountNumber": account_number,
        "source": row.source,
        **_trade_payload(row),
        "riskAcknowledged": bool(row.risk_acknowledged),
        "realizedPnlUsd": num(row.realized_pnl_usd),
        "cashAfterUsd": num(row.cash_after_usd),
        "filledAt": iso(row.created_at),
    }


def _find_fill(session: Session, user_id: int, key: str):
    return (
        session.query(SocialPaperFill, SocialPaperAccount.number)
        .join(SocialPaperAccount, SocialPaperAccount.id == SocialPaperFill.account_id)
        .filter(SocialPaperFill.user_id == user_id, SocialPaperFill.idempotency_key == key)
        .first()
    )


def _replayed(session: Session, user_id: int, key: str, preview_id: Optional[str]):
    found = _find_fill(session, user_id, key)
    if found is None:
        return None
    if found[0].preview_id != preview_id:
        raise Refused("idempotency_key_reused")
    return _fill_payload(*found)


def _read_preview(user_id: int, preview_id: str) -> SocialPaperPreview:
    with get_session() as session:
        row = (
            session.query(SocialPaperPreview)
            .filter_by(preview_id=preview_id, user_id=user_id)
            .first()
        )
        if row is None:
            raise Refused("preview_not_found")
        session.expunge(row)
        return row


def _write_fill(
    user_id: int,
    *,
    key: str,
    source: str,
    row: SocialPaperPreview,
    acknowledged: bool,
    account_id: Optional[int] = None,
    preview_id: Optional[str] = None,
) -> dict:
    """Check everything again under the account lock, then move the paper money."""
    now = datetime.utcnow()
    with get_session() as session:
        account = _ensure_account(session, user_id, lock=True)
        done = _replayed(session, user_id, key, preview_id)
        if done:
            return done
        if account_id is not None and account.id != account_id:
            raise Refused("account_reset")
        if preview_id and session.query(SocialPaperFill).filter_by(preview_id=preview_id).first():
            raise Refused("preview_used")

        occurred_at = None
        if row.event_root_id:
            visible = find_visible_root(session, user_id, row.event_root_id)
            if visible is None:
                raise Refused("event_gone")
            occurred_at = visible[0].occurred_at
        action = market_action(
            row.chain,
            row.token,
            now,
            occurred_at=occurred_at if row.side == "buy" else None,
            paused=actions_paused(session),
        )
        allowed = _with_risk(action, row.side, row.risk)["paper"]
        if not allowed["eligible"]:
            raise Refused(allowed["reasonCode"])
        if allowed["requiresAcknowledgement"] and not acknowledged:
            raise Refused("risk_not_acknowledged")
        if source == "copy" and row.side == "buy":
            _check_copy_limit(session, user_id, row.cash_usd, now)

        realized = _apply(session, account, row)
        fill = SocialPaperFill(
            fill_id=str(uuid.uuid4()),
            user_id=user_id,
            account_id=account.id,
            idempotency_key=key,
            preview_id=preview_id,
            source=source,
            risk_acknowledged=bool(allowed["requiresAcknowledgement"]),
            realized_pnl_usd=realized,
            cash_after_usd=account.cash_usd,
            created_at=now,
            **{name: getattr(row, name) for name in _TRADE_COLUMNS},
        )
        session.add(fill)
        session.flush()
        if source == "card":
            _link_paper_intent(session, user_id, fill, now)
        return _fill_payload(fill, account.number)


_TRADE_COLUMNS = (
    "event_root_id",
    "side",
    "chain",
    "token",
    "token_key",
    "units",
    "cash_usd",
    "fill_price_usd",
    "market_price_usd",
    "liquidity_usd",
    "price_source",
    "priced_at",
    "fee_usd",
    "impact_usd",
    "network_fee_usd",
    "cost_basis",
    "quote_source",
    "risk",
)


def _apply(
    session: Session, account: SocialPaperAccount, row: SocialPaperPreview
) -> Optional[Decimal]:
    """Update cash and the position. Returns the realized result of a sell."""
    position = _held(session, account.id, row.token_key)
    if row.side == "buy":
        if account.cash_usd < row.cash_usd:
            raise Refused("not_enough_cash")
        if position is None:
            count = session.query(SocialPaperPosition).filter_by(account_id=account.id).count()
            if count >= MAX_POSITIONS:
                raise Refused("too_many_positions")
            position = SocialPaperPosition(
                account_id=account.id,
                chain=row.chain,
                token=row.token,
                token_key=row.token_key,
                units=Decimal(0),
                cost_usd=Decimal(0),
            )
            session.add(position)
        account.cash_usd -= row.cash_usd
        with localcontext() as ctx:
            ctx.prec = 60
            position.units += row.units
        position.cost_usd += row.cash_usd
        return None

    if position is None or position.units < row.units:
        raise Refused("not_enough_held")
    with localcontext() as ctx:
        ctx.prec = 60
        if position.units == row.units:
            cost = position.cost_usd
            session.delete(position)
        else:
            cost = q_usd(position.cost_usd * row.units / position.units)
            position.units -= row.units
            position.cost_usd -= cost
    realized = row.cash_usd - cost
    account.cash_usd += row.cash_usd
    account.realized_pnl_usd += realized
    return realized


def _link_paper_intent(session: Session, user_id: int, fill: SocialPaperFill, now: datetime):
    intent = (
        session.query(SocialTradeIntent)
        .filter_by(user_id=user_id, kind="paper", status="open", event_root_id=fill.event_root_id)
        .order_by(SocialTradeIntent.id.desc())
        .first()
    )
    if intent is not None:
        intent.status, intent.paper_fill_id, intent.matched_at = "matched", fill.fill_id, now


async def fill(
    user_id: int,
    *,
    preview_id: str,
    idempotency_key: str,
    acknowledge_risk: bool,
    read_risk: ReadRisk,
) -> dict:
    """Fill a preview. The same key always returns the same fill."""
    key = f"app:{idempotency_key}"

    def _already() -> Optional[dict]:
        with get_session() as session:
            return _replayed(session, user_id, key, preview_id)

    done = await run_in_db(_already)
    if done:
        return done
    row = await run_in_db(_read_preview, user_id, preview_id)

    now = datetime.utcnow()
    if now - row.created_at > PREVIEW_MAX_AGE:
        raise Refused("preview_expired")
    if now > row.expires_at:
        address = get_token_address(row.token, row.chain) or ""
        amount = {"cash": row.cash_usd} if row.side == "buy" else {"units": row.units}
        priced = await _price(user_id, row.chain, address, row.side, **amount)
        with localcontext() as ctx:
            ctx.prec = 60
            if abs(priced.fill_price / row.fill_price_usd - 1) > MAX_PRICE_MOVE:
                raise Refused("price_moved")
        for name, value in _priced_columns(priced).items():
            setattr(row, name, value)
    # Warnings can get worse between the preview and the tap.
    row.risk = await read_risk(row.chain, row.token)

    write = lambda: _write_fill(  # noqa: E731
        user_id,
        key=key,
        source="card" if row.event_root_id else "market",
        row=row,
        acknowledged=acknowledge_risk,
        account_id=row.account_id,
        preview_id=preview_id,
    )
    return await _write_once(write)


async def _write_once(write: Callable[[], dict]) -> dict:
    try:
        return await run_in_db(write)
    except IntegrityError:
        # The same request won on another replica. This time its fill is found.
        return await run_in_db(write)


# -- paper copies ----------------------------------------------------------------


def _check_copy_limit(session: Session, user_id: int, amount: Decimal, now: datetime) -> None:
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    spent = (
        session.query(func.coalesce(func.sum(SocialPaperFill.cash_usd), 0))
        .filter(
            # By person, so a reset doesn't start the day again.
            SocialPaperFill.user_id == user_id,
            SocialPaperFill.source == "copy",
            SocialPaperFill.side == "buy",
            SocialPaperFill.created_at >= today,
        )
        .scalar()
    )
    if d(spent) + amount > COPY_DAILY_USD:
        raise Refused("copy_daily_limit")


async def paper_copy(viewer_id: int, event_id: str, *, read_risk: ReadRisk) -> dict:
    """Copy one shared trade into the viewer's paper account, at a fixed small size.

    For a service that already knows the viewer asked for paper copies of this
    trader; it does not check that. Safe to call again: a viewer and an event
    give one fill. A refused copy leaves nothing behind, so it may be retried.

    It takes ids and no session, because pricing goes over the network and a
    session must not stay open across that.

    Returns ``{"status": "filled", "fill": …}`` or
    ``{"status": "skipped", "reasonCode": …, "reason": …}``.
    """
    try:
        return {"status": "filled", "fill": await _copy(viewer_id, event_id, read_risk)}
    except Refused as exc:
        return {"status": "skipped", "reasonCode": exc.code, "reason": REASONS[exc.code]}


async def _copy(viewer_id: int, event_id: str, read_risk: ReadRisk) -> dict:
    key = f"copy:{event_id}"

    def _start() -> tuple[Optional[dict], Optional[str]]:
        with get_session() as session:
            done = _replayed(session, viewer_id, key, None)
            if done:
                return done, None
            found = find_visible_root(session, viewer_id, event_id)
            if found is None:
                raise Refused("event_gone")
            event: SocialTradeEvent = found[0]
            if event.event_type not in TRADE_TYPES:
                raise Refused("not_a_trade")
            if event.actor_user_id == viewer_id:
                raise Refused("own_trade")
            if datetime.utcnow() - event.occurred_at > STALE_AFTER:
                raise Refused("stale")
            return None, "sell" if event.side == "sell" else "buy"

    done, side = await run_in_db(_start)
    if done:
        return done
    plan = await run_in_db(_plan, viewer_id, event_id, None, None, side)
    risk = await read_risk(plan.chain, plan.token)
    if side == "buy":
        # Nobody is there to accept the warnings.
        if risk.get("status") == "high":
            raise Refused("high_risk")
        priced = await _price(viewer_id, plan.chain, plan.address, "buy", cash=COPY_TRADE_USD)
    else:
        if plan.held_units <= 0:
            raise Refused("not_enough_held")
        market = await paper_market.fetch_price(plan.chain, plan.address)
        with localcontext() as ctx:
            ctx.prec = 60
            units = quantize(COPY_TRADE_USD / market.price, paper_market.UNIT_PLACES)
            # The same small size as a buy, or everything if only dust would be left.
            if (plan.held_units - units) * market.price < MIN_TRADE_USD:
                units = plan.held_units
        priced = await _price(
            viewer_id, plan.chain, plan.address, "sell", units=units, market=market
        )
    row = SocialPaperPreview(
        event_root_id=plan.event_root_id,
        side=side,
        chain=plan.chain,
        token=plan.token,
        token_key=plan.key,
        risk=risk,
        **_priced_columns(priced),
    )
    return await _write_once(
        lambda: _write_fill(viewer_id, key=key, source="copy", row=row, acknowledged=False)
    )


# -- reading and resetting -------------------------------------------------------


async def _mark(chain: str, token: str, key: str) -> Optional[dict]:
    """A recent price for valuing a holding, or None. Fills never use this."""
    cache_key = f"social:paper:mark:{key}"
    cached = await redis_cache.get(cache_key)
    if isinstance(cached, dict):
        return cached
    try:
        market = await paper_market.fetch_price(chain, get_token_address(token, chain) or "")
    except Refused:
        return None
    mark = {"usd": num(market.price), "source": market.source, "at": iso(market.at)}
    await redis_cache.set(cache_key, mark, ttl_seconds=MARK_CACHE_SECONDS)
    return mark


async def account_state(user_id: int) -> dict:
    """Cash, holdings and results. Holdings without a price are counted, not guessed."""

    def _read():
        with get_session() as session:
            account = _open_account(session, user_id)
            if account is None:
                return None, []
            rows = (
                session.query(SocialPaperPosition)
                .filter_by(account_id=account.id)
                .order_by(SocialPaperPosition.cost_usd.desc(), SocialPaperPosition.id)
                .all()
            )
            session.expunge_all()
            return account, rows

    account, rows = await run_in_db(_read)
    marks = await asyncio.gather(*(_mark(row.chain, row.token, row.token_key) for row in rows))

    cash = account.cash_usd if account else STARTING_USD
    realized = account.realized_pnl_usd if account else Decimal(0)
    held_value, unrealized, unpriced, positions = Decimal(0), Decimal(0), 0, []
    for row, mark in zip(rows, marks, strict=True):
        value = gain = None
        with localcontext() as ctx:
            ctx.prec = 60
            average = quantize(row.cost_usd / row.units, paper_market.PRICE_PLACES)
            if mark:
                value = q_usd(row.units * d(mark["usd"]))
                gain = value - row.cost_usd
        if mark:
            held_value += value
            unrealized += gain
        else:
            unpriced += 1
        positions.append(
            {
                "mode": MODE,
                "market": {"chain": row.chain, "token": row.token},
                "units": num(row.units),
                "averageCostUsd": num(average),
                "costUsd": num(row.cost_usd),
                "price": mark,
                "valueUsd": num(value),
                "unrealizedPnlUsd": num(gain),
            }
        )
    return {
        "mode": MODE,
        "account": _account_header(account),
        "cashUsd": num(cash),
        # These three leave out positions that have no current price.
        "positionsValueUsd": num(held_value),
        "equityUsd": num(cash + held_value),
        "unrealizedPnlUsd": num(unrealized),
        "realizedPnlUsd": num(realized),
        "unpricedPositions": unpriced,
        "positions": positions,
    }


def list_fills(user_id: int, before: Optional[int], limit: int) -> dict:
    """Newest first, across every account number."""
    with get_session() as session:
        query = (
            session.query(SocialPaperFill, SocialPaperAccount.number)
            .join(SocialPaperAccount, SocialPaperAccount.id == SocialPaperFill.account_id)
            .filter(SocialPaperFill.user_id == user_id)
        )
        if before is not None:
            query = query.filter(SocialPaperFill.id < before)
        rows = query.order_by(SocialPaperFill.id.desc()).limit(limit + 1).all()
        more, rows = len(rows) > limit, rows[:limit]
        return {
            "mode": MODE,
            "items": [_fill_payload(row, number) for row, number in rows],
            "nextCursor": str(rows[-1][0].id) if more else None,
        }


def reset(user_id: int, account_number: int) -> dict:
    """Close account ``account_number`` and open the next one.

    Naming the account makes a second tap harmless: it is closed already.
    """
    with get_session() as session:
        account = _ensure_account(session, user_id, lock=True)
        was_open = account.number == account_number
        if was_open:
            account.closed_at = datetime.utcnow()
            session.flush()
            account = _ensure_account(session, user_id, lock=True)
        return {
            "mode": MODE,
            "reset": was_open,
            "account": _account_header(account),
            "cashUsd": num(account.cash_usd),
        }
