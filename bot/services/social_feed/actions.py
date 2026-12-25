"""Whether a card can be acted on, and why not when it cannot.

This decides what a card offers. It is not a safety check: the quote and the
review screen enforce their own limits again on every trade.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from bot.config.chains import get_chain_by_name
from bot.config.tokens import get_token_address
from bot.models.social_feed import SocialTradeEvent

STALE_AFTER = timedelta(hours=24)

REASONS = {
    "stale": "This trade is more than a day old",
    "unsupported_chain": "Suwappu can't trade on this chain yet",
    "unlisted_token": "This token isn't on Suwappu's list",
}


def card_action(event: SocialTradeEvent, now: datetime) -> dict:
    code = None
    if now - event.occurred_at > STALE_AFTER:
        code = "stale"
    elif get_chain_by_name(event.chain or "") is None:
        code = "unsupported_chain"
    elif not get_token_address(event.token or "", event.chain or ""):
        code = "unlisted_token"
    return {
        "eligible": code is None,
        "reasonCode": code,
        "reason": REASONS.get(code) if code else None,
        # Which market to open. Never a route, an amount or calldata from the
        # original trade: the viewer always gets a fresh quote of their own.
        "market": {"chain": event.chain, "token": event.token} if code is None else None,
    }


def risk_reference(event: SocialTradeEvent) -> dict:
    return {"status": "unchecked", "href": f"/webapp/social/events/{event.root_id}/risk"}
