"""Answers messages for the white-label Telegram bots Suwappu hosts.

A hosted bot is a row in ``tenant_bots``, written by api-ts
(api-ts/src/services/TenantBotService.ts) and only read here. Telegram posts its
updates to ``/telegram/tbot/{bot_id}``, which calls :func:`handle_update`; the
reply goes out with the tenant's own token and branding.

There is no ``telegram.ext.Application`` per tenant: these bots answer a handful
of commands, so one dispatch table serves all of them. Config is cached for a
minute, so a busy group costs one config read a minute, not one per message.

The webhook is a public address, so what a stranger can make it do is bounded:
a known bot's row is read at most once every few seconds, ids we do not know
share one allowance of reads, and each bot has its own allowance of replies.
"""

import base64
import hashlib
import hmac
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlencode

import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import text

from bot.config.settings import settings
from bot.utils.rate_limiter import RateLimitExceeded, UserRateLimiter
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

TELEGRAM_API = "https://api.telegram.org"
DEXSCREENER_TOKENS = "https://api.dexscreener.com/latest/dex/tokens"
CONFIG_TTL_SECONDS = 60
# A wrong secret or a bot that is not live looks past the cache this often at most.
CONFIG_REFRESH_SECONDS = 5
# One group spamming /price must not spend our DexScreener allowance.
MARKET_TTL_SECONDS = 20
_MAX_CACHED = 2_000

# Every Bot API call carries the token in the URL path, and httpx puts the URL in
# its error messages, so nothing below logs an exception or response unredacted.
_BOT_TOKEN_RE = re.compile(r"(?<!\d)\d{5,16}:[A-Za-z0-9_-]{20,}")


def redact(value: object) -> str:
    return _BOT_TOKEN_RE.sub("[REDACTED]", str(value))


@dataclass
class TenantBotConfig:
    bot_id: str
    name: str
    status: str
    webhook_secret: Optional[str]
    token: Optional[str]
    branding: Dict[str, Any] = field(default_factory=dict)
    skills: List[str] = field(default_factory=list)
    token_chain: Optional[str] = None
    token_address: Optional[str] = None
    token_symbol: Optional[str] = None

    @property
    def symbol(self) -> str:
        return self.token_symbol or "the token"

    def heading(self, title: str) -> str:
        mark = self.branding.get("mark")
        return f"{mark} {title}" if mark else title


# key -> (value, monotonic expiry)
_configs: Dict[str, Tuple[TenantBotConfig, float]] = {}
_pairs: Dict[str, Tuple[Optional[dict], float]] = {}
# Ids with no bot behind them. Apart from _configs, so made-up ids cannot push real bots out.
_unknown: Dict[str, Tuple[None, float]] = {}

# Reads for ids not seen before, all callers together. Going over raises, the webhook
# answers 429 and Telegram sends the message again later.
_first_reads = UserRateLimiter(max_requests=300, window_seconds=60)
# Commands answered per bot. Telegram itself allows a bot 20 messages a minute per group.
_replies = UserRateLimiter(max_requests=60, window_seconds=60)


def _remember(cache: dict, key: str, value: Any, ttl: float) -> None:
    if len(cache) >= _MAX_CACHED:
        cache.clear()
    cache[key] = (value, time.monotonic() + ttl)


def decrypt_bot_token(ciphertext_b64: str, nonce_b64: str) -> str:
    """Reverse of api-ts's encrypt(): AES-256-GCM, key = sha256(TENANT_BOT_ENC_KEY)."""
    if not settings.tenant_bot_enc_key:
        raise RuntimeError("TENANT_BOT_ENC_KEY is not configured")
    key = hashlib.sha256(settings.tenant_bot_enc_key.encode()).digest()
    plain = AESGCM(key).decrypt(base64.b64decode(nonce_b64), base64.b64decode(ciphertext_b64), None)
    return plain.decode()


def _json(value: Any, default: Any) -> Any:
    """JSONB arrives decoded on Postgres and as text on SQLite."""
    return (json.loads(value) if isinstance(value, str) else value) or default


def _load_config(bot_id: str) -> Optional[TenantBotConfig]:
    with get_session() as session:
        row = session.execute(
            text(
                "SELECT id, name, status, webhook_secret, bot_token_ciphertext, bot_token_nonce, "
                "branding, skills, token_chain, token_address, token_symbol "
                "FROM tenant_bots WHERE id = :bot_id"
            ),
            {"bot_id": bot_id},
        ).first()
    if row is None:
        return None
    token = None
    if row.bot_token_ciphertext and row.bot_token_nonce:
        token = decrypt_bot_token(row.bot_token_ciphertext, row.bot_token_nonce)
    return TenantBotConfig(
        bot_id=str(row.id),
        name=row.name,
        status=row.status,
        webhook_secret=row.webhook_secret,
        token=token,
        branding=_json(row.branding, {}),
        skills=[s["key"] for s in _json(row.skills, []) if s.get("enabled")],
        token_chain=row.token_chain,
        token_address=row.token_address,
        token_symbol=row.token_symbol,
    )


async def _get_config(bot_id: str, fresh: bool = False) -> Optional[TenantBotConfig]:
    now = time.monotonic()
    cached = _configs.get(bot_id)
    if cached:
        age = now - (cached[1] - CONFIG_TTL_SECONDS)
        if age < (CONFIG_REFRESH_SECONDS if fresh else CONFIG_TTL_SECONDS):
            return cached[0]
    else:
        missing = _unknown.get(bot_id)
        if missing and now < missing[1]:
            return None
        await _first_reads.check("all")
    cfg = await run_in_db(_load_config, bot_id)
    if cfg:
        _remember(_configs, bot_id, cfg, CONFIG_TTL_SECONDS)
    else:
        _configs.pop(bot_id, None)
        _remember(_unknown, bot_id, None, CONFIG_TTL_SECONDS)
    return cfg


async def _send(cfg: TenantBotConfig, chat_id: int, body: str, **extra: Any) -> None:
    """Send one plain-text message.

    Plain text because token names and branding can contain Markdown characters.
    A 429 is not retried: Telegram extends the wait when a bot sends into it.
    """
    footer = cfg.branding.get("footer")
    payload = {
        "chat_id": chat_id,
        "text": f"{body}\n\n{footer}" if footer else body,
        "link_preview_options": {"is_disabled": True},
        **extra,
    }
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            res = await client.post(f"{TELEGRAM_API}/bot{cfg.token}/sendMessage", json=payload)
        if res.status_code >= 400:
            logger.warning(
                "tenant bot %s: Telegram refused a message (%s): %s",
                cfg.bot_id,
                res.status_code,
                redact(res.text)[:200],
            )
    except httpx.HTTPError as e:
        logger.error("tenant bot %s: send failed: %s", cfg.bot_id, redact(e))


async def _market(cfg: TenantBotConfig) -> Optional[dict]:
    """The deepest DexScreener pool that prices the bot's token, or None."""
    address = (cfg.token_address or "").lower()
    if not address:
        return None
    key = f"{cfg.token_chain}:{address}"
    cached = _pairs.get(key)
    if cached and time.monotonic() < cached[1]:
        return cached[0]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            res = await client.get(f"{DEXSCREENER_TOKENS}/{cfg.token_address}")
        res.raise_for_status()
        pairs = [
            p
            for p in res.json().get("pairs") or []
            if (p.get("baseToken") or {}).get("address", "").lower() == address
            and cfg.token_chain in (None, p.get("chainId"))
        ]
    except (httpx.HTTPError, ValueError) as e:
        logger.warning("tenant bot %s: market data failed: %s", cfg.bot_id, e)
        pairs = []
    best = max(pairs, key=lambda p: (p.get("liquidity") or {}).get("usd") or 0, default=None)
    _remember(_pairs, key, best, MARKET_TTL_SECONDS)
    return best


def _usd(value: Any) -> str:
    """Mirrors formatUsd in api-ts/src/services/tenantBots/pricePost.ts."""
    try:
        amount = float(value)
    except (TypeError, ValueError):
        return "unknown"
    if amount >= 1_000_000:
        return f"${amount / 1_000_000:.2f}M"
    if amount >= 1_000:
        return f"${amount / 1_000:.1f}K"
    if amount >= 1 or amount <= 0:
        return f"${amount:.2f}"
    # Four significant digits, so a sub-cent token never reads as $0.
    exponent = int(f"{amount:e}".split("e")[1])
    return f"${amount:.{min(18, 3 - exponent)}f}"


_NO_DATA = "No market data for this token right now. Try again in a minute."


async def _start(cfg: TenantBotConfig, chat_id: int) -> None:
    lines = [cfg.heading(cfg.name)]
    if cfg.branding.get("tagline"):
        lines.append(cfg.branding["tagline"])
    commands = [f"/{key}: {_SKILLS[key][1]}" for key in cfg.skills if key in _SKILLS]
    lines += ["", *commands]
    links = [f"{link['label']}: {link['url']}" for link in cfg.branding.get("links") or []]
    if links:
        lines += ["", *links]
    await _send(cfg, chat_id, "\n".join(lines).strip())


async def _price(cfg: TenantBotConfig, chat_id: int) -> None:
    pair = await _market(cfg)
    if not pair:
        await _send(cfg, chat_id, _NO_DATA)
        return
    change = (pair.get("priceChange") or {}).get("h24")
    lines = [cfg.heading(cfg.symbol), "", f"Price: {_usd(pair.get('priceUsd'))}"]
    if change is not None:
        lines.append(f"24h: {change:+g}%")
    lines += [
        f"24h volume: {_usd((pair.get('volume') or {}).get('h24'))}",
        f"Liquidity: {_usd((pair.get('liquidity') or {}).get('usd'))}",
    ]
    await _send(cfg, chat_id, "\n".join(lines))


async def _chart(cfg: TenantBotConfig, chat_id: int) -> None:
    pair = await _market(cfg)
    url = (pair or {}).get("url") or ""
    if not url.startswith("https://dexscreener.com/"):
        await _send(cfg, chat_id, _NO_DATA)
        return
    await _send(cfg, chat_id, cfg.heading(f"{cfg.symbol} chart\n{url}"))


async def _buy(cfg: TenantBotConfig, chat_id: int) -> None:
    if not (cfg.token_address and cfg.token_chain):
        await _send(cfg, chat_id, "This bot has no token to buy yet.")
        return
    # The terminal's swap page prefills only an exact address match and never
    # submits by itself (terminal/src/routes/AlertSwap.tsx).
    query = urlencode(
        {
            "token": cfg.token_symbol or cfg.token_address,
            "token_address": cfg.token_address,
            "chain": cfg.token_chain,
            "side": "buy",
        }
    )
    url = f"{settings.terminal_url.rstrip('/')}/terminal/alert-swap?{query}"
    await _send(
        cfg,
        chat_id,
        cfg.heading(f"Buy {cfg.symbol} on Suwappu"),
        reply_markup={"inline_keyboard": [[{"text": "Open swap", "url": url}]]},
    )


async def _activity(cfg: TenantBotConfig, chat_id: int) -> None:
    pair = await _market(cfg)
    if not pair:
        await _send(cfg, chat_id, _NO_DATA)
        return
    trades = (pair.get("txns") or {}).get("h24") or {}
    await _send(
        cfg,
        chat_id,
        "\n".join(
            [
                cfg.heading(f"{cfg.symbol}, last 24h"),
                "",
                f"Buys: {trades.get('buys', 'unknown')}",
                f"Sells: {trades.get('sells', 'unknown')}",
                f"Volume: {_usd((pair.get('volume') or {}).get('h24'))}",
                f"Market cap: {_usd(pair.get('marketCap') or pair.get('fdv'))}",
            ]
        ),
    )


# Skill -> (handler, menu text). Keys match SKILL_CATALOG in
# api-ts/src/services/tenantBots/blueprint.ts.
_SKILLS = {
    "price": (_price, "price and 24h change"),
    "chart": (_chart, "price chart"),
    "buy": (_buy, "buy the token"),
    "activity": (_activity, "buys and sells in 24h"),
}


def _count_message(bot_id: str) -> None:
    with get_session() as session:
        session.execute(
            text(
                "UPDATE tenant_bots SET messages_handled = messages_handled + 1, "
                "last_update_at = CURRENT_TIMESTAMP WHERE id = :bot_id"
            ),
            {"bot_id": bot_id},
        )


async def handle_update(bot_id: str, secret: Optional[str], payload: dict) -> str:
    """Answer one Telegram update for one hosted bot. Returns what was done.

    Raises RateLimitExceeded when too many unknown bot ids are being tried.
    """
    if not secret:
        return "forbidden"
    try:
        bot_id = str(uuid.UUID(bot_id))
    except ValueError:
        return "unknown_bot"

    cfg = await _get_config(bot_id)
    presented = secret.encode()

    def authentic(c: Optional[TenantBotConfig]) -> bool:
        return bool(c and c.webhook_secret) and hmac.compare_digest(
            presented, c.webhook_secret.encode()
        )

    # Reconnecting a bot changes its secret and status: look once past the cache.
    if cfg and not (authentic(cfg) and cfg.status == "live"):
        cfg = await _get_config(bot_id, fresh=True)
    if not authentic(cfg):
        return "forbidden"
    if cfg.status != "live" or not cfg.token:
        return "not_live"

    message = payload.get("message") or {}
    chat_id = (message.get("chat") or {}).get("id")
    words = (message.get("text") or "").split(maxsplit=1)
    if not chat_id or not words or not words[0].startswith("/"):
        return "ignored"

    command = words[0][1:].split("@", 1)[0].lower()
    if command in ("start", "help"):
        handler = _start
    elif command in cfg.skills and command in _SKILLS:
        handler = _SKILLS[command][0]
    else:
        return "ignored"
    try:
        await _replies.check(bot_id)
    except RateLimitExceeded:
        return "rate_limited"
    await handler(cfg, chat_id)
    await run_in_db(_count_message, bot_id)
    return "ok"
