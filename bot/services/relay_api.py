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

API notes (docs.relay.link):
- `POST /quote/v3` for quotes, `GET /intents/status/v3?requestId=` for fills,
  `GET /chains` for the names that orders use for chains.
- Every v3 quote needs an API key, so without RELAY_API_KEY the provider stays
  off even when RELAY_ENABLED is true.
- `includeProtocolData` returns the order behind the deposit's order id. The id
  is recomputed from it, so the terms checked here are the ones the id commits to.
- App fees are part of the order: `currencyOut` is already net of them.
"""

import hashlib
import hmac
import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

import base58
from eth_account.messages import encode_typed_data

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

# EIP-712 types of a Relay "v1" order. The order id is hashStruct(order), with no
# domain. Source: getOrderId in @relay-protocol/settlement-sdk, the package that
# Relay's input validation guide names for this check.
_ORDER_TYPES = {
    name: [{"name": field_name, "type": field_type} for field_name, field_type in fields]
    for name, fields in {
        "Order": [
            ("version", "string"),
            ("solverChainId", "string"),
            ("solver", "address"),
            ("salt", "uint256"),
            ("inputs", "Input[]"),
            ("output", "Output"),
            ("fees", "Fee[]"),
        ],
        "Input": [("payment", "InputPayment"), ("refunds", "InputRefund[]")],
        "InputPayment": [
            ("chainId", "string"),
            ("currency", "bytes"),
            ("amount", "uint256"),
            ("weight", "uint256"),
        ],
        "InputRefund": [
            ("chainId", "string"),
            ("recipient", "bytes"),
            ("currency", "bytes"),
            ("minimumAmount", "uint256"),
            ("deadline", "uint32"),
            ("extraData", "bytes"),
        ],
        "Output": [
            ("chainId", "string"),
            ("payments", "OutputPayment[]"),
            ("deadline", "uint32"),
            ("calls", "bytes[]"),
            ("extraData", "bytes"),
        ],
        "OutputPayment": [
            ("recipient", "bytes"),
            ("currency", "bytes"),
            ("minimumAmount", "uint256"),
            ("expectedAmount", "uint256"),
        ],
        "Fee": [
            ("recipientChainId", "string"),
            ("recipient", "bytes"),
            ("currencyChainId", "string"),
            ("currency", "bytes"),
            ("amount", "uint256"),
        ],
    }.items()
}

# An order must stay fillable for at least this long after we quote it: up to 90
# seconds until the user confirms, two approvals of up to 120 seconds each, and
# the deposit itself.
MIN_ORDER_LIFETIME_SEC = 600

# How long the chain names from GET /chains are reused.
CHAINS_TTL_SEC = 3600


@dataclass
class RelayStatus:
    """Status of a Relay intent, polled via GET /intents/status/v3."""

    request_id: str
    status: str  # PENDING, FILLED, FAILED, REFUNDED
    tx_hashes: List[str]  # destination-side (fill) hashes only
    raw: Dict[str, Any]
    in_tx_hashes: List[str] = field(default_factory=list)  # origin-side (deposit) hashes
    # Relay's reason why a failed fill gets no automatic refund. Only with it is
    # FAILED final; without it Relay may still retry the fill or refund.
    refund_fail_reason: Optional[str] = None


@dataclass
class RelayQuote:
    """A quote from Relay's POST /quote/v3, with validated signable steps."""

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
    gas_cost_known: bool  # False when Relay could not price the origin gas
    relayer_fee_usd: float  # Relay's own costs and fees, without our app fee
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


def _uint(value: Any, bits: int = 256) -> int:
    """An unsigned integer sent as a number, a decimal string or 0x hex."""
    number = int(value, 0) if isinstance(value, str) else value
    if isinstance(number, bool) or not isinstance(number, int) or not 0 <= number < 2**bits:
        raise ValueError(f"not a uint{bits}: {value!r}")
    return number


def _hex_bytes(value: str) -> bytes:
    if not _HEX_DATA_RE.match(value):
        raise ValueError(f"not 0x hex: {value!r}")
    return bytes.fromhex(value[2:])


def compute_order_id(order: Dict[str, Any], vm_types: Dict[str, str]) -> str:
    """Recompute the id of a Relay "v1" order from its `orderData`.

    `vm_types` maps the chain names used inside orders to Relay's vmType, which
    decides how an address is encoded. Raises RelayError for anything that cannot
    be encoded exactly, including another order version or another kind of chain.
    """

    def addr(address: str, chain: str) -> bytes:
        vm_type = vm_types[chain]
        if vm_type == "evm":
            raw, size = _hex_bytes(address), 20
        elif vm_type == "svm":
            raw, size = base58.b58decode(address), 32
        else:
            raise ValueError(f"unsupported chain type {vm_type!r}")
        if len(raw) != size:
            raise ValueError(f"bad address length on {chain}")
        return raw

    try:
        if order["version"] != "v1":
            raise ValueError(f"unsupported order version {order['version']!r}")
        output = order["output"]
        message = {
            "version": order["version"],
            "solverChainId": order["solverChainId"],
            "solver": order["solver"],
            "salt": _uint(order["salt"]),
            "inputs": [
                {
                    "payment": {
                        "chainId": item["payment"]["chainId"],
                        "currency": addr(item["payment"]["currency"], item["payment"]["chainId"]),
                        "amount": _uint(item["payment"]["amount"]),
                        "weight": _uint(item["payment"]["weight"]),
                    },
                    "refunds": [
                        {
                            "chainId": refund["chainId"],
                            "recipient": addr(refund["recipient"], refund["chainId"]),
                            "currency": addr(refund["currency"], refund["chainId"]),
                            "minimumAmount": _uint(refund["minimumAmount"]),
                            "deadline": _uint(refund["deadline"], 32),
                            "extraData": _hex_bytes(refund["extraData"]),
                        }
                        for refund in item["refunds"]
                    ],
                }
                for item in order["inputs"]
            ],
            "output": {
                "chainId": output["chainId"],
                "payments": [
                    {
                        "recipient": addr(payment["recipient"], output["chainId"]),
                        "currency": addr(payment["currency"], output["chainId"]),
                        "minimumAmount": _uint(payment["minimumAmount"]),
                        "expectedAmount": _uint(payment["expectedAmount"]),
                    }
                    for payment in output["payments"]
                ],
                "deadline": _uint(output["deadline"], 32),
                "calls": [_hex_bytes(call) for call in output["calls"]],
                "extraData": _hex_bytes(output["extraData"]),
            },
            "fees": [
                {
                    "recipientChainId": fee["recipientChainId"],
                    "recipient": addr(fee["recipient"], fee["recipientChainId"]),
                    "currencyChainId": fee["currencyChainId"],
                    "currency": addr(fee["currency"], fee["currencyChainId"]),
                    "amount": _uint(fee["amount"]),
                }
                for fee in order["fees"]
            ],
        }
        # `.body` of the signable message is hashStruct(message), without a domain.
        signable = encode_typed_data(
            domain_data={}, message_types=_ORDER_TYPES, message_data=message
        )
        return "0x" + signable.body.hex()
    except Exception as exc:
        raise RelayError(f"Relay order cannot be verified: {type(exc).__name__}: {exc}") from exc


def relay_ready() -> bool:
    """True when Relay may quote and execute: switched on AND an API key is set."""
    return bool(settings.relay_enabled and (settings.relay_api_key or "").strip())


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
        self._chains: Dict[int, Dict[str, str]] = {}
        self._chains_at = 0.0

    @staticmethod
    def _headers() -> Dict[str, str]:
        key = (settings.relay_api_key or "").strip()
        return {"x-api-key": key} if key else {}

    async def _get_chains(self) -> Dict[int, Dict[str, str]]:
        """Relay chain id -> {name, vm_type, depository}, from GET /chains.

        Orders name chains with Relay's own strings ("base"), not with chain ids.
        This answer is used only to read those names. The depository in it must
        equal the pinned one, and it never decides what may be signed.
        """
        if self._chains and time.monotonic() - self._chains_at < CHAINS_TTL_SEC:
            return self._chains
        await api_limiter.wait_and_acquire("relay_chains")
        session = await get_session()
        async with session.get(f"{self.api_url}/chains", headers=self._headers()) as response:
            if response.status != 200:
                raise RelayError(f"Relay chains error ({response.status})")
            data = await response.json()

        chains: Dict[int, Dict[str, str]] = {}
        for chain in data.get("chains") or []:
            protocol = (chain.get("protocol") or {}).get("v2") or {}
            if protocol.get("chainId"):
                chains[int(chain["id"])] = {
                    "name": str(protocol["chainId"]),
                    "vm_type": str(chain.get("vmType") or ""),
                    "depository": str(protocol.get("depository") or ""),
                }
        if not chains:
            raise RelayError("Relay returned no usable chain list")
        self._chains, self._chains_at = chains, time.monotonic()
        return chains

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
        """Normalize Relay's `steps[]` to an ordered list of txs.

        Fails loudly on malformed steps and on `kind == "signature"` steps:
        an off-chain signature request is never signed by this integration.
        """
        steps: List[Dict[str, Any]] = []
        for step in raw_steps or []:
            step_id = step.get("id", "unknown")
            if step.get("kind") == "signature":
                raise RelayError(f"signature steps not supported (step id={step_id!r})")
            tx = step.get("data") or {}
            if not isinstance(tx, dict) or not tx.get("to") or not tx.get("data"):
                raise RelayError(f"Malformed transaction in Relay step {step_id!r}")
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

        def _cost_usd(*keys: str) -> float:
            """Sum of fee components as a positive cost. v3 signs costs negative."""
            try:
                total = sum(float((fees.get(key) or {}).get("usd") or 0) for key in keys)
            except (TypeError, ValueError):
                return 0.0
            return max(0.0, -total)

        # null means that Relay has no price for the gas, not that gas is free.
        try:
            gas_usd = float((data.get("originGas") or {}).get("amountUsd"))
        except (TypeError, ValueError):
            gas_usd = None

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

        gas_cost_usd = gas_usd or 0.0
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
            gas_cost_known=gas_usd is not None,
            relayer_fee_usd=_cost_usd("execution", "swap", "platform"),
            app_fee_usd=_cost_usd("app"),
            # Relay's currencyOut is ALREADY net of its own and the app fees (checked on
            # a captured quote: 25.0 - 0.02539 - 0.075 = 24.89961). Only origin gas
            # is an extra cost, so the fees are never deducted a second time.
            total_cost_usd=gas_cost_usd,
            price_impact_pct=price_impact_pct,
            estimated_fill_time=int(details.get("timeEstimate", 0) or 0),
            steps=self._normalize_steps(data.get("steps") or []),
            raw_quote=data,
        )

    @staticmethod
    def _assert_matches_request(
        quote: RelayQuote, body: Dict[str, Any], chains: Dict[int, Dict[str, str]]
    ) -> None:
        """Refuse a response that is not the swap we asked for.

        The deposit calldata only carries an order id, so the terms of the payout
        are not visible in it. They are checked here on the order itself, after
        recomputing the id from that order.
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

        # The quoted minimum may not give away more than the slippage we asked for.
        # One raw unit of the output token is allowed for rounding.
        if "slippageTolerance" in body:
            keep_bps = 10_000 - int(body["slippageTolerance"])
            floor = int(quote.to_amount) * keep_bps // 10_000 - 1
            if int(quote.to_amount_min) < floor:
                raise RelayError(
                    f"Relay quote minimum {quote.to_amount_min} is below the requested "
                    f"slippage of {body['slippageTolerance']} bps"
                )

        order_id = validate_order_steps(
            quote.steps,
            origin_chain=quote.from_chain,
            from_token_address=quote.from_token,
            amount=int(body["amount"]),
            sender=sender,
        )

        origin, destination = (
            chains.get(int(body[key])) for key in ("originChainId", "destinationChainId")
        )
        if not origin or not destination:
            raise RelayError("Relay does not list one of the chains of this swap")
        names = [c["name"] for c in chains.values()]
        if names.count(origin["name"]) != 1 or names.count(destination["name"]) != 1:
            raise RelayError("Relay uses one chain name for two chains")
        if origin["depository"].lower() != RELAY_DEPOSITORIES[quote.from_chain.lower()]:
            raise RelayError(f"Relay lists another depository for {quote.from_chain}")

        protocol = (data.get("protocol") or {}).get("v2") or {}
        order = protocol.get("orderData") or {}
        computed_id = compute_order_id(order, {c["name"]: c["vm_type"] for c in chains.values()})
        if computed_id != order_id or str(protocol.get("orderId") or "").lower() != order_id:
            raise RelayError("Relay deposit does not carry the id of the quoted order")

        # compute_order_id has read every field used below, so they all exist.
        inputs, output = order["inputs"], order["output"]
        if len(inputs) != 1:
            raise RelayError("Relay order takes more than one input")
        payment = inputs[0]["payment"]
        if payment["chainId"] != origin["name"] or not _same_address(
            payment["currency"], body["originCurrency"]
        ):
            raise RelayError("Relay order takes a different input token")
        if _uint(payment["amount"]) != int(body["amount"]):
            raise RelayError("Relay order takes a different input amount")

        if output["chainId"] != destination["name"]:
            raise RelayError(f"Relay order pays out on {output['chainId']!r}")
        payments = output["payments"]
        if len(payments) != 1 or output["calls"]:
            raise RelayError("Relay order does more than one plain payout")
        if not _same_address(payments[0]["recipient"], recipient):
            raise RelayError("Relay order pays a different recipient")
        if not _same_address(payments[0]["currency"], body["destinationCurrency"]):
            raise RelayError("Relay order pays a different token")
        if _uint(payments[0]["minimumAmount"]) != int(quote.to_amount_min):
            raise RelayError("Relay order minimum differs from the quoted minimum")
        if _uint(output["deadline"]) < time.time() + MIN_ORDER_LIFETIME_SEC:
            raise RelayError("Relay order expires too soon")

        refunds = inputs[0]["refunds"]
        if not refunds or not all(
            _same_address(r["recipient"], sender) or _same_address(r["recipient"], recipient)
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
        """Get a validated quote from Relay's POST /quote/v3.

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
        if not relay_ready():
            raise RelayError("Relay is off: it needs RELAY_ENABLED=true and RELAY_API_KEY")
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
            "referrer": "suwappu",
            # Returns the order behind the deposit's order id, so it can be checked.
            "includeProtocolData": True,
        }
        if slippage_bps is not None:
            body["slippageTolerance"] = str(int(slippage_bps))

        fee_recipient = self.fee_recipient()
        if fee_recipient and app_fee_bps and int(app_fee_bps) > 0:
            body["appFees"] = [{"recipient": fee_recipient, "fee": str(int(app_fee_bps))}]

        chains = await self._get_chains()
        await api_limiter.wait_and_acquire("relay")
        session = await get_session()
        async with session.post(
            f"{self.api_url}/quote/v3", json=body, headers=self._headers()
        ) as response:
            if response.status != 200:
                error_text = await response.text()
                raise RelayError(f"Relay quote error ({response.status}): {error_text[:300]}")
            data = await response.json()

        quote = self._parse_quote(data, from_chain, to_chain, from_token_address, to_token_address)
        self._assert_matches_request(quote, body, chains)
        return quote

    @staticmethod
    def fee_recipient() -> Optional[str]:
        """Address that accrues our fee on Relay orders, if fees are live."""
        return settings.relay_app_fee_recipient or settings.fee_collector_address or None

    async def get_status(self, request_id: str) -> RelayStatus:
        """Poll GET /intents/status/v3?requestId=... for an intent's fill status.

        Only success and refund are final. A failure can still turn into a retry
        or a refund, unless refund_fail_reason is set. Every other status,
        including one we have never seen, is PENDING.
        """
        await api_limiter.wait_and_acquire("relay_status")
        session = await get_session()
        async with session.get(
            f"{self.api_url}/intents/status/v3",
            params={"requestId": request_id},
            headers=self._headers(),
        ) as response:
            if response.status != 200:
                raise RelayError(f"Relay status error ({response.status})")
            data = await response.json()

        status = {"success": "FILLED", "failure": "FAILED", "refund": "REFUNDED"}.get(
            str(data.get("status") or "").lower(), "PENDING"
        )
        # "N/A" is how Relay spells "no refund failure has occurred".
        refund_fail_reason = str(data.get("refundFailReason") or "").strip()
        return RelayStatus(
            request_id=request_id,
            status=status,
            # Never let an origin (deposit) hash stand in for the destination fill.
            tx_hashes=list(data.get("txHashes") or []),
            raw=data,
            in_tx_hashes=list(data.get("inTxHashes") or []),
            refund_fail_reason=refund_fail_reason if refund_fail_reason != "N/A" else None,
        )


# Global instance
relay_api = RelayAPI()
