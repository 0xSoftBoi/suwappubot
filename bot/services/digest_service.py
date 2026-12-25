"""Weekly portfolio digest background service.

Checks every hour whether any opted-in user is due a digest (7 days since
last_digest_at, or never received one), builds a short summary from the
existing portfolio/balance service, and sends it via Telegram.
"""

import asyncio
import logging
from datetime import datetime, timezone, timedelta

from telegram.error import BadRequest, Forbidden, TimedOut

from database.db import get_session
from bot.models.user import User

logger = logging.getLogger(__name__)

CHECK_INTERVAL_SECONDS = 3600  # check every hour
DIGEST_INTERVAL_DAYS = 7
# Longest-overdue first, this many per hourly pass. After a period with no bot
# everyone who opted in is due at once; this spreads the catch-up (and the
# balance lookups each digest makes) over several passes.
MAX_DIGESTS_PER_PASS = 25


class DigestDataUnavailable(Exception):
    """A balance or price could not be read, so the total would be wrong."""


def is_digest_due(last_digest_at, now=None) -> bool:
    """A digest is due if never sent, or sent more than DIGEST_INTERVAL_DAYS ago.

    Naive datetimes are treated as UTC (SQLite stores them naive).
    """
    if last_digest_at is None:
        return True
    if now is None:
        now = datetime.now(timezone.utc)
    if last_digest_at.tzinfo is None:
        last_digest_at = last_digest_at.replace(tzinfo=timezone.utc)
    return last_digest_at < now - timedelta(days=DIGEST_INTERVAL_DAYS)


class DigestService:
    """Background task that sends weekly portfolio digests."""

    def __init__(self):
        self._running = False
        self._task = None
        self._bot = None
        # Users whose last lookup failed: they go to the back of the queue, so
        # one unreadable wallet cannot hold a slot in every pass.
        self._lookup_failed: set[int] = set()

    async def start(self, bot=None) -> None:
        """Start the digest service."""
        if self._running:
            logger.warning("Digest service already running")
            return
        self._bot = bot
        self._running = True
        self._task = asyncio.create_task(self._loop())
        logger.info("Digest service started")

    async def stop(self) -> None:
        """Stop the digest service."""
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        logger.info("Digest service stopped")

    async def _loop(self) -> None:
        """Main loop: sleep 1 h, then check all opted-in users."""
        await asyncio.sleep(60)  # small initial delay

        while self._running:
            try:
                await self._send_due_digests()
            except Exception as exc:
                logger.error(f"Digest loop error: {exc}", exc_info=True)

            await asyncio.sleep(CHECK_INTERVAL_SECONDS)

    async def _send_due_digests(self) -> None:
        """Find users whose digest is due and send it."""
        if self._bot is None:
            return

        now = datetime.now(timezone.utc)
        cutoff = now - timedelta(days=DIGEST_INTERVAL_DAYS)  # noqa: F841

        with get_session() as session:
            # Include users with either Telegram or WhatsApp so WA-only users get digests
            users = (
                session.query(User)
                .filter(
                    User.weekly_digest == True,  # noqa: E712
                )
                .filter((User.telegram_id.isnot(None)) | (User.whatsapp_id.isnot(None)))
                .all()
            )
            due_users = [u for u in users if is_digest_due(u.last_digest_at, now)]
            due_users.sort(
                key=lambda u: (
                    u.id in self._lookup_failed,
                    u.last_digest_at is not None,
                    u.last_digest_at or 0,
                )
            )
            due_users = due_users[:MAX_DIGESTS_PER_PASS]
            # Detach so we can use IDs after session closes
            due_info = [
                (
                    u.id,
                    u.telegram_id,
                    u.whatsapp_id,
                    [(w.id, w.address, w.chain_type, w.name) for w in u.wallets],
                    u.last_digest_at,
                )
                for u in due_users
            ]

        for user_id, telegram_id, whatsapp_id, wallet_infos, last_digest_at in due_info:
            try:
                await self._send_digest(
                    user_id, telegram_id, whatsapp_id, wallet_infos, last_digest_at
                )
                self._lookup_failed.discard(user_id)
            except DigestDataUnavailable as exc:
                self._lookup_failed.add(user_id)
                logger.warning(f"Digest for user {user_id} held until the next pass: {exc}")
            except Exception as exc:
                logger.warning(f"Failed to send digest to user {user_id}: {exc}")

    @staticmethod
    def _swap_stamp(user_id: int, expected, new) -> bool:
        """Move last_digest_at from expected to new. False if it had changed.

        Sending waits for this: old and new workers overlap during a deploy, and
        only the one whose update lands may send. It also skips a user who turned
        digests off since the pass began.
        """
        matches = (
            User.last_digest_at.is_(None) if expected is None else User.last_digest_at == expected
        )
        with get_session() as session:
            return bool(
                session.query(User)
                .filter(User.id == user_id, User.weekly_digest == True, matches)  # noqa: E712
                .update({User.last_digest_at: new}, synchronize_session=False)
            )

    async def _send_digest(
        self,
        user_id: int,
        telegram_id: int,
        whatsapp_id: str,
        wallet_infos: list,
        last_digest_at,
    ) -> None:
        """Build and send the digest message for one user via Telegram and/or WhatsApp.

        Raises DigestDataUnavailable, with nothing sent or stamped, when a
        balance or price could not be read: the total would be wrong.
        """
        from bot.services.wallet import WalletService
        from bot.services.price_service import TOKEN_TO_COINGECKO, PriceService
        from bot.utils.formatters import format_usd

        wallet_service = WalletService()
        price_service = PriceService()

        all_balances: dict = {}
        for _wid, address, chain_type, _name in wallet_infos:
            try:
                balances = await wallet_service.get_complete_balances(address, chain_type)
            except Exception as exc:
                raise DigestDataUnavailable(f"balance lookup failed: {exc}") from exc
            for chain, tokens in balances.items():
                if chain not in all_balances:
                    all_balances[chain] = {}
                for token, amount in tokens.items():
                    all_balances[chain][token] = all_balances[chain].get(token, 0) + amount

        all_tokens = {t for tokens in all_balances.values() for t in tokens}
        try:
            prices = await price_service.get_prices(list(all_tokens)) if all_tokens else {}
        except Exception as exc:
            raise DigestDataUnavailable(f"price lookup failed: {exc}") from exc
        # get_prices answers None both for a failed lookup and for a token it has
        # no price source for. Only the first can succeed later.
        unpriced = sorted(t for t in all_tokens if not prices.get(t.upper()))
        failed = [t for t in unpriced if t.upper() in TOKEN_TO_COINGECKO]
        if failed:
            raise DigestDataUnavailable(f"price lookup failed for {', '.join(failed)}")

        total_usd = 0.0
        top_token = None
        top_value = 0.0
        chain_count = 0

        for chain, tokens in all_balances.items():
            has_value = False
            for token, amount in tokens.items():
                price = prices.get(token.upper(), 0) or 0
                usd = amount * price
                total_usd += usd
                if usd > 0.01:
                    has_value = True
                if usd > top_value:
                    top_value = usd
                    top_token = token
            if has_value:
                chain_count += 1

        chain_count = max(chain_count, len(wallet_infos) > 0 and 1 or 0)

        top_str = f" Top holding: {top_token}." if top_token else ""
        unpriced_str = f"Not counted (no price): {', '.join(unpriced)}.\n\n" if unpriced else ""
        text = (
            f"📊 *Your weekly Suwappu summary*\n\n"
            f"Portfolio value: *{format_usd(total_usd)}* across {chain_count} chain(s).{top_str}\n\n"
            f"{unpriced_str}"
            f"_Use /p for a full breakdown or /digest to turn off these summaries._"
        )

        claimed_at = datetime.now(timezone.utc).replace(tzinfo=None)
        if not self._swap_stamp(user_id, last_digest_at, claimed_at):
            return

        # Telegram delivery (guarded: some WhatsApp-only users have no telegram_id)
        if telegram_id and self._bot:
            try:
                await self._bot.send_message(
                    chat_id=telegram_id,
                    text=text,
                    parse_mode="Markdown",
                )
            except (Forbidden, BadRequest) as exc:
                # Blocked the bot or the chat is gone: a retry cannot succeed, so
                # keep the stamp. Otherwise this user is rebuilt every hour and
                # takes a slot from someone reachable.
                logger.info(f"Digest undeliverable on Telegram for user {user_id}: {exc}")
            except TimedOut:
                # Telegram may have delivered it. Missing one weekly digest is
                # better than repeating it every hour.
                logger.info(f"Digest delivery unconfirmed for user {user_id} (timed out)")
            except Exception:
                self._swap_stamp(user_id, claimed_at, last_digest_at)
                raise

        # WhatsApp delivery via pre-approved template (works outside 24h window)
        if whatsapp_id:
            try:
                from bot.services.whatsapp_service import whatsapp_service
                from bot.services.whatsapp_templates import template_service

                if whatsapp_service.is_configured():
                    # Compute a simple 24h change percentage for the template.
                    # We use 0% as a safe default when historical data isn't available.
                    change_pct = "0.00"
                    await template_service.send_daily_portfolio(
                        to=whatsapp_id,
                        total_value=f"{total_usd:.2f}",
                        change_pct=change_pct,
                    )
            except Exception as wa_exc:
                logger.warning(f"WhatsApp digest delivery failed for user {user_id}: {wa_exc}")

        logger.info(f"Sent weekly digest to user {user_id} (tg={telegram_id}, wa={whatsapp_id})")


digest_service = DigestService()
