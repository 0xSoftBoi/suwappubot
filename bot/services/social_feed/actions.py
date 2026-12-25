"""Whether a card or token can be acted on, and why not when it cannot.

Cards, paper previews, paper fills and paper copies all ask ``market_action``,
so they cannot disagree. For live trades this only decides what a card offers.
It is not a safety check: the quote and the review screen enforce their own
limits again on every trade.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from bot.config.chains import get_chain_by_name
from bot.config.settings import settings
from bot.config.tokens import TOKENS, get_token_address
from bot.models.social_feed import SocialTradeEvent
from bot.services.market_data import GECKO_NETWORK
from bot.services.social_feed.switch import read_switch

STALE_AFTER = timedelta(hours=24)

# Every reason a social action can be refused, in the words the person sees.
REASONS = {
    "paused": "Trading from the feed is paused right now",
    "stale": "This trade is more than a day old",
    "unsupported_chain": "Suwappu can't trade on this chain yet",
    "unlisted_token": "This token isn't on Suwappu's list",
    "high_risk": "Token checks found serious warnings",
    # Paper trading only.
    "paper_off": "Paper trading isn't available yet",
    "no_paper_market": "Paper trading isn't available on this chain yet",
    "cash_token": "Paper dollars already stand in for dollar tokens",
    "event_gone": "This trade is no longer shared",
    "price_unavailable": "There is no current price for this token",
    "liquidity_unknown": "There is no liquidity information for this token",
    "low_liquidity": "This token has too little liquidity to trade",
    "price_unreliable": "Price sources disagree on this token right now",
    "high_impact": "This amount would move the price too much. Try a smaller one",
    "costs_exceed_amount": "Costs would use up the whole amount",
    "amount_too_small": "Paper trades start at $1",
    "not_enough_cash": "You don't have enough paper dollars for this",
    "not_enough_held": "You don't hold enough of this token to sell that much",
    "too_many_positions": "You've reached the limit for open paper positions",
    "preview_not_found": "This preview doesn't exist. Get a new one",
    "preview_expired": "This preview is too old. Get a new one",
    "preview_used": "This preview was already filled. Get a new one",
    "price_moved": "The price moved since your preview. Get a new one",
    "risk_not_acknowledged": "Confirm that you've seen the warnings on this token first",
    "account_reset": "Your paper account was reset. Get a new preview",
    "idempotency_key_reused": "This request id was already used for another trade",
    "not_a_trade": "This card doesn't show one trader's trade",
    "own_trade": "This is your own trade",
    "copy_daily_limit": "Paper copies have reached today's limit",
}

_DOLLAR_TOKENS = frozenset(
    symbol.upper() for symbol, token in TOKENS.items() if token.is_stablecoin
)


def registry_symbol(chain: str, token: str) -> str:
    """The listed symbol when ``token`` is a listed address, else ``token``."""
    if len(token) <= 20:
        return token
    for symbol, config in TOKENS.items():
        if config.addresses.get(chain.lower(), "").lower() == token.lower():
            # A few mixed-case symbols can't be looked up again, so keep the address.
            return symbol if get_token_address(symbol, chain) else token
    return token


def actions_paused(session: Session) -> bool:
    """Whether an operator has paused acting on cards.

    The one hook for the operator switch. Cards, previews, fills, copies and
    intents all call it, each time, inside the session that does the work. Pausing
    only the publishing of new trades leaves the cards already shown usable.
    """
    return read_switch(session).mode != "on"


def _refused(code: str) -> dict:
    return {
        "eligible": False,
        "reasonCode": code,
        "reason": REASONS[code],
        "requiresAcknowledgement": False,
    }


def _blocked_by(
    chain: str, token: str, now: datetime, occurred_at: Optional[datetime], paused: bool
) -> Optional[str]:
    if paused:
        return "paused"
    if occurred_at is not None and now - occurred_at > STALE_AFTER:
        return "stale"
    if get_chain_by_name(chain) is None:
        return "unsupported_chain"
    if not get_token_address(token, chain):
        return "unlisted_token"
    return None


def market_action(
    chain: Optional[str],
    token: Optional[str],
    now: datetime,
    *,
    occurred_at: Optional[datetime] = None,
    paused: bool = False,
    risk_status: Optional[str] = None,
) -> dict:
    chain, token = chain or "", token or ""
    code = _blocked_by(chain, token, now, occurred_at, paused)

    paper_code = code
    if not settings.SOCIAL_PAPER_TRADING_ENABLED:
        paper_code = "paper_off"
    elif code is None and chain.lower() not in GECKO_NETWORK:
        paper_code = "no_paper_market"
    elif code is None and registry_symbol(chain, token).upper() in _DOLLAR_TOKENS:
        paper_code = "cash_token"

    action = {
        "eligible": code is None,
        "reasonCode": code,
        "reason": REASONS[code] if code else None,
        # Which market to open. Never a route, an amount or calldata from the
        # original trade: the viewer always gets a fresh quote of their own.
        "market": {"chain": chain, "token": token} if code is None else None,
        "paper": (
            _refused(paper_code)
            if paper_code
            else {
                "eligible": True,
                "reasonCode": None,
                "reason": None,
                "requiresAcknowledgement": False,
            }
        ),
    }
    return apply_risk(action, risk_status)


def apply_risk(action: dict, risk_status: Optional[str]) -> dict:
    """The same action once the token's warnings are known.

    Serious warnings switch off the live button on the card. Paper trading stays
    possible, but only after the person confirms they saw them.
    """
    if risk_status != "high":
        return action
    code = "high_risk"
    out = dict(action)
    if out["eligible"]:
        out |= {"eligible": False, "reasonCode": code, "reason": REASONS[code], "market": None}
    if out["paper"]["eligible"]:
        out["paper"] = {
            "eligible": True,
            "reasonCode": code,
            "reason": REASONS[code],
            "requiresAcknowledgement": True,
        }
    return out


def card_action(
    event: SocialTradeEvent,
    now: datetime,
    *,
    paused: bool = False,
    risk_status: Optional[str] = None,
) -> dict:
    return market_action(
        event.chain,
        event.token,
        now,
        occurred_at=event.occurred_at,
        paused=paused,
        risk_status=risk_status,
    )


def risk_reference(event: SocialTradeEvent) -> dict:
    return {"status": "unchecked", "href": f"/webapp/social/events/{event.root_id}/risk"}
