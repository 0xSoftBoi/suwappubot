"""Buttons under social-trade alerts: mute the trader or token, or stop alerts.

Both only reduce what a person receives, so neither asks for a confirmation.
Nothing here can trade.
"""

import logging

from telegram import InlineKeyboardMarkup, Update
from telegram.error import TelegramError
from telegram.ext import CallbackQueryHandler, ContextTypes

from bot.services.social_feed.notifications import telegram_action
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)


async def social_notification_action(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Handle ``sn:<mute|off>:<notification id>`` from the person it was sent to."""
    query = update.callback_query
    _prefix, action, notification_id = query.data.split(":")
    presser = update.effective_user.id

    def _apply():
        with get_session() as session:
            return telegram_action(session, presser, notification_id, action)

    try:
        said = await run_in_db(_apply)
    except Exception as exc:  # noqa: BLE001 - the person needs an answer either way
        logger.error("[social_notify] alert button failed: %s", type(exc).__name__)
        await query.answer("That didn't work. Please try again.", show_alert=True)
        return
    if said is None:
        await query.answer("This alert isn't yours, or it has expired.", show_alert=True)
        return
    await query.answer(said, show_alert=True)

    # Leave only the Open button, so the message shows that the choice was taken.
    markup = getattr(query.message, "reply_markup", None)
    if markup and len(markup.inline_keyboard) > 1:
        try:
            await query.edit_message_reply_markup(InlineKeyboardMarkup([markup.inline_keyboard[0]]))
        except TelegramError as exc:
            logger.debug("[social_notify] could not update buttons: %s", type(exc).__name__)


social_notification_action_handler = CallbackQueryHandler(
    social_notification_action, pattern=r"^sn:(mute|off):[0-9a-f-]{36}$"
)
