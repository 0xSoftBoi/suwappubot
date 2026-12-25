"""Relay (relay.link) cross-chain intents API client. MONEY-PATH.

Relay is a solver network: the user deposits on the origin chain into Relay's
depository contract with an order id, and a solver pays out on the destination
chain (or the deposit is refunded).

The response is treated as untrusted input. It carries ready-to-sign calldata,
so nothing leaves this module unless it matches what was asked for: the same
sender, recipient, tokens and amount, a guaranteed minimum output, and steps
that are exactly "approve the input amount to Relay's depository" and "deposit
the input amount into Relay's depository". The depository addresses are pinned
in this file and are never taken from the API.

API notes:
- `POST /quote/v2` for quotes, `GET /intents/status/v3?requestId=` for fills.
- No key is needed for quotes; `x-api-key` raises the rate limit. `referrer`
  without a key is rejected with 401, so it is only sent together with one.
- App fees are part of the order: `currencyOut` is already net of them.
"""

import hashlib
import hmac
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from bot.config.chains import ChainType, get_chain_by_name
from bot.config.settings import settings
from bot.config.tokens import NATIVE_TOKEN_ADDRESS
from bot.utils.http_client import get_session
from bot.utils.rate_limiter import api_limiter

logger = logging.getLogger(__name__)

RELAY_API_URL = "https://api.relay.link"

# Relay's own id for Solana (not a standard EVM chain id).
SOLANA_RELAY_CHAIN_ID = 792703809

# Relay names the native SOL currency by the system program address, whereas our
# token registry uses the wrapped-SOL mint for the same thing.
SOLANA_NATIVE_ADDRESS = "11111111111111111111111111111111"
WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112"

_DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31"
_DEPOSITORY_ALT = "0x59916da825d2d2ec1bf878d71c88826f6633ecca"

# ALLOWLIST: the only contract we will approve to or deposit into, per origin
# chain. Source: https://docs.relay.link/references/protocol/addresses
# A chain that is not listed here cannot be a Relay origin.
RELAY_DEPOSITORIES: Dict[str, str] = {
    "ethereum": _DEPOSITORY,
    "bsc": _DEPOSITORY,
    "polygon": _DEPOSITORY,
    "arbitrum": _DEPOSITORY,
    "optimism": _DEPOSITORY,
    "base": _DEPOSITORY,
    "avalanche": _DEPOSITORY,
    "gnosis": _DEPOSITORY,
    "scroll": _DEPOSITORY,
    "zksync": _DEPOSITORY,
    "linea": _DEPOSITORY_ALT,
    "mantle": _DEPOSITORY_ALT,
}

# The only calls we will sign.
APPROVE_SELECTOR = "0x095ea7b3"  # approve(address spender, uint256 amount)
DEPOSIT_NATIVE_SELECTOR = "0x49290c1c"  # depositNative(address depositor, bytes32 id)
# depositErc20(address depositor, address token, uint256 amount, bytes32 id).
# The three-argument overload is deliberately not accepted: it pulls the whole
# standing allowance instead of a stated amount.
DEPOSIT_ERC20_SELECTOR = "0xe8017952"

_BYTES32_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
_HEX_DATA_RE = re.compile(r"^0x[0-9a-fA-F]*$")


@dataclass
class RelayStatus:
    """Status of a Relay intent, polled via GET /intents/status/v3."""

    request_id: str
    status: str  # PENDING, FILLED, FAILED, REFUNDED
    tx_hashes: List[str]  # destination-side (fill) hashes only
    raw: Dict[str, Any]
    in_tx_hashes: List[str] = field(default_factory=list)  # origin-side (deposit) hashes


@dataclass
class RelayQuote:
    """A quote from Relay's POST /quote/v2, with validated signable steps."""

    request_id: str
    from_chain: str
    to_chain: str
    from_token: str
    to_token: str
    from_amount: str
    to_amount: str
    to_amount_min: str
    from_amount_human: float
    to_amount_human: float
    gas_cost_usd: float
    relayer_fee_usd: float
    app_fee_usd: float
    total_cost_usd: float
    price_impact_pct: float
    estimated_fill_time: int  # seconds
    # Ordered txs: {step_id, to, data, value, chainId, gas}.
    steps: List[Dict[str, Any]] = field(default_factory=list)
    raw_quote: Dict[str, Any] = field(default_factory=dict)


class RelayError(Exception):
    """Exception for Relay API errors and rejected Relay responses."""

    def __init__(self, message: str, data: Optional[Dict] = None):
        super().__init__(message)
        self.data = data or {}


def _same_address(left: Any, right: Any) -> bool:
    """Compare addresses: hex ignores case, base58 (Solana) is case-sensitive."""
    a, b = str(left or ""), str(right or "")
    if not a or not b:
        return False
    if a[:2].lower() == "0x" and b[:2].lower() == "0x":
        return a.lower() == b.lower()
    return a == b


def _address_word(address: str) -> str:
    """ABI-encode an EVM address as a 32-byte word, without 0x."""
    return address[2:].lower().rjust(64, "0")


def validate_order_steps(
    steps: List[Dict[str, Any]],
    *,
    origin_chain: str,
    from_token_address: str,
    amount: int,
    sender: str,
) -> str:
    """Check every byte of a Relay step list before any of it may be signed.

    Allowed: at most ERC-20 `approve(depository, <= amount)` on the input token,
    then exactly one deposit of `amount` by `sender` into the pinned depository.
    Anything else (another target, another selector, extra bytes, extra native
    value, another chain, another depositor) raises RelayError. Relay also routes
    some long-tail tokens through its own router with nested calls; those cannot
    be checked this way and are refused too.

    Returns the order id (bytes32) carried by the deposit.
    """
    depository = RELAY_DEPOSITORIES.get(origin_chain.lower())
    chain = get_chain_by_name(origin_chain)
    if not depository or chain is None or chain.chain_type != ChainType.EVM:
        raise RelayError(f"{origin_chain} is not an allowed Relay origin chain")
    chain_id = int(chain.chain_id)
    if amount <= 0:
        raise RelayError("input amount must be positive")
    if not steps or steps[-1].get("step_id") != "deposit":
        raise RelayError("the last step must be the deposit")

    is_native = from_token_address.lower() == NATIVE_TOKEN_ADDRESS.lower()
    order_id = ""
    for index, step in enumerate(steps):
        step_id = step.get("step_id")
        to = str(step.get("to") or "").lower()
        data = str(step.get("data") or "").lower()
        try:
            value = int(step.get("value") or 0)
            step_chain_id = int(step.get("chainId") or 0)
        except (TypeError, ValueError):
            raise RelayError(f"step {step_id!r} has a non-numeric value or chainId")
        if not _HEX_DATA_RE.match(data):
            raise RelayError(f"step {step_id!r} calldata is not hex")
        if step_chain_id != chain_id:
            raise RelayError(f"step {step_id} targets chain {step_chain_id}, expected {chain_id}")
        selector, args = data[:10], data[10:]
        words = [args[i : i + 64] for i in range(0, len(args), 64)]

        if step_id == "approve":
            if is_native:
                raise RelayError("approve step on a native-token swap")
            if to != from_token_address.lower():
                raise RelayError(f"approve targets {to}, expected the input token")
            if value != 0:
                raise RelayError("approve step carries native value")
            if selector != APPROVE_SELECTOR or len(args) != 128:
                raise RelayError("approve step is not an ERC-20 approve call")
            if words[0] != _address_word(depository):
                raise RelayError("approve spender is not Relay's depository")
            if int(words[1], 16) > amount:
                raise RelayError(f"approve amount {int(words[1], 16)} exceeds input {amount}")
        elif step_id == "deposit":
            if index != len(steps) - 1:
                raise RelayError("more than one deposit step")
            if to != depository:
                raise RelayError(f"deposit target {to} is not Relay's depository")
            if is_native:
                if value != amount:
                    raise RelayError(f"deposit value {value} does not equal the input {amount}")
                if selector != DEPOSIT_NATIVE_SELECTOR or len(args) != 128:
                    raise RelayError("deposit step is not a depositNative call")
            else:
                if value != 0:
                    raise RelayError("deposit of an ERC-20 carries native value")
                if selector != DEPOSIT_ERC20_SELECTOR or len(args) != 256:
                    raise RelayError("deposit step is not a depositErc20 call")
                if words[1] != _address_word(from_token_address):
                    raise RelayError("deposit token is not the input token")
                if int(words[2], 16) != amount:
                    raise RelayError(
                        f"deposit amount {int(words[2], 16)} does not equal the input {amount}"
                    )
            if words[0] != _address_word(sender):
                raise RelayError("deposit is not credited to the signing wallet")
            order_id = "0x" + words[-1]
        else:
            raise RelayError(f"unexpected step {step_id!r}")
    return order_id


def _order_signature(payload: str) -> str:
    key = str(settings.encryption_key).encode()
    return hmac.new(key, b"relay-order-v1|" + payload.encode(), hashlib.sha256).hexdigest()


def seal_order(order: Dict[str, Any]) -> Dict[str, str]:
    """Serialize and sign a quoted order so execution can recognise it as ours.

    `SwapQuote.raw_quote` is supplied by the caller on the agent API path. The
    payload is signed as one opaque string, so it survives a JSON round trip
    through TypeScript without its large integers being rewritten.
    """
    payload = json.dumps(order, sort_keys=True, separators=(",", ":"))
    return {"order": payload, "order_sig": _order_signature(payload)}


def open_order(raw_quote: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Return the order in `raw_quote` if it carries our signature, else None."""
    payload, signature = raw_quote.get("order"), raw_quote.get("order_sig")
    if not isinstance(payload, str) or not isinstance(signature, str):
        return None
    if not hmac.compare_digest(signature.encode(), _order_signature(payload).encode()):
        return None
    return json.loads(payload)


class RelayAPI:
    """Client for Relay (relay.link) cross-chain intents."""

    def __init__(self):
        self.api_url = RELAY_API_URL

    def get_chain_id(self, chain: str) -> Optional[int]:
        """Resolve a chain name to its Relay chain id, for supported chains only."""
        chain_l = chain.lower()
        if chain_l == "solana":
            return SOLANA_RELAY_CHAIN_ID
        if chain_l not in RELAY_DEPOSITORIES:
            return None
        chain_cfg = get_chain_by_name(chain_l)
        return int(chain_cfg.chain_id) if chain_cfg else None

    def is_supported_route(self, from_chain: str, to_chain: str) -> bool:
        """Cross-chain, from an EVM chain with a pinned depository.

        Solana can only be a destination: a Solana-origin quote returns
        instructions the EVM executor cannot sign.
        """
        if from_chain.lower() == to_chain.lower():
            return False
        return from_chain.lower() in RELAY_DEPOSITORIES and self.get_chain_id(to_chain) is not None

    @staticmethod
    def _to_relay_currency(address: str, chain: str) -> str:
        if chain.lower() == "solana" and address == WRAPPED_SOL_MINT:
            return SOLANA_NATIVE_ADDRESS
        return address

    @staticmethod
    def _normalize_steps(raw_steps: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Normalize Relay's `steps[]` to a flat, ordered list of txs.

        Fails loudly on malformed steps and on `kind == "signature"` steps:
        an off-chain signature request is never signed by this integration.
        """
        steps: List[Dict[str, Any]] = []
        for step in raw_steps or []:
            step_id = step.get("id", "unknown")
            if step.get("kind") == "signature":
                raise RelayError(f"signature steps not supported (step id={step_id!r})")
            items = step.get("items") or []
            if not items:
                raise RelayError(f"Malformed Relay step (no items): {step}")
            for item in items:
                tx = item.get("data") or {}
                if not tx.get("to") or not tx.get("data"):
                    raise RelayError(f"Malformed transaction in Relay response: {tx}")
                gas = tx.get("gas")
                try:
                    value = int(tx.get("value", 0) or 0)
                    chain_id = int(tx.get("chainId", 0) or 0)
                    gas_int = int(gas) if gas not in (None, "") else None
                except (TypeError, ValueError) as e:
                    raise RelayError(f"Non-numeric field in Relay step {step_id!r}: {e}")
                steps.append(
                    {
                        "step_id": step_id,
                        "to": tx["to"],
                        "data": tx["data"],
                        "value": value,
                        "chainId": chain_id,
                        "gas": gas_int,
                    }
                )
        return steps

    def _parse_quote(
        self,
        data: Dict[str, Any],
        from_chain: str,
        to_chain: str,
        from_token: str,
        to_token: str,
    ) -> RelayQuote:
        fees = data.get("fees") or {}
        details = data.get("details") or {}
        currency_in = details.get("currencyIn") or {}
        currency_out = details.get("currencyOut") or {}

        def _usd(fee_key: str) -> float:
            try:
                return float((fees.get(fee_key) or {}).get("amountUsd", 0) or 0)
            except (TypeError, ValueError):
                return 0.0

        try:
            price_impact_pct = float((details.get("totalImpact") or {}).get("percent", 0) or 0)
        except (TypeError, ValueError):
            price_impact_pct = 0.0

        request_id = str(data.get("requestId") or "")
        if not _BYTES32_RE.match(request_id):
            # Without it the fill or refund could never be tracked.
            raise RelayError(f"Relay quote has no usable requestId: {request_id!r}")

        # The guaranteed minimum is a money-path field: require it, never
        # substitute the expected amount for it.
        try:
            minimum_amount = int(currency_out.get("minimumAmount"))
            to_amount = int(currency_out.get("amount"))
        except (TypeError, ValueError):
            raise RelayError("Relay quote has no numeric currencyOut amount and minimumAmount")
        if not 0 < minimum_amount <= to_amount:
            raise RelayError(f"Relay quote minimumAmount {minimum_amount} is out of range")

        gas_cost_usd = _usd("gas")
        return RelayQuote(
            request_id=request_id,
            from_chain=from_chain,
            to_chain=to_chain,
            from_token=from_token,
            to_token=to_token,
            from_amount=str(currency_in.get("amount", "0")),
            to_amount=str(to_amount),
            to_amount_min=str(minimum_amount),
            from_amount_human=float(currency_in.get("amountFormatted", 0) or 0),
            to_amount_human=float(currency_out.get("amountFormatted", 0) or 0),
            gas_cost_usd=gas_cost_usd,
            relayer_fee_usd=_usd("relayer"),
            app_fee_usd=_usd("app"),
            # Relay's currencyOut is ALREADY net of relayer + app fees (checked on
            # a captured quote: 25.0 - 0.02539 - 0.075 = 24.89961). Only origin gas
            # is an extra cost, so the fees are never deducted a second time.
            total_cost_usd=gas_cost_usd,
            price_impact_pct=price_impact_pct,
            estimated_fill_time=int(details.get("timeEstimate", 0) or 0),
            steps=self._normalize_steps(data.get("steps") or []),
            raw_quote=data,
        )

    @staticmethod
    def _assert_matches_request(quote: RelayQuote, body: Dict[str, Any]) -> None:
        """Refuse a response that is not the swap we asked for.

        The deposit calldata only carries an order id, so the recipient of the
        payout is not visible in it. It is checked here instead, on the order
        that Relay says the id stands for.
        """
        data = quote.raw_quote
        details = data.get("details") or {}
        sender, recipient = body["user"], body["recipient"]
        if not _same_address(details.get("sender"), sender):
            raise RelayError("Relay quote is for a different sender")
        if not _same_address(details.get("recipient"), recipient):
            raise RelayError("Relay quote pays a different recipient")
        if quote.from_amount != body["amount"]:
            raise RelayError(
                f"Relay quote sells {quote.from_amount}, but {body['amount']} was requested"
            )
        for side, chain_key, currency_key in (
            ("currencyIn", "originChainId", "originCurrency"),
            ("currencyOut", "destinationChainId", "destinationCurrency"),
        ):
            currency = (details.get(side) or {}).get("currency") or {}
            if str(currency.get("chainId")) != str(body[chain_key]) or not _same_address(
                currency.get("address"), body[currency_key]
            ):
                raise RelayError(f"Relay quote {side} is not the requested token")

        order_id = validate_order_steps(
            quote.steps,
            origin_chain=quote.from_chain,
            from_token_address=quote.from_token,
            amount=int(body["amount"]),
            sender=sender,
        )

        protocol = (data.get("protocol") or {}).get("v2") or {}
        order = protocol.get("orderData") or {}
        output = order.get("output") or {}
        payments = output.get("payments") or []
        if str(protocol.get("orderId") or "").lower() != order_id:
            raise RelayError("Relay deposit does not carry the quoted order id")
        if len(payments) != 1 or output.get("calls"):
            raise RelayError("Relay order does more than one plain payout")
        if not _same_address(payments[0].get("recipient"), recipient):
            raise RelayError("Relay order pays a different recipient")
        if not _same_address(payments[0].get("currency"), body["destinationCurrency"]):
            raise RelayError("Relay order pays a different token")
        if str(payments[0].get("minimumAmount")) != quote.to_amount_min:
            raise RelayError("Relay order minimum differs from the quoted minimum")
        refunds = [r for i in order.get("inputs") or [] for r in i.get("refunds") or []]
        if not refunds or not all(
            _same_address(r.get("recipient"), sender)
            or _same_address(r.get("recipient"), recipient)
            for r in refunds
        ):
            raise RelayError("Relay order refunds to an address that is not the user's")

    async def get_quote(
        self,
        from_chain: str,
        to_chain: str,
        from_token_address: str,
        to_token_address: str,
        amount_raw: str,
        from_address: str,
        to_address: Optional[str] = None,
        slippage_bps: Optional[int] = None,
        app_fee_bps: Optional[int] = None,
    ) -> RelayQuote:
        """Get a validated quote from Relay's POST /quote/v2.

        Args:
            from_chain / to_chain: chain names (our config's chain names).
            from_token_address / to_token_address: on-chain token addresses
                (native = 0x000...000 on EVM).
            amount_raw: input amount in smallest units (string).
            from_address: signing wallet; also the refund address.
            to_address: recipient (defaults to sender).
            slippage_bps: optional slippage tolerance in bps.
            app_fee_bps: our platform fee, taken by Relay inside the order.
                Dropped when no fee recipient is configured.
        """
        if not self.is_supported_route(from_chain, to_chain):
            raise RelayError(f"Relay does not support route {from_chain} -> {to_chain}")

        body: Dict[str, Any] = {
            "user": from_address,
            "originChainId": self.get_chain_id(from_chain),
            "destinationChainId": self.get_chain_id(to_chain),
            "originCurrency": from_token_address,
            "destinationCurrency": self._to_relay_currency(to_token_address, to_chain),
            "amount": str(amount_raw),
            "tradeType": "EXACT_INPUT",
            "recipient": to_address or from_address,
            "refundTo": from_address,
        }
        if slippage_bps is not None:
            body["slippageTolerance"] = str(int(slippage_bps))

        headers: Dict[str, str] = {}
        if settings.relay_api_key:
            headers["x-api-key"] = settings.relay_api_key
            body["referrer"] = "suwappu"

        fee_recipient = self.fee_recipient()
        if fee_recipient and app_fee_bps and int(app_fee_bps) > 0:
            body["appFees"] = [{"recipient": fee_recipient, "fee": str(int(app_fee_bps))}]

        await api_limiter.wait_and_acquire("relay")
        session = await get_session()
        async with session.post(f"{self.api_url}/quote/v2", json=body, headers=headers) as response:
            if response.status != 200:
                error_text = await response.text()
                raise RelayError(f"Relay quote error ({response.status}): {error_text[:300]}")
            data = await response.json()

        quote = self._parse_quote(data, from_chain, to_chain, from_token_address, to_token_address)
        self._assert_matches_request(quote, body)
        return quote

    @staticmethod
    def fee_recipient() -> Optional[str]:
        """Address that accrues our fee on Relay orders, if fees are live."""
        return settings.relay_app_fee_recipient or settings.fee_collector_address or None

    async def get_status(self, request_id: str) -> RelayStatus:
        """Poll GET /intents/status/v3?requestId=... for an intent's fill status.

        Only Relay's explicit success / failure / refund are terminal. Every
        other status, including one we have never seen, is PENDING.
        """
        headers = {"x-api-key": settings.relay_api_key} if settings.relay_api_key else {}
        await api_limiter.wait_and_acquire("relay")
        session = await get_session()
        async with session.get(
            f"{self.api_url}/intents/status/v3",
            params={"requestId": request_id},
            headers=headers,
        ) as response:
            if response.status != 200:
                raise RelayError(f"Relay status error ({response.status})")
            data = await response.json()

        status = {"success": "FILLED", "failure": "FAILED", "refund": "REFUNDED"}.get(
            str(data.get("status") or "").lower(), "PENDING"
        )
        return RelayStatus(
            request_id=request_id,
            status=status,
            # Never let an origin (deposit) hash stand in for the destination fill.
            tx_hashes=list(data.get("txHashes") or []),
            raw=data,
            in_tx_hashes=list(data.get("inTxHashes") or []),
        )


# Global instance
relay_api = RelayAPI()
