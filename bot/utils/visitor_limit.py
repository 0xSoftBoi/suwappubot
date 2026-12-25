"""Per-visitor limits for public HTTP routes that sit behind Cloudflare and Railway."""

import ipaddress
from typing import Dict, Optional, Tuple

from fastapi import HTTPException, Request

from bot.utils.rate_limiter import RateLimitExceeded, UserRateLimiter

# The TCP peer is a proxy that carries many visitors, so it gets a much larger
# allowance. It is only a backstop against a caller who skips Cloudflare and
# sends a new CF-Connecting-IP with every request.
_NETWORK_MULTIPLE = 20

_limiters: Dict[str, Tuple[UserRateLimiter, UserRateLimiter]] = {}


def visitor_ip(request: Request) -> str:
    """The visitor's address, or the TCP peer when Cloudflare did not name one.

    ``CF-Connecting-IP`` is set by Cloudflare and copied by our edge Worker and
    the terminal's nginx. X-Forwarded-For is not used: in production its last
    entries are proxy addresses. The header can be forged by calling the Railway
    host directly, so never use this for authorization.
    """
    peer = request.client.host if request.client else "unknown"
    try:
        return str(ipaddress.ip_address(request.headers.get("cf-connecting-ip", "").strip()))
    except ValueError:
        return peer


def _visitor_key(address: str) -> str:
    """What one visitor's requests are counted under.

    An IPv6 customer is normally handed a whole /64 and can use any address in it,
    so all of a /64 counts as one visitor.
    """
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return address
    if ip.version == 4:
        return str(ip)
    if ip.ipv4_mapped:
        return str(ip.ipv4_mapped)
    return f"{ipaddress.IPv6Address(int(ip) >> 64 << 64)}/64"


async def limit_visitor(
    scope: str,
    request: Request,
    max_requests: int,
    window_seconds: int = 60,
    network_max: Optional[int] = None,
) -> None:
    """Raise 429 when this visitor, or the network they came through, is over the limit.

    Pass a small ``network_max`` for a route whose every call costs something, such as
    sending an email. Otherwise the network gets 20 times one visitor's allowance.
    """
    pair = _limiters.get(scope)
    if pair is None:
        pair = _limiters[scope] = (
            UserRateLimiter(max_requests, window_seconds),
            UserRateLimiter(network_max or max_requests * _NETWORK_MULTIPLE, window_seconds),
        )
    per_visitor, per_network = pair
    try:
        # Visitor first: a request it refuses must not use up the shared allowance.
        await per_visitor.check(_visitor_key(visitor_ip(request)))
        await per_network.check(request.client.host if request.client else "unknown")
    except RateLimitExceeded as e:
        raise HTTPException(
            status_code=429,
            detail="Rate limit exceeded, try again shortly",
            headers={"Retry-After": str(max(1, int(getattr(e, "retry_after", 60))))},
        )
