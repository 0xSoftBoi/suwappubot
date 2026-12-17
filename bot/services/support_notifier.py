"""Support-ticket fan-out service.

A single background loop that routes every newly-created support ticket to the
team, regardless of which surface filed it (Telegram bot, webapp/api-ts, and
later WhatsApp). Tickets are picked up by polling for ``notified_at IS NULL``,
so no surface needs to duplicate notification or Linear-sync logic.

For each fresh ticket it, best-effort:
  1. DMs every configured admin (``admin_telegram_ids``).
  2. Posts into the support group, if ``support_group_chat_id`` is set.
  3. Creates a Linear issue, if ``linear_api_key`` + ``linear_team_id`` are set,
     storing the issue id/url back on the ticket.
Then it stamps ``notified_at`` so the ticket is not processed again.

The same module exposes ``post_admin_update`` / ``add_linear_comment`` helpers
the bot reply/close handlers call so replies and resolutions are reflected in
Linear too.
"""

import asyncio
import json
import logging
from datetime import datetime, timedelta

import aiohttp

from bot.config.settings import settings
from bot.models.support import SupportTicket, TicketKind
from database.db import get_session

logger = logging.getLogger(__name__)

MAX_NOTIFY_ATTEMPTS = 8  # then stamp notified_at anyway so the queue always drains
NOTIFY_BACKOFF_BASE_SECONDS = 30
NOTIFY_BACKOFF_MAX_SECONDS = 3600
CHECK_INTERVAL_SECONDS = 15  # tickets should reach the team quickly
LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql"
HTTP_TIMEOUT = aiohttp.ClientTimeout(total=10)

_KIND_EMOJI = {
    TicketKind.SUPPORT: "🆘",
    TicketKind.BUG: "🐞",
    TicketKind.ENTERPRISE_LEAD: "💼",
    TicketKind.MOBILE_WAITLIST: "📱",
    TicketKind.NEWSLETTER: "📰",
}
_KIND_NOUN = {
    TicketKind.SUPPORT: "support ticket",
    TicketKind.BUG: "bug report",
    TicketKind.ENTERPRISE_LEAD: "enterprise lead",
    TicketKind.MOBILE_WAITLIST: "mobile waitlist signup",
    TicketKind.NEWSLETTER: "newsletter signup",
}


def _admin_ids() -> list[int]:
    raw = settings.admin_telegram_ids or ""
    return [int(x) for x in raw.split(",") if x.strip()]


def _emoji(kind: str) -> str:
    return _KIND_EMOJI.get(kind, "🎫")


def _noun(kind: str) -> str:
    return _KIND_NOUN.get(kind, "ticket")


# --------------------------------------------------------------------------- #
# Linear GraphQL (best-effort; all failures are swallowed + logged)
# --------------------------------------------------------------------------- #


async def _linear_request(query: str, variables: dict) -> dict | None:
    """Call the Linear GraphQL API. Returns the `data` dict, or None on failure."""
    if not settings.linear_api_key:
        return None
    headers = {
        "Authorization": settings.linear_api_key,
        "Content-Type": "application/json",
    }
    try:
        async with aiohttp.ClientSession(timeout=HTTP_TIMEOUT) as session:
            async with session.post(
                LINEAR_GRAPHQL_URL,
                json={"query": query, "variables": variables},
                headers=headers,
            ) as resp:
                body = await resp.json()
                if resp.status != 200 or body.get("errors"):
                    logger.warning("Linear API error (%s): %s", resp.status, body.get("errors"))
                    return None
                return body.get("data")
    except Exception as e:  # noqa: BLE001
        logger.warning("Linear request failed: %s", e)
        return None


async def _create_linear_issue(ticket_id: int, kind: str, message: str, handle: str) -> dict | None:
    """Create a Linear issue for a ticket. Returns {'id','identifier','url'} or None."""
    if not (settings.linear_api_key and settings.linear_team_id):
        return None
    title = f"[{kind}] #{ticket_id} from {handle}"
    description = f"**Suwappu {_noun(kind)} #{ticket_id}**\nFrom: {handle}\n\n{message}"
    query = """
    mutation CreateIssue($teamId: String!, $title: String!, $description: String!) {
      issueCreate(input: { teamId: $teamId, title: $title, description: $description }) {
        success
        issue { id identifier url }
      }
    }
    """
    data = await _linear_request(
        query,
        {"teamId": settings.linear_team_id, "title": title, "description": description},
    )
    if not data:
        return None
    issue = (data.get("issueCreate") or {}).get("issue")
    return issue or None


async def add_linear_comment(issue_id: str | None, body: str) -> None:
    """Append a comment to a Linear issue, best-effort. No-op if unconfigured."""
    if not issue_id or not settings.linear_api_key:
        return
    query = """
    mutation Comment($issueId: String!, $body: String!) {
      commentCreate(input: { issueId: $issueId, body: $body }) { success }
    }
    """
    await _linear_request(query, {"issueId": issue_id, "body": body})


# --------------------------------------------------------------------------- #
# Telegram fan-out helpers (usable from handlers too)
# --------------------------------------------------------------------------- #


async def post_admin_update(bot, text: str) -> int:
    """Send an operational update to the support group (if set) and all admins.

    Returns the number of targets that accepted the message (0 if none).
    """
    if bot is None:
        return 0
    delivered = 0
    targets: list = []
    if settings.support_group_chat_id:
        targets.append(settings.support_group_chat_id)
    targets.extend(_admin_ids())
    for chat_id in targets:
        try:
            await bot.send_message(chat_id=chat_id, text=text, parse_mode="Markdown")
            delivered += 1
            continue
        except Exception as e:  # noqa: BLE001 — one bad target must not block the rest
            logger.warning("Markdown send to %s failed (%s); retrying as plain text", chat_id, e)
        try:
            # User-supplied text can break Markdown entities; plain text always parses.
            await bot.send_message(chat_id=chat_id, text=text, parse_mode=None)
            delivered += 1
        except Exception as e:  # noqa: BLE001
            logger.error("Failed to post support update to %s: %s", chat_id, e)
    return delivered


class SupportNotifier:
    """Background task that fans out un-notified support tickets to the team."""

    def __init__(self):
        self._running = False
        self._task = None
        self._bot = None

    async def start(self, bot=None) -> None:
        if self._running:
            logger.warning("Support notifier already running")
            return
        self._bot = bot
        self._running = True
        self._task = asyncio.create_task(self._loop())
        logger.info("Support notifier started")

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        logger.info("Support notifier stopped")

    async def _loop(self) -> None:
        await asyncio.sleep(10)  # let the app finish booting
        while self._running:
            try:
                await self._process_pending()
                await self._remind_unanswered_leads()
            except Exception as e:  # noqa: BLE001
                logger.error("Support notifier loop error: %s", e, exc_info=True)
            await asyncio.sleep(CHECK_INTERVAL_SECONDS)

    @staticmethod
    def _in_backoff(ctx_json, now: datetime) -> bool:
        try:
            ctx = json.loads(ctx_json) if ctx_json else {}
        except ValueError:
            return False
        if not isinstance(ctx, dict):
            return False
        attempts = int(ctx.get("notify_attempts") or 0)
        last = ctx.get("notify_last_attempt")
        if not attempts or not last:
            return False
        try:
            last_dt = datetime.fromisoformat(last)
        except ValueError:
            return False
        delay = min(NOTIFY_BACKOFF_BASE_SECONDS * (2 ** (attempts - 1)), NOTIFY_BACKOFF_MAX_SECONDS)
        return now < last_dt + timedelta(seconds=delay)

    def _record_failed_attempt(self, ticket_id: int) -> None:
        """Count a failed delivery; after MAX_NOTIFY_ATTEMPTS stamp notified_at so it drains."""
        now = datetime.utcnow()
        with get_session() as session:
            t = (
                session.query(SupportTicket)
                .filter(SupportTicket.id == ticket_id)
                .with_for_update()
                .first()
            )
            if not t:
                return
            try:
                ctx = json.loads(t.context_json) if t.context_json else {}
            except ValueError:
                ctx = None
            if not isinstance(ctx, dict):
                # Foreign context shape: cannot track attempts safely; give up now
                # rather than retry forever.
                logger.error("Ticket #%s undeliverable and context_json unusable; stamping", t.id)
                t.notified_at = now
                session.commit()
                return
            attempts = int(ctx.get("notify_attempts") or 0) + 1
            ctx["notify_attempts"] = attempts
            ctx["notify_last_attempt"] = now.isoformat()
            t.context_json = json.dumps(ctx)
            if attempts >= MAX_NOTIFY_ATTEMPTS:
                logger.error(
                    "Ticket #%s (%s) undeliverable after %d attempts; stamping notified_at "
                    "so the queue drains. NO ADMIN WAS NOTIFIED.",
                    t.id,
                    t.kind,
                    attempts,
                )
                t.notified_at = now
            session.commit()

    async def _process_pending(self) -> None:
        # Snapshot pending tickets, then release the session before doing I/O.
        # Over-fetch, then drop rows still in backoff in Python (the attempt state
        # lives in context_json), so failing tickets cannot starve newer ones.
        now = datetime.utcnow()
        with get_session() as session:
            candidates = (
                session.query(SupportTicket)
                .filter(SupportTicket.notified_at.is_(None))
                .order_by(SupportTicket.created_at.asc(), SupportTicket.id.asc())
                .limit(200)
                .all()
            )
            pending = [t for t in candidates if not self._in_backoff(t.context_json, now)][:20]
            rows = [
                {
                    "id": t.id,
                    "kind": t.kind,
                    "message": t.message or "",
                    "username": t.username,
                    "telegram_id": t.telegram_id,
                    "source": t.source,
                }
                for t in pending
            ]

        for row in rows:
            await self._fan_out(row)

    async def _fan_out(self, row: dict) -> None:
        ticket_id = row["id"]
        kind = row["kind"]
        if row["username"]:
            handle = f"@{row['username']}"
        elif row["telegram_id"]:
            handle = f"id:{row['telegram_id']}"
        else:
            # Web-form leads have no Telegram identity; the body carries contact details.
            handle = "web form"
        message = row["message"]
        preview = message if len(message) <= 600 else message[:600] + "…"

        # The /treply path DMs the user via Telegram, so only offer it when we
        # actually have a Telegram id to reply to (web leads are followed up by
        # email/Telegram handle captured in the message body).
        if row["telegram_id"]:
            footer = f"Reply: `/treply {ticket_id} <message>`  •  Close: `/tclose {ticket_id}`"
        else:
            footer = f"Follow up via the contact details above  •  Close: `/tclose {ticket_id}`"

        # 1 + 2) Telegram admins + support group.
        text = (
            f"{_emoji(kind)} *New {_noun(kind)} #{ticket_id}* _(via {row['source']})_\n"
            f"From: {handle}\n\n"
            f"{preview}\n\n"
            f"{footer}"
        )
        delivered = await post_admin_update(self._bot, text)

        # 3) Linear issue (optional).
        issue = await _create_linear_issue(ticket_id, kind, message, handle)

        # Never stamp notified_at when nobody was told: previously a missing bot,
        # no admin ids, or every send failing still marked the ticket notified,
        # so a lead could be silently dropped. Leave it NULL and retry with backoff (bounded).
        if not delivered and not issue:
            logger.error(
                "Ticket #%s (%s) reached no admin and no Linear issue; will retry with backoff",
                ticket_id,
                kind,
            )
            self._record_failed_attempt(ticket_id)
            return

        # Stamp notified_at so we never re-process; persist Linear linkage.
        with get_session() as session:
            t = session.query(SupportTicket).filter(SupportTicket.id == ticket_id).first()
            if not t:
                return
            t.notified_at = datetime.utcnow()
            if issue:
                t.linear_issue_id = issue.get("id")
                t.linear_issue_url = issue.get("url")
            session.commit()

        if issue:
            logger.info("Ticket #%s synced to Linear %s", ticket_id, issue.get("identifier"))

    async def _remind_unanswered_leads(self) -> None:
        """Re-alert admins once per threshold for open enterprise leads with no reply.

        Sent thresholds are persisted in the ticket's context_json
        ("lead_reminders_sent") so restarts and replicas never re-send.
        """
        first_h = float(getattr(settings, "enterprise_lead_reminder_hours", 4) or 4)
        thresholds = sorted({first_h, 24.0})
        now = datetime.utcnow()
        due: list[tuple[int, float, str, str]] = []
        with get_session() as session:
            rows = (
                session.query(SupportTicket)
                .filter(
                    SupportTicket.kind == TicketKind.ENTERPRISE_LEAD,
                    SupportTicket.status == "open",
                    SupportTicket.first_response_at.is_(None),
                    SupportTicket.notified_at.isnot(None),
                    SupportTicket.created_at <= now - timedelta(hours=min(thresholds)),
                )
                .order_by(SupportTicket.created_at.asc(), SupportTicket.id.asc())
                .limit(50)
                .all()
            )
            for t in rows:
                try:
                    ctx = json.loads(t.context_json) if t.context_json else {}
                except ValueError:
                    ctx = None
                if not isinstance(ctx, dict):
                    continue  # foreign context_json shape; do not clobber it
                sent = set(ctx.get("lead_reminders_sent") or [])
                age_h = (now - t.created_at).total_seconds() / 3600
                # Only the highest threshold crossed and not yet sent fires, so an old
                # backlog gets one message, not one per threshold.
                crossed = [h for h in thresholds if age_h >= h and h not in sent]
                if crossed:
                    due.append((t.id, max(crossed), t.message or "", t.username or ""))

        for ticket_id, hours, message, username in due:
            # Claim under a row lock BEFORE sending so two replicas cannot both send.
            if not self._claim_reminder(ticket_id, hours, thresholds):
                continue
            preview = message if len(message) <= 300 else message[:300] + "…"
            text = (
                f"⏰ *Enterprise lead #{ticket_id} unanswered* "
                f"(no reply after {int(hours)}h)\n"
                f"{('@' + username + chr(10)) if username else ''}{preview}\n\n"
                f"Close: `/tclose {ticket_id}`"
            )
            if not await post_admin_update(self._bot, text):
                self._claim_reminder(ticket_id, hours, thresholds, release=True)

    @staticmethod
    def _claim_reminder(ticket_id: int, hours: float, thresholds, release: bool = False) -> bool:
        """Record (or, with release=True, un-record) a sent reminder under a row lock."""
        with get_session() as session:
            t = (
                session.query(SupportTicket)
                .filter(SupportTicket.id == ticket_id)
                .with_for_update()
                .first()
            )
            if not t:
                return False
            try:
                ctx = json.loads(t.context_json) if t.context_json else {}
            except ValueError:
                return False
            if not isinstance(ctx, dict):
                return False
            sent = set(ctx.get("lead_reminders_sent") or [])
            covered = {h for h in thresholds if h <= hours}
            if release:
                sent -= covered
            else:
                if hours in sent:
                    return False  # another replica already claimed it
                sent |= covered
            ctx["lead_reminders_sent"] = sorted(sent)
            t.context_json = json.dumps(ctx)
            session.commit()
            return True


# Module-level singleton (mirrors digest_service / alert_service).
support_notifier = SupportNotifier()
