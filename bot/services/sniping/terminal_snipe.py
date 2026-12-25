"""Solana snipes placed from the web terminal. MONEY-PATH.

One mode only: buy a named mint now, after the user confirmed a preview. The
order is executed by ``SwapEngine.execute_swap``, so spending limits, compliance
screening, balance checks, wallet ownership and transaction tracking are the
same ones every other swap goes through.

Rules this module keeps:

* Nothing is sent unless ``terminal_snipe_enabled`` is on and the user passes the
  same gates as the bot's ``/snipe`` (terms accepted, Pro plan, Solana wallet).
* The amounts come from the server-side preview, never from the confirm request.
* The safety check must have completed. An unfinished check blocks the buy.
* One order row is dispatched at most once and is never retried automatically.
* Cancelling and switching off auto-snipe rules work with the flag off.

Nothing in the codebase executes ``AutoSnipeRule`` rows or ``pending`` orders, so
neither is offered as a feature here.
"""

import asyncio
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, List, Optional

import aiohttp
from sqlalchemy.exc import IntegrityError

from bot.config.settings import settings
from bot.models.snipe import AutoSnipeRule, SnipeConfig, SnipeMode, SnipeOrder, SnipeStatus
from bot.models.subscription import SubscriptionTier
from bot.models.swap import SwapStatus, SwapTransaction
from bot.models.user import Wallet
from bot.services.token_security.address_gate import check_address_gate
from bot.services.token_security.authority_checker import TOKEN_2022_PROGRAM, TOKEN_PROGRAM
from bot.services.token_security.honeypot_detector import honeypot_detector
from bot.services.token_security.token_analyzer import token_analyzer
from bot.utils.exceptions import SwapError
from database.db import get_session, run_in_db

logger = logging.getLogger(__name__)

LAMPORTS_PER_SOL = 1_000_000_000
PREVIEW_TTL_SECONDS = 60
MAX_PREVIEWS = 2_000
# A dispatch takes seconds. Past this, whatever process owned the order is gone.
STALE_DISPATCH = timedelta(minutes=10)

# Cost ceilings shown before confirm. The priority fee matches the default
# ``max_lamports`` in JupiterAPI.get_swap_transaction; a Jito tip replaces it.
BASE_FEE_LAMPORTS = 5_000
MAX_PRIORITY_FEE_LAMPORTS = 1_000_000
TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280
SELL_TEST_LAMPORTS = 100_000_000  # honeypot_detector.detect() buys and sells 0.1 SOL

DEFAULT_QUICK_AMOUNTS = [0.1, 0.25, 0.5, 1.0]
DEFAULT_SLIPPAGE_BPS = 1_000
DEFAULT_TIP_LAMPORTS = 1_000_000
MIN_ORDER_LAMPORTS = 1_000_000  # 0.001 SOL
MIN_SLIPPAGE_BPS = 10
MIN_TIP_LAMPORTS = 10_000

_PAID_TIERS = {SubscriptionTier.PRO, SubscriptionTier.PREMIUM, SubscriptionTier.ENTERPRISE}
_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_CANCELLABLE = (SnipeStatus.PENDING.value, SnipeStatus.WATCHING.value)
_IN_FLIGHT = (
    SnipeStatus.EXECUTING.value,
    SnipeStatus.SUBMITTED.value,
    SnipeStatus.UNKNOWN.value,
)
_NEVER_SENT = "Nothing was sent. Your SOL was not spent."


class SnipeRejected(Exception):
    """A request refused before anything was sent. ``str()`` is user-facing."""

    def __init__(self, message: str, status: int = 400, code: str = "rejected"):
        super().__init__(message)
        self.status = status
        self.code = code


@dataclass
class _Preview:
    user_id: int
    wallet_id: int
    wallet_address: str
    mint: str
    name: Optional[str]
    symbol: Optional[str]
    platform: str
    lamports: int
    tip_lamports: int
    slippage_bps: int
    min_out_raw: int
    created_at: float = field(default_factory=time.monotonic)

    @property
    def expired(self) -> bool:
        return time.monotonic() - self.created_at > PREVIEW_TTL_SECONDS


def _sol(lamports: int) -> float:
    return lamports / LAMPORTS_PER_SOL


def _order_lamports(sol_amount: Optional[float]) -> int:
    return round((sol_amount or 0) * LAMPORTS_PER_SOL)


def _swap_key(order_id: int) -> str:
    return f"terminal-snipe:{order_id}"


def parse_mint(value: str) -> str:
    """Return a syntactically valid 32-byte base58 address, or raise."""
    import base58

    mint = (value or "").strip()
    try:
        if len(base58.b58decode(mint)) == 32:
            return mint
    except ValueError:
        pass
    raise SnipeRejected("That isn't a valid Solana token address.", code="invalid_mint")


class TerminalSnipeService:
    """Preview, place, list and cancel terminal snipe orders."""

    def __init__(self) -> None:
        self._previews: Dict[str, _Preview] = {}
        self._dispatches: set[asyncio.Task] = set()
        self._engine = None

    def _swap_engine(self):
        # Built on first use: importing the engine pulls in every provider.
        if self._engine is None:
            from bot.services.swap_engine import SwapEngine

            self._engine = SwapEngine()
        return self._engine

    # ── limits, eligibility, settings ─────────────────────────────────────

    @staticmethod
    def limits() -> Dict[str, Any]:
        return {
            "minSolPerOrder": _sol(MIN_ORDER_LAMPORTS),
            "maxSolPerOrder": settings.terminal_snipe_max_sol_per_order,
            "maxSolPerDay": settings.terminal_snipe_max_sol_per_day,
            "minSlippageBps": MIN_SLIPPAGE_BPS,
            "maxSlippageBps": settings.terminal_snipe_max_slippage_bps,
            "minTipLamports": MIN_TIP_LAMPORTS,
            "maxTipLamports": settings.terminal_snipe_max_tip_lamports,
        }

    @staticmethod
    def _solana_wallet(user_id: int) -> Optional[Wallet]:
        """The user's default Solana wallet that the server can really sign for."""
        with get_session() as session:
            wallets = (
                session.query(Wallet)
                .filter(
                    Wallet.user_id == user_id,
                    Wallet.chain_type == "solana",
                    Wallet.is_active == True,  # noqa: E712
                )
                .order_by(Wallet.is_default.desc(), Wallet.id.asc())
                .all()
            )
            return next((wallet for wallet in wallets if wallet.can_server_sign), None)

    async def _require_eligible(self, user_id: int) -> Wallet:
        """Same gates as the bot's /snipe command, plus the server flag."""
        from bot.services.tos_service import tos_service
        from bot.services.x402_service import x402_service

        if not settings.terminal_snipe_enabled:
            raise SnipeRejected(
                "Sniping isn't switched on in the terminal yet.", status=503, code="disabled"
            )
        if not await run_in_db(tos_service.is_accepted, user_id):
            raise SnipeRejected(
                "Accept the Suwappu terms first: open the Telegram bot and send /start.",
                status=403,
                code="terms_required",
            )
        if await x402_service.get_tier(user_id) not in _PAID_TIERS:
            raise SnipeRejected(
                "Sniping is part of the Pro plan. Send /sub in the Telegram bot to upgrade.",
                status=403,
                code="plan_required",
            )
        wallet = await run_in_db(self._solana_wallet, user_id)
        if not wallet:
            raise SnipeRejected(
                "Sniping needs a Solana wallet held in your Suwappu account. Wallets you "
                "connect in the browser, like Phantom, can't be used for it.",
                status=409,
                code="wallet_required",
            )
        return wallet

    async def get_config(self, user_id: int) -> Dict[str, Any]:
        def _load():
            with get_session() as session:
                config = session.query(SnipeConfig).filter(SnipeConfig.user_id == user_id).first()
                active_rules = (
                    session.query(AutoSnipeRule)
                    .filter(
                        AutoSnipeRule.user_id == user_id,
                        AutoSnipeRule.is_active == True,  # noqa: E712
                    )
                    .count()
                )
                return config, active_rules, self._committed_lamports(session, user_id)

        config, active_rules, committed = await run_in_db(_load)
        max_sol = settings.terminal_snipe_max_sol_per_order
        amounts = [
            float(amount)
            for amount in ((config.quick_amounts if config else None) or DEFAULT_QUICK_AMOUNTS)
            if isinstance(amount, (int, float)) and _sol(MIN_ORDER_LAMPORTS) <= amount <= max_sol
        ]
        slippage = config.default_slippage_bps if config else None
        tip = config.default_jito_tip if config else None
        use_tip = config.use_jito if config else True

        eligibility = {"eligible": True, "code": None, "message": None, "walletAddress": None}
        try:
            eligibility["walletAddress"] = (await self._require_eligible(user_id)).address
        except SnipeRejected as exc:
            eligibility.update(eligible=False, code=exc.code, message=str(exc))

        return {
            "enabled": settings.terminal_snipe_enabled,
            "eligibility": eligibility,
            "limits": self.limits(),
            "usedTodaySol": _sol(committed),
            "settings": {
                "quickAmounts": amounts or [max_sol],
                "slippageBps": min(
                    slippage or DEFAULT_SLIPPAGE_BPS, settings.terminal_snipe_max_slippage_bps
                ),
                "tipLamports": (
                    min(
                        DEFAULT_TIP_LAMPORTS if tip is None else tip,
                        settings.terminal_snipe_max_tip_lamports,
                    )
                    if use_tip
                    else 0
                ),
            },
            "autoSnipe": {
                # No worker reads these rules, so they can only be switched off.
                "available": False,
                "active": active_rules > 0 or bool(config and config.auto_snipe_enabled),
                "activeRules": active_rules,
            },
        }

    def _check_trade_settings(self, slippage_bps: int, tip_lamports: int) -> None:
        limits = self.limits()
        if not limits["minSlippageBps"] <= slippage_bps <= limits["maxSlippageBps"]:
            raise SnipeRejected(
                f"Slippage must be between {limits['minSlippageBps'] / 100:g}% and "
                f"{limits['maxSlippageBps'] / 100:g}%."
            )
        if tip_lamports and not (
            limits["minTipLamports"] <= tip_lamports <= limits["maxTipLamports"]
        ):
            raise SnipeRejected(
                f"The Jito tip must be 0, or between {_sol(limits['minTipLamports']):g} and "
                f"{_sol(limits['maxTipLamports']):g} SOL."
            )

    @staticmethod
    def _ensure_config(user_id: int) -> None:
        try:
            with get_session() as session:
                if not session.query(SnipeConfig).filter(SnipeConfig.user_id == user_id).first():
                    session.add(SnipeConfig(user_id=user_id))
        except IntegrityError:
            pass  # A concurrent request created it.

    async def update_config(
        self,
        user_id: int,
        quick_amounts: Optional[List[float]] = None,
        slippage_bps: Optional[int] = None,
        tip_lamports: Optional[int] = None,
        auto_snipe_enabled: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Save defaults. Auto-snipe can be switched off here, never on."""
        if auto_snipe_enabled:
            raise SnipeRejected(
                "Auto-snipe isn't available: nothing runs these rules yet.",
                status=409,
                code="auto_snipe_unavailable",
            )
        self._check_trade_settings(
            DEFAULT_SLIPPAGE_BPS if slippage_bps is None else slippage_bps, tip_lamports or 0
        )
        if quick_amounts is not None:
            low, high = _sol(MIN_ORDER_LAMPORTS), settings.terminal_snipe_max_sol_per_order
            if not 1 <= len(quick_amounts) <= 6 or not all(
                low <= amount <= high for amount in quick_amounts
            ):
                raise SnipeRejected(f"Pick one to six amounts between {low:g} and {high:g} SOL.")

        def _save():
            self._ensure_config(user_id)
            with get_session() as session:
                config = session.query(SnipeConfig).filter(SnipeConfig.user_id == user_id).first()
                if quick_amounts is not None:
                    config.quick_amounts = quick_amounts
                if slippage_bps is not None:
                    config.default_slippage_bps = slippage_bps
                if tip_lamports is not None:
                    config.use_jito = tip_lamports > 0
                    if tip_lamports > 0:
                        config.default_jito_tip = tip_lamports
                if auto_snipe_enabled is False:
                    config.auto_snipe_enabled = False
                    session.query(AutoSnipeRule).filter(
                        AutoSnipeRule.user_id == user_id,
                        AutoSnipeRule.is_active == True,  # noqa: E712
                    ).update({"is_active": False}, synchronize_session=False)

        await run_in_db(_save)
        return await self.get_config(user_id)

    # ── safety ────────────────────────────────────────────────────────────

    @staticmethod
    async def _read_mint(mint: str) -> Dict[str, Any]:
        """Read the mint account itself; raise if it can't be read or isn't a mint."""
        from bot.services.rpc_manager import rpc_manager
        from bot.utils.http_client import get_session as get_http_session

        try:
            session = await get_http_session()
            async with session.post(
                rpc_manager.get_rpc_url("solana"),
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "getAccountInfo",
                    "params": [mint, {"encoding": "jsonParsed", "commitment": "confirmed"}],
                },
                timeout=aiohttp.ClientTimeout(total=10),
            ) as response:
                account = (await response.json())["result"]["value"]
        except Exception as exc:
            logger.warning("snipe: mint account read failed for %s: %s", mint, type(exc).__name__)
            raise SnipeRejected(
                "Couldn't read this token from Solana. Try again in a moment.",
                status=502,
                code="safety_unavailable",
            ) from exc

        data = account.get("data") if account else None
        parsed = data.get("parsed") if isinstance(data, dict) else None
        if (
            not parsed
            or parsed.get("type") != "mint"
            or account.get("owner") not in (TOKEN_PROGRAM, TOKEN_2022_PROGRAM)
        ):
            raise SnipeRejected("That address isn't a Solana token.", code="invalid_mint")
        return parsed["info"]

    async def _check_safety(self, mint: str, mint_info: Dict[str, Any]) -> Dict[str, Any]:
        """Run the bot's own token checks plus the mint's live on-chain settings."""
        gate, report = await asyncio.gather(
            check_address_gate(mint, chain="solana"), token_analyzer.analyze(mint)
        )
        # analyze() swallows failed checks and still scores the token, so ask the
        # sell simulation directly (cached) whether it really produced a quote.
        trade_test = await honeypot_detector.detect(mint)
        sell_test_ran = "sell_quote" in trade_test.details

        extensions = {
            item.get("extension"): item.get("state") or {}
            for item in mint_info.get("extensions") or []
        }
        blockers: List[str] = []
        warnings: List[str] = []

        if gate.blocked:
            blockers.append(gate.reason)
        if report.is_honeypot or trade_test.is_honeypot:
            blockers.append("The sell test failed, so you may not be able to sell this token.")
        elif not sell_test_ran:
            blockers.append("The sell test couldn't run, so this token can't be checked yet.")
        elif not report.is_tradeable:
            blockers.append(f"Safety score {report.safety_score}/100 is below the minimum of 30.")
        if mint_info.get("freezeAuthority"):
            blockers.append("The creator can freeze your tokens.")
        if (extensions.get("permanentDelegate") or {}).get("delegate"):
            blockers.append("The creator can take tokens out of your wallet.")
        if (extensions.get("transferHook") or {}).get("programId"):
            blockers.append("Transfers run the creator's own program, which can block selling.")
        if (extensions.get("defaultAccountState") or {}).get("accountState") == "frozen":
            blockers.append("New holders start frozen and can't sell.")
        if (extensions.get("pausableConfig") or {}).get("authority"):
            blockers.append("The creator can pause all transfers, which blocks selling.")
        if "nonTransferable" in extensions:
            blockers.append("This token can't be transferred, so it can't be sold.")

        if mint_info.get("mintAuthority"):
            warnings.append("The creator can still mint more tokens.")
        if "transferFeeConfig" in extensions:
            warnings.append("This token can charge a fee on every transfer.")
        # The authority lines above come from a fresher read than the report's.
        warnings.extend(
            text for text in dict.fromkeys(report.warnings) if "authorit" not in text.lower()
        )

        return {
            "blocked": bool(blockers),
            "blockers": blockers,
            "warnings": warnings,
            "score": report.safety_score,
            "riskLevel": report.risk_level.value,
            "roundTripLossPct": (
                round(
                    100 * (1 - trade_test.details["sell_quote"]["out_amount"] / SELL_TEST_LAMPORTS),
                    1,
                )
                if sell_test_ran
                else None
            ),
            "top10Pct": round(report.top_10_percentage, 1) if report.total_supply else None,
            "name": report.token_name,
            "symbol": report.token_symbol,
        }

    # ── preview ───────────────────────────────────────────────────────────

    async def preview(
        self, user_id: int, mint: str, sol_amount: str, slippage_bps: int, tip_lamports: int
    ) -> Dict[str, Any]:
        """Quote and safety-check a buy. Only an unblocked preview gets an id."""
        wallet = await self._require_eligible(user_id)
        mint = parse_mint(mint)
        self._check_trade_settings(slippage_bps, tip_lamports)
        try:
            lamports = int(Decimal(str(sol_amount)) * LAMPORTS_PER_SOL)
        except (InvalidOperation, ValueError, OverflowError):
            raise SnipeRejected("Enter an amount in SOL.")
        max_lamports = _order_lamports(settings.terminal_snipe_max_sol_per_order)
        if not MIN_ORDER_LAMPORTS <= lamports <= max_lamports:
            raise SnipeRejected(
                f"Enter between {_sol(MIN_ORDER_LAMPORTS):g} and {_sol(max_lamports):g} SOL."
            )
        await self._check_spending(user_id, lamports + tip_lamports)

        mint_info = await self._read_mint(mint)
        safety = await self._check_safety(mint, mint_info)
        quote = await self._quote(
            mint, lamports, wallet.address, slippage_bps, user_id, tip_lamports
        )
        try:
            balance = await self._swap_engine().wallet_service.get_solana_native_balance(
                wallet.address
            )
        except Exception as exc:
            raise SnipeRejected(
                "Couldn't read your SOL balance. Try again in a moment.", status=502
            ) from exc

        network_lamports = BASE_FEE_LAMPORTS + (0 if tip_lamports else MAX_PRIORITY_FEE_LAMPORTS)
        total = lamports + tip_lamports + network_lamports + TOKEN_ACCOUNT_RENT_LAMPORTS
        # Wrapping SOL needs one more account's rent for the length of the swap.
        enough = _order_lamports(balance) >= total + TOKEN_ACCOUNT_RENT_LAMPORTS

        preview_id = None
        if enough and not safety["blocked"]:
            preview_id = self._store_preview(
                _Preview(
                    user_id=user_id,
                    wallet_id=wallet.id,
                    wallet_address=wallet.address,
                    mint=mint,
                    name=safety["name"],
                    symbol=safety["symbol"],
                    platform=self._platform(mint),
                    lamports=lamports,
                    tip_lamports=tip_lamports,
                    slippage_bps=slippage_bps,
                    min_out_raw=int(quote.to_amount_min),
                )
            )

        unit = 10 ** int(mint_info["decimals"])
        return {
            "previewId": preview_id,
            "expiresInSeconds": PREVIEW_TTL_SECONDS,
            "mint": mint,
            "name": safety["name"],
            "symbol": safety["symbol"],
            "safety": safety,
            "walletAddress": wallet.address,
            "walletBalanceSol": balance,
            "enoughBalance": enough,
            "slippageBps": slippage_bps,
            "expectedTokens": int(quote.to_amount) / unit,
            "minTokens": int(quote.to_amount_min) / unit,
            "cost": {
                "buySol": _sol(lamports),
                "tipSol": _sol(tip_lamports),
                "maxNetworkFeeSol": _sol(network_lamports),
                "maxAccountRentSol": _sol(TOKEN_ACCOUNT_RENT_LAMPORTS),
                "maxTotalSol": _sol(total),
                "platformFeeBps": quote.platform_fee_bps or 0,
            },
        }

    @staticmethod
    def _platform(mint: str) -> str:
        from bot.services.sniping.launch_detector import launch_detector

        launch = launch_detector.get_launch(mint)
        return launch.platform.value if launch else "any"

    def _store_preview(self, preview: _Preview) -> str:
        self._previews = {k: v for k, v in self._previews.items() if not v.expired}
        while len(self._previews) >= MAX_PREVIEWS:
            self._previews.pop(next(iter(self._previews)))
        preview_id = str(uuid.uuid4())
        self._previews[preview_id] = preview
        return preview_id

    async def _quote(
        self,
        mint: str,
        lamports: int,
        address: str,
        slippage_bps: int,
        user_id: int,
        tip_lamports: int,
    ):
        try:
            return await self._swap_engine().get_solana_buy_quote(
                mint=mint,
                lamports=lamports,
                from_address=address,
                slippage_bps=slippage_bps,
                user_id=user_id,
                jito_tip_lamports=tip_lamports,
            )
        except Exception as exc:
            logger.warning("snipe: no quote for %s: %s", mint, exc)
            raise SnipeRejected(
                "No route to buy this token right now. A brand-new launch can take a "
                "minute to become tradable.",
                status=409,
                code="no_route",
            ) from exc

    async def _check_spending(self, user_id: int, lamports: int) -> None:
        """The user's own USD limits. Unknown price blocks, unlike a normal swap."""
        from bot.services.spending_limits import spending_limit_service

        usd = await spending_limit_service.usd_value("SOL", _sol(lamports))
        if usd is None:
            raise SnipeRejected(
                "Couldn't price SOL to check your spending limits. Try again in a moment.",
                status=502,
            )
        allowed, reason, needs_2fa = await run_in_db(
            spending_limit_service.check_with_2fa, user_id, usd
        )
        if not allowed:
            raise SnipeRejected(reason or "This is over your spending limit.", status=403)
        if needs_2fa:
            raise SnipeRejected(
                "This amount needs your 2FA code, which the terminal can't ask for yet. "
                "Use a smaller amount.",
                status=403,
                code="two_factor_required",
            )

    # ── placing an order ──────────────────────────────────────────────────

    @staticmethod
    def _committed_lamports(session, user_id: int) -> int:
        """SOL (with tips) this user's snipes spent or may still spend, last 24 h."""
        now = datetime.utcnow()
        rows = (
            session.query(SnipeOrder)
            .filter(
                SnipeOrder.user_id == user_id,
                SnipeOrder.created_at >= now - timedelta(hours=24),
                SnipeOrder.status.in_(
                    (*_IN_FLIGHT, SnipeStatus.CONFIRMED.value, SnipeStatus.PENDING.value)
                ),
            )
            .all()
        )
        return sum(
            _order_lamports(row.sol_amount) + ((row.jito_tip_lamports or 0) if row.use_jito else 0)
            for row in rows
            # A pending row spends only while the request that made it is running.
            if row.status != SnipeStatus.PENDING.value
            or (row.idempotency_key and row.created_at >= now - STALE_DISPATCH)
        )

    @staticmethod
    def _find_by_key(session, user_id: int, key: str) -> Optional[SnipeOrder]:
        return (
            session.query(SnipeOrder)
            .filter(SnipeOrder.user_id == user_id, SnipeOrder.idempotency_key == key)
            .first()
        )

    async def create_order(
        self, user_id: int, preview_id: str, idempotency_key: str, acknowledged_risk: bool
    ) -> Dict[str, Any]:
        if not _IDEMPOTENCY_KEY_RE.match(idempotency_key or ""):
            raise SnipeRejected("idempotencyKey must be 16 to 64 letters, digits, '-' or '_'.")

        def _replay() -> Optional[int]:
            with get_session() as session:
                existing = self._find_by_key(session, user_id, idempotency_key)
                return existing.id if existing else None

        replayed_id = await run_in_db(_replay)
        if replayed_id is not None:
            return await self.get_order(user_id, replayed_id)

        wallet = await self._require_eligible(user_id)
        if not acknowledged_risk:
            raise SnipeRejected("Confirm that you've read the safety summary.")
        preview = self._previews.get(preview_id or "")
        if not preview or preview.expired or preview.user_id != user_id:
            raise SnipeRejected(
                "This preview expired. Review the trade again.", status=409, code="preview_expired"
            )
        if preview.wallet_id != wallet.id or preview.wallet_address != wallet.address:
            raise SnipeRejected(
                "Your trading wallet changed. Review the trade again.",
                status=409,
                code="preview_expired",
            )
        await self._check_spending(user_id, preview.lamports + preview.tip_lamports)
        # Authorities can change between the preview and the tap, so read again.
        safety = await self._check_safety(preview.mint, await self._read_mint(preview.mint))
        if safety["blocked"]:
            raise SnipeRejected(safety["blockers"][0], status=409, code="unsafe")

        # Consume the preview: one preview is one order, whatever the key.
        if self._previews.pop(preview_id, None) is None:
            raise SnipeRejected(
                "This preview was already used. Check your orders before buying again.",
                status=409,
                code="preview_expired",
            )
        order_id, created = await run_in_db(self._insert_order, user_id, preview, idempotency_key)
        if created:
            # Shielded: a dropped browser connection must not stop a send halfway.
            task = asyncio.create_task(self._dispatch(order_id, preview))
            self._dispatches.add(task)
            task.add_done_callback(self._dispatches.discard)
            await asyncio.shield(task)
        return await self.get_order(user_id, order_id)

    def _insert_order(self, user_id: int, preview: _Preview, key: str) -> tuple[int, bool]:
        """Reserve the daily budget and create the order in one locked transaction."""
        self._ensure_config(user_id)
        with get_session() as session:
            # Row lock: serialises this user's orders, so parallel requests can't
            # each see the same unspent budget.
            session.query(SnipeConfig).filter(
                SnipeConfig.user_id == user_id
            ).with_for_update().first()
            existing = self._find_by_key(session, user_id, key)
            if existing:
                return existing.id, False

            cap = _order_lamports(settings.terminal_snipe_max_sol_per_day)
            left = cap - self._committed_lamports(session, user_id)
            if preview.lamports + preview.tip_lamports > left:
                raise SnipeRejected(
                    f"This is over your daily snipe limit of {_sol(cap):g} SOL "
                    f"({_sol(max(left, 0)):.4g} SOL left).",
                    status=403,
                    code="daily_limit",
                )
            order = SnipeOrder(
                user_id=user_id,
                wallet_id=preview.wallet_id,
                token_mint=preview.mint,
                token_name=(preview.name or "")[:100] or None,
                token_symbol=(preview.symbol or "")[:20] or None,
                platform=preview.platform,
                sol_amount=_sol(preview.lamports),
                slippage_bps=preview.slippage_bps,
                mode=SnipeMode.INSTANT.value,
                use_jito=preview.tip_lamports > 0,
                jito_tip_lamports=preview.tip_lamports,
                status=SnipeStatus.PENDING.value,
                idempotency_key=key,
            )
            session.add(order)
            session.flush()
            return order.id, True

    async def _quote_within_preview(self, user_id: int, preview: _Preview):
        """Fresh quote that still guarantees the minimum the user confirmed."""

        async def fresh(slippage_bps: int):
            return await self._quote(
                preview.mint,
                preview.lamports,
                preview.wallet_address,
                slippage_bps,
                user_id,
                preview.tip_lamports,
            )

        quote = await fresh(preview.slippage_bps)
        if int(quote.to_amount_min) < preview.min_out_raw:
            # Price slipped but not past the confirmed minimum: ask again with
            # only the slippage that is left.
            out = int(quote.to_amount)
            room_bps = (out - preview.min_out_raw) * 10_000 // out if out > 0 else 0
            if room_bps >= 1:
                quote = await fresh(room_bps)
        if int(quote.to_amount_min) < preview.min_out_raw:
            raise SnipeRejected("The price moved past your slippage limit.")
        return quote

    async def _dispatch(self, order_id: int, preview: _Preview) -> None:
        """Send one order, once. Every exit leaves the row in an honest state."""
        user_id = preview.user_id
        try:
            quote = await self._quote_within_preview(user_id, preview)
            claimed = await run_in_db(
                self._transition, order_id, (SnipeStatus.PENDING.value,), SnipeStatus.EXECUTING
            )
            if not claimed:
                return  # Cancelled while we were quoting.
            await self._swap_engine().execute_swap(
                quote=quote,
                wallet_id=preview.wallet_id,
                user_id=user_id,
                idempotency_key=_swap_key(order_id),
            )
            await self._reconcile(user_id)
        except Exception as exc:
            logger.warning("snipe order %s did not complete: %s", order_id, exc)
            # The swap row, not the exception, says whether anything was sent. Only
            # a missing row, or FAILED with no hash, proves that nothing was.
            swap = (await run_in_db(self._swap_rows, [order_id])).get(order_id)
            if swap and (swap.tx_hash or swap.status != SwapStatus.FAILED.value):
                await self._reconcile(user_id)
                return
            reason = str(exc) if isinstance(exc, (SnipeRejected, SwapError)) else ""
            if not reason or reason.startswith("Swap execution failed"):
                reason = "The transaction was refused before it went on-chain."
            await run_in_db(
                self._transition,
                order_id,
                (SnipeStatus.PENDING.value, SnipeStatus.EXECUTING.value),
                SnipeStatus.FAILED,
                f"{reason} {_NEVER_SENT}"[:255],
                str(exc)[:500],
            )

    # ── order state ───────────────────────────────────────────────────────

    @staticmethod
    def _transition(
        order_id: int,
        from_statuses: tuple,
        to_status: SnipeStatus,
        message: Optional[str] = None,
        error: Optional[str] = None,
        tx_signature: Optional[str] = None,
        user_id: Optional[int] = None,
    ) -> bool:
        """Compare-and-set the status in one UPDATE. True when this call won."""
        values: Dict[str, Any] = {
            "status": to_status.value,
            "status_message": message,
            "updated_at": datetime.utcnow(),
        }
        if error is not None:
            values["error_message"] = error
        if tx_signature is not None:
            values["tx_signature"] = tx_signature
        if to_status is SnipeStatus.CONFIRMED:
            values["executed_at"] = datetime.utcnow()
        with get_session() as session:
            query = session.query(SnipeOrder).filter(
                SnipeOrder.id == order_id, SnipeOrder.status.in_(from_statuses)
            )
            if user_id is not None:
                query = query.filter(SnipeOrder.user_id == user_id)
            return query.update(values, synchronize_session=False) == 1

    @staticmethod
    def _swap_rows(order_ids: List[int]) -> Dict[int, SwapTransaction]:
        by_key = {_swap_key(order_id): order_id for order_id in order_ids}
        with get_session() as session:
            rows = (
                session.query(SwapTransaction)
                .filter(SwapTransaction.idempotency_key.in_(list(by_key)))
                .all()
            )
            return {by_key[row.idempotency_key]: row for row in rows}

    @staticmethod
    async def _missing_on_chain(signatures: List[str]) -> set:
        """Signatures Solana has no record of. Empty when it can't be asked."""
        from bot.services.rpc_manager import rpc_manager
        from bot.utils.http_client import get_session as get_http_session

        if not signatures:
            return set()
        try:
            session = await get_http_session()
            async with session.post(
                rpc_manager.get_rpc_url("solana"),
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "getSignatureStatuses",
                    "params": [signatures, {"searchTransactionHistory": True}],
                },
                timeout=aiohttp.ClientTimeout(total=10),
            ) as response:
                statuses = (await response.json())["result"]["value"]
        except Exception as exc:
            logger.warning("snipe: signature status read failed: %s", type(exc).__name__)
            return set()
        if len(statuses) != len(signatures):
            return set()
        return {sig for sig, status in zip(signatures, statuses) if status is None}

    async def _reconcile(self, user_id: int) -> None:
        """Copy outcomes from swap_transactions (kept current by tx_poller).

        tx_poller can only settle a transaction that landed. One that was dropped
        (usual for an outbid Jito bundle) stays open there for good, so it is
        settled here: its blockhash is long dead after STALE_DISPATCH, and an
        order that turns out to have landed after all still moves to its real
        outcome, because expired orders are read again too.
        """

        def _open_orders():
            with get_session() as session:
                return (
                    session.query(SnipeOrder)
                    .filter(
                        SnipeOrder.user_id == user_id,
                        SnipeOrder.idempotency_key.isnot(None),
                        SnipeOrder.status.in_((*_IN_FLIGHT, SnipeStatus.EXPIRED.value)),
                    )
                    .order_by(SnipeOrder.id.desc())
                    .limit(100)
                    .all()
                )

        orders = await run_in_db(_open_orders)
        if not orders:
            return
        swaps = await run_in_db(self._swap_rows, [order.id for order in orders])
        now = datetime.utcnow()
        missing = await self._missing_on_chain(
            [
                swap.tx_hash
                for order in orders
                if (swap := swaps.get(order.id))
                and swap.tx_hash
                and order.status != SnipeStatus.EXPIRED.value
                and swap.status not in (SwapStatus.COMPLETED.value, SwapStatus.FAILED.value)
                and now - swap.created_at > STALE_DISPATCH
            ]
        )
        for order in orders:
            swap = swaps.get(order.id)
            outcome = self._outcome(order, swap)
            if swap and swap.tx_hash in missing:
                outcome = (
                    SnipeStatus.EXPIRED,
                    "It never reached Solana and can't any more. Your SOL was not spent.",
                    swap.tx_hash,
                )
            elif order.status == SnipeStatus.EXPIRED.value and (
                not outcome or outcome[0] not in (SnipeStatus.CONFIRMED, SnipeStatus.FAILED)
            ):
                continue
            if outcome and outcome[0].value != order.status:
                status, message, tx_hash = outcome
                await run_in_db(
                    self._transition, order.id, (order.status,), status, message, None, tx_hash
                )

    @staticmethod
    def _outcome(order: SnipeOrder, swap: Optional[SwapTransaction]):
        """(status, message, signature) for an in-flight order, or None to wait."""
        stale = datetime.utcnow() - (order.updated_at or order.created_at) > STALE_DISPATCH
        if swap is None:
            # The swap row is written before anything is signed or sent.
            return (SnipeStatus.FAILED, f"Interrupted. {_NEVER_SENT}", None) if stale else None
        if swap.status == SwapStatus.COMPLETED.value:
            return SnipeStatus.CONFIRMED, None, swap.tx_hash
        if swap.status == SwapStatus.FAILED.value:
            if swap.tx_hash:
                return (
                    SnipeStatus.FAILED,
                    "Failed on-chain. Only the network fee was spent.",
                    swap.tx_hash,
                )
            return SnipeStatus.FAILED, f"Refused before it was sent. {_NEVER_SENT}", None
        if swap.status == SwapStatus.UNKNOWN.value or (stale and not swap.tx_hash):
            return (
                SnipeStatus.UNKNOWN,
                "We couldn't confirm the result. Check your wallet before buying again.",
                swap.tx_hash,
            )
        return (SnipeStatus.SUBMITTED, None, swap.tx_hash) if swap.tx_hash else None

    @staticmethod
    def _serialize(order: SnipeOrder) -> Dict[str, Any]:
        return {
            "id": order.id,
            "mint": order.token_mint,
            "name": order.token_name,
            "symbol": order.token_symbol,
            "solAmount": order.sol_amount,
            "tipLamports": (order.jito_tip_lamports or 0) if order.use_jito else 0,
            "slippageBps": order.slippage_bps,
            "status": order.status,
            "message": order.status_message,
            "txSignature": order.tx_signature or None,
            "cancellable": order.status in _CANCELLABLE,
            "createdAt": f"{order.created_at.isoformat()}Z" if order.created_at else None,
        }

    async def list_orders(self, user_id: int, limit: int = 50) -> List[Dict[str, Any]]:
        await self._reconcile(user_id)

        def _load():
            with get_session() as session:
                return (
                    session.query(SnipeOrder)
                    .filter(SnipeOrder.user_id == user_id)
                    .order_by(SnipeOrder.id.desc())
                    .limit(limit)
                    .all()
                )

        return [self._serialize(order) for order in await run_in_db(_load)]

    async def get_order(self, user_id: int, order_id: int) -> Dict[str, Any]:
        def _load():
            with get_session() as session:
                return (
                    session.query(SnipeOrder)
                    .filter(SnipeOrder.id == order_id, SnipeOrder.user_id == user_id)
                    .first()
                )

        order = await run_in_db(_load)
        if not order:
            raise SnipeRejected("Order not found.", status=404, code="not_found")
        return self._serialize(order)

    async def cancel_order(self, user_id: int, order_id: int) -> Dict[str, Any]:
        """Cancel an order that hasn't started. Works with the flag off."""
        cancelled = await run_in_db(
            self._transition,
            order_id,
            _CANCELLABLE,
            SnipeStatus.CANCELLED,
            f"Cancelled. {_NEVER_SENT}",
            user_id=user_id,
        )
        order = await self.get_order(user_id, order_id)
        if not cancelled:
            raise SnipeRejected(
                "This order can't be cancelled any more.", status=409, code="not_cancellable"
            )
        return order


terminal_snipe_service = TerminalSnipeService()
