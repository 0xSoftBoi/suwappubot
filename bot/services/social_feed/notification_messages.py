"""What a social alert says outside the app, and where it opens.

Built from the same allow-listed card the feed serves. A message never holds an
amount to trade, a route or a button that buys: it opens the exact card, and any
trade starts there from a fresh quote.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from typing import Any, Optional

from telegram import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo

from bot.config.settings import settings
from bot.services.social_feed.notifications import chain_label, token_label, why_text

VERBS = {"buy": "bought", "sell": "sold", "swap": "swapped into"}

# Telegram turns "name.com", "@name" and "/word" into links by itself, also in
# names and token symbols. A word joiner after the mark prevents that.
_LINKABLE = re.compile(r"([.@/#$:])")


@dataclass(frozen=True)
class AlertMessage:
    title: str
    body: str
    link: str
    telegram_html: str
    keyboard: InlineKeyboardMarkup
    data: dict[str, Any]


def card_link(event_id: Optional[str]) -> str:
    base = settings.terminal_url.rstrip("/")
    return f"{base}/?social={event_id}" if event_id else base


def _safe(text: str) -> str:
    return html.escape(_LINKABLE.sub("\\1\u2060", text))


def open_button(link: str) -> InlineKeyboardButton:
    # As a Mini App the terminal signs the person in, which a card needs. Telegram
    # accepts only https there, so local setups get a plain link.
    if link.startswith("https://"):
        return InlineKeyboardButton("Open", web_app=WebAppInfo(url=link))
    return InlineKeyboardButton("Open", url=link)


def _keyboard(notification_id: str, link: str, mute: Optional[str]) -> InlineKeyboardMarkup:
    controls = [InlineKeyboardButton("Turn off alerts", callback_data=f"sn:off:{notification_id}")]
    if mute:
        controls.insert(0, InlineKeyboardButton(mute, callback_data=f"sn:mute:{notification_id}"))
    return InlineKeyboardMarkup([[open_button(link)], controls])


def card_message(notification_id: str, reason: str, card: dict) -> AlertMessage:
    size = None
    if card["momentum"]:
        market = card["momentum"]
        who, verb = f"{market['traderCount']} traders", "bought"
        when = " in the last hour"
        mute = "Mute token"
    else:
        market = card["trade"]
        who = card["actor"]["name"] if card["actor"] else "A trader"
        verb, when = VERBS.get(market["side"], "traded"), ""
        if market["amountUsd"] is not None:
            size = f"${market['amountUsd']:,.2f}"
        mute = "Mute trader"
    token, chain = token_label(market["token"]), chain_label(market["chain"])
    why = why_text(reason, card)
    link = card_link(card["id"])

    lines = [f"<b>{_safe(who)}</b> {verb} <b>{_safe(token)}</b> on {_safe(chain)}{when}"]
    if size:
        lines.append(f"Size: {size}")
    lines.append(f"<i>{_safe(why)}</i>")
    return AlertMessage(
        title=f"{who} {verb} {token}",
        body=" · ".join(part for part in (chain, size, why) if part),
        link=link,
        telegram_html="\n".join(lines),
        keyboard=_keyboard(notification_id, link, mute),
        data={
            "type": "social_trade",
            "eventId": card["id"],
            "notificationId": notification_id,
            "url": link,
        },
    )


def digest_message(notification_id: str, count: int) -> AlertMessage:
    """A summary names nobody, so nothing in it can go stale or be withdrawn."""
    title = f"{count} more {'alert' if count == 1 else 'alerts'} from people and tokens you follow"
    body = "You reached your hourly alert limit. The rest are in your inbox."
    link = card_link(None)
    return AlertMessage(
        title=title,
        body=body,
        link=link,
        telegram_html=f"<b>{title}</b>\n{body}",
        keyboard=_keyboard(notification_id, link, None),
        data={"type": "social_digest", "notificationId": notification_id, "url": link},
    )
