"""Price alerts service."""

import asyncio
import logging
from typing import List, Optional
from datetime import datetime, timezone

from bot.models.advanced import AdvancedPriceAlert as PriceAlert, AlertType
from bot.services.price_service import price_service
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)


class AlertService:
    """Service for managing price alerts."""

    def __init__(self):
        self._running = False
        self._task = None
        self._check_interval = 60  # Check every 60 seconds

    # === Alert Management ===

    def create_alert(
        self,
        user_id: int,
        token_symbol: str,
        alert_type: str,
        target_price: float = None,
        percent_threshold: float = None,
        chain: str = "ethereum",
    ) -> PriceAlert:
        """Create a new price alert."""
        with get_session() as session:
            alert = PriceAlert(
                user_id=user_id,
                token_symbol=token_symbol.upper(),
                chain=chain,
                alert_type=alert_type,
                target_price=target_price,
                percent_threshold=percent_threshold,
            )

            # base_price for percent-change alerts is set by the first
            # check_alerts pass, within a minute of creation.

            session.add(alert)
            session.flush()
            alert_id = alert.id

        with get_session() as session:
            return session.query(PriceAlert).filter(PriceAlert.id == alert_id).first()

    def get_user_alerts(self, user_id: int, active_only: bool = True) -> List[PriceAlert]:
        """Get all alerts for a user."""
        with get_session() as session:
            query = session.query(PriceAlert).filter(PriceAlert.user_id == user_id)
            if active_only:
                query = query.filter(PriceAlert.is_active == True)  # noqa: E712
            return query.order_by(PriceAlert.created_at.desc()).all()

    def delete_alert(self, alert_id: int, user_id: int) -> bool:
        """Delete an alert."""
        with get_session() as session:
            alert = (
                session.query(PriceAlert)
                .filter(
                    PriceAlert.id == alert_id,
                    PriceAlert.user_id == user_id,
                )
                .first()
            )

            if alert:
                session.delete(alert)
                return True
            return False

    def toggle_alert(self, alert_id: int, user_id: int) -> Optional[bool]:
        """Toggle alert active status. Returns new status."""
        with get_session() as session:
            alert = (
                session.query(PriceAlert)
                .filter(
                    PriceAlert.id == alert_id,
                    PriceAlert.user_id == user_id,
                )
                .first()
            )

            if alert:
                alert.is_active = not alert.is_active
                return alert.is_active
            return None

    # === Alert Checking ===

    async def check_alerts(self) -> List[dict]:
        """Check all active alerts and return triggered ones.

        Refactored: DB reads/writes run in thread pool, async price fetch
        happens outside the DB session to avoid blocking the event loop.
        """

        # Phase 1: Read active alerts from DB (non-blocking)
        def _fetch_active():
            with get_session() as session:
                alerts = (
                    session.query(PriceAlert)
                    .filter(
                        PriceAlert.is_active == True,  # noqa: E712
                        PriceAlert.is_triggered == False,  # noqa: E712
                    )
                    .all()
                )
                return [
                    {
                        "id": a.id,
                        "user_id": a.user_id,
                        "token_symbol": a.token_symbol,
                        "chain": a.chain,
                        "alert_type": a.alert_type,
                        "target_price": a.target_price,
                        "base_price": a.base_price,
                        "percent_threshold": a.percent_threshold,
                        "notify_once": a.notify_once,
                    }
                    for a in alerts
                ]

        alert_data = await run_in_db(_fetch_active)
        if not alert_data:
            return []

        # Phase 2: Fetch prices (async, non-blocking)
        tokens = list(set(a["token_symbol"] for a in alert_data))
        try:
            prices = await asyncio.wait_for(price_service.get_prices(tokens), timeout=10)
        except asyncio.TimeoutError:
            logger.warning("Alert price fetch timed out; skipping this cycle")
            return []

        # Phase 3: Evaluate triggers
        triggered_updates = []  # (alert_id, triggered_price, deactivate)
        triggered_results = []
        base_prices = {}  # percent-change alerts seen for the first time

        for ad in alert_data:
            current_price = prices.get(ad["token_symbol"])
            if current_price is None:
                continue

            should_trigger = False
            if ad["alert_type"] == AlertType.PRICE_ABOVE.value:
                should_trigger = current_price >= ad["target_price"]
            elif ad["alert_type"] == AlertType.PRICE_BELOW.value:
                should_trigger = current_price <= ad["target_price"]
            elif ad["alert_type"] == AlertType.PERCENT_CHANGE.value:
                bp = ad["base_price"]
                threshold = ad["percent_threshold"] or 0
                if not bp:
                    if current_price > 0:
                        base_prices[ad["id"]] = current_price
                elif bp > 0 and threshold > 0:
                    change_pct = ((current_price - bp) / bp) * 100
                    should_trigger = abs(change_pct) >= threshold

            if should_trigger and current_price > 0:
                triggered_updates.append((ad["id"], current_price, ad["notify_once"]))
                triggered_results.append(
                    {
                        "alert_id": ad["id"],
                        "user_id": ad["user_id"],
                        "token": ad["token_symbol"],
                        "chain": ad["chain"],
                        "alert_type": ad["alert_type"],
                        "target_price": ad["target_price"],
                        "current_price": current_price,
                        "percent_threshold": ad["percent_threshold"],
                    }
                )

        if base_prices:

            def _set_base_prices():
                with get_session() as session:
                    for aid, price in base_prices.items():
                        session.query(PriceAlert).filter(
                            PriceAlert.id == aid,
                            PriceAlert.base_price.is_(None),
                        ).update({PriceAlert.base_price: price}, synchronize_session=False)

            await run_in_db(_set_base_prices)

        # Phase 4: Write trigger updates to DB (non-blocking). Each alert is
        # claimed with a conditional UPDATE and only claimed ones are returned:
        # during a deploy the old and new worker overlap, and both would
        # otherwise see the same untriggered row and message the user twice.
        if triggered_updates:

            def _claim_triggered():
                claimed = set()
                with get_session() as session:
                    for aid, tprice, notify_once in triggered_updates:
                        values = {
                            PriceAlert.is_triggered: True,
                            PriceAlert.triggered_at: datetime.now(timezone.utc),
                            PriceAlert.triggered_price: tprice,
                        }
                        if notify_once:
                            values[PriceAlert.is_active] = False
                        updated = (
                            session.query(PriceAlert)
                            .filter(
                                PriceAlert.id == aid,
                                PriceAlert.is_active == True,  # noqa: E712
                                PriceAlert.is_triggered == False,  # noqa: E712
                            )
                            .update(values, synchronize_session=False)
                        )
                        if updated:
                            claimed.add(aid)
                return claimed

            claimed = await run_in_db(_claim_triggered)
            triggered_results = [r for r in triggered_results if r["alert_id"] in claimed]

        return triggered_results

    # === Background Task ===

    async def start(self, bot=None):
        """Start the alert checking background task."""
        if self._running:
            return

        self._running = True
        self._bot = bot
        self._task = asyncio.create_task(self._alert_loop())
        logger.info("Price alert service started")

    async def stop(self):
        """Stop the alert checking task."""
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                logger.debug("Price alert service task cancelled during stop()")
        logger.info("Price alert service stopped")

    async def _alert_loop(self):
        """Main alert checking loop."""
        while self._running:
            try:
                triggered = await self.check_alerts()

                # Send notifications
                for alert in triggered:
                    try:
                        await self._send_notification(alert)
                    except Exception as e:
                        logger.error(f"Alert notification loop item failed: {e}")
                        continue

            except Exception as e:
                logger.error(f"Alert check error: {e}")

            await asyncio.sleep(self._check_interval)

    async def _send_notification(self, alert: dict):
        """Send alert notification to user via Telegram and, if linked, WhatsApp."""
        if not self._bot:
            return

        try:
            if alert["alert_type"] == AlertType.PRICE_ABOVE.value:
                text = (
                    f"🔔 *Price Alert Triggered!*\n\n"
                    f"📈 {alert['token']} is above ${alert['target_price']:.4f}\n"
                    f"Current: ${alert['current_price']:.4f}"
                )
                direction = "above"
            elif alert["alert_type"] == AlertType.PRICE_BELOW.value:
                text = (
                    f"🔔 *Price Alert Triggered!*\n\n"
                    f"📉 {alert['token']} is below ${alert['target_price']:.4f}\n"
                    f"Current: ${alert['current_price']:.4f}"
                )
                direction = "below"
            else:
                text = (
                    f"🔔 *Price Alert Triggered!*\n\n"
                    f"📊 {alert['token']} moved {alert['percent_threshold']:.1f}%\n"
                    f"Current: ${alert['current_price']:.4f}"
                )
                direction = "changed"

            # Get user's telegram_id and whatsapp_id
            from bot.models.user import User

            with get_session() as session:
                user = session.query(User).filter(User.id == alert["user_id"]).first()
                if user:
                    telegram_id = user.telegram_id
                    whatsapp_id = user.whatsapp_id

            if telegram_id:
                from telegram import InlineKeyboardButton, InlineKeyboardMarkup

                from bot.utils.deep_links import build_alert_deep_link

                deep_link = build_alert_deep_link(alert)
                reply_markup = InlineKeyboardMarkup(
                    [[InlineKeyboardButton("💱 Review & Sign", url=deep_link)]]
                )

                await self._bot.send_message(
                    chat_id=telegram_id,
                    text=text,
                    parse_mode="Markdown",
                    reply_markup=reply_markup,
                )

            # Mirror to WhatsApp if the user has a linked number and WA is configured
            if whatsapp_id:
                try:
                    from bot.services.whatsapp_service import whatsapp_service
                    from bot.services.whatsapp_templates import template_service

                    if whatsapp_service.is_configured():
                        await template_service.send_price_alert(
                            to=whatsapp_id,
                            token=alert["token"],
                            price=f"{alert['current_price']:.4f}",
                            direction=direction,
                        )
                except Exception as wa_exc:
                    logger.warning(
                        f"WhatsApp alert delivery failed for user {alert['user_id']}: {wa_exc}"
                    )
        except Exception as e:
            logger.error(f"Failed to send alert notification: {e}")


# Global instance
alert_service = AlertService()
