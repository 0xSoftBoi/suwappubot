"""OFAC sanctions address loading for the compliance gate.

The bundled default blocklist is **empty by design** — see
``_SEED_OFAC_ADDRESSES`` below. It previously shipped 15 Tornado Cash
addresses that OFAC delisted on 2025-03-21, which meant the gate blocked
unsanctioned addresses while missing every currently-designated one.

Coverage comes from:

  - ``sdn_feed.py``: the live OFAC SDN digital-currency lists, refreshed on a
    timer (``COMPLIANCE_SDN_FEED_ENABLED``). The intended production source.
  - ``chainalysis_oracle.py``: the free on-chain oracle, per EVM recipient.
  - ``COMPLIANCE_OFAC_LIST_PATH`` (newline-delimited file, static) and
    ``COMPLIANCE_BLOCKLIST`` (settings CSV), merged on top.

# TODO(compliance): there is no screening on bulk_pay transfers or CCTP bridge
# legs. Those two surfaces can move funds unscreened. (SwapEngine.execute_swap,
# the withdrawal path in hot_wallet.py and P2P escrow release/refund, which
# settles via hot_wallet.py's send_token, are all screened.)

Address-shape helpers live here (rather than duplicated per-caller) so the
list loader and ``AddressComplianceService`` always agree on what counts as
a "screenable" address and how it canonicalizes to a blocklist key.

All EVM addresses are stored lowercased for O(1) membership checks. TRON
addresses (base58check ``T…`` or hex ``41…``/``0x41…``) are canonicalized to
their 21-byte hex form so every equivalent representation keys the same way.
"""

from __future__ import annotations

import logging
from typing import Iterable, List, Optional, Set

import base58

logger = logging.getLogger(__name__)


# Deliberately EMPTY. This used to carry 15 Tornado Cash addresses that OFAC
# removed from the SDN list on 2025-03-21
# (https://ofac.treasury.gov/recent-actions/20250321), so the gate refused
# addresses that are not sanctioned while missing every one that is. A list
# hardcoded in git goes stale silently; the current sources are in the module
# docstring. Do not add addresses here.
_SEED_OFAC_ADDRESSES: tuple[str, ...] = ()


def seed_ofac_addresses() -> Set[str]:
    """Return the bundled seed set of sanctioned addresses (lowercased)."""
    return set(_SEED_OFAC_ADDRESSES)


# --- address-shape helpers (shared by the loader and AddressComplianceService) --


def _is_evm_address(value: Optional[str]) -> bool:
    """True for a plausible 0x-prefixed 20-byte hex address."""
    if not value or not isinstance(value, str):
        return False
    v = value.strip().lower()
    if not v.startswith("0x") or len(v) != 42:
        return False
    try:
        int(v, 16)
    except ValueError:
        return False
    return True


# TRON base58check addresses: leading 'T', 34 chars, Bitcoin base58 alphabet
# (no 0/O/I/l). Unlike EVM hex these are CASE-SENSITIVE.
_TRON_B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

# Solana base58 addresses: no distinguishing prefix, 32-44 chars, and decode
# to exactly 32 raw bytes (an ed25519 public key).
_SOLANA_B58_ALPHABET = _TRON_B58_ALPHABET


def _is_tron_address(value: Optional[str]) -> bool:
    """True for a TRON address, base58check (``T…``, 34 chars) or hex

    (``41…``/``0x41…``, 21 bytes). The base58check branch decodes+validates
    the checksum (an invalid-checksum lookalike is rejected here, not just at
    canonicalization time) so ``_is_tron_address`` and "can be canonicalized"
    always agree.
    """
    if not value or not isinstance(value, str):
        return False
    v = value.strip()
    if len(v) == 34 and v.startswith("T"):
        if not all(c in _TRON_B58_ALPHABET for c in v):
            return False
        try:
            decoded = base58.b58decode_check(v)
        except Exception:
            return False
        return len(decoded) == 21 and decoded[0] == 0x41
    hx = v[2:] if v.lower().startswith("0x") else v
    if len(hx) == 42 and hx.lower().startswith("41"):
        try:
            int(hx, 16)
        except ValueError:
            return False
        return True
    return False


def _is_solana_address(value: Optional[str]) -> bool:
    """True for a plausible Solana base58 address (32-byte ed25519 pubkey).

    32-44 char base58 string that decodes to exactly 32 raw bytes. Checked
    after TRON so a TRON base58check string (25 decoded bytes: 21 payload +
    4 checksum) never gets mis-classified as Solana.
    """
    if not value or not isinstance(value, str):
        return False
    v = value.strip()
    if not (32 <= len(v) <= 44):
        return False
    if not all(c in _SOLANA_B58_ALPHABET for c in v):
        return False
    try:
        decoded = base58.b58decode(v)
    except Exception:
        return False
    return len(decoded) == 32


def _is_screenable_address(value: Optional[str]) -> bool:
    """True for any address family this service can screen (EVM, TRON, Solana)."""
    return _is_evm_address(value) or _is_tron_address(value) or _is_solana_address(value)


def _tron_canonical(value: str) -> Optional[str]:
    """Canonicalize a TRON address (base58check or hex) to 21-byte lowercase
    hex with no ``0x`` prefix (e.g. ``41a614...ded13c``).

    Returns ``None`` if ``value`` isn't a valid TRON address in either form.
    Callers should already have shape-checked with ``_is_tron_address``; this
    performs the actual decode. No checksum algorithm is added beyond what
    ``base58.b58decode_check`` already verifies — this is exact-match
    canonicalization, not authenticity verification.
    """
    v = (value or "").strip()
    if len(v) == 34 and v.startswith("T"):
        try:
            decoded = base58.b58decode_check(v)
        except Exception:
            return None
        if len(decoded) != 21 or decoded[0] != 0x41:
            return None
        return decoded.hex()
    hx = v[2:] if v.lower().startswith("0x") else v
    hx = hx.lower()
    if len(hx) != 42 or not hx.startswith("41"):
        return None
    try:
        bytes.fromhex(hx)
    except ValueError:
        return None
    return hx


def _normalize(addr: str) -> Optional[str]:
    """Canonical blocklist key for an address, or ``None`` if unparseable.

    EVM hex is case-insensitive so it is lowercased. TRON (base58check or
    hex) is decoded to its canonical 21-byte hex form so every equivalent
    representation (``T…`` / ``41…`` / ``0x41…``) keys identically — see
    ``_tron_canonical``. Solana base58 has no case-folding convention (unlike
    EVM hex it is not case-insensitive), so a validated 32-byte-pubkey
    address is stored verbatim, exact-match only — same rule
    ``compliance_service._normalize_address`` uses for Solana. Must stay in
    step with that function.
    """
    v = (addr or "").strip()
    if _is_evm_address(v):
        return v.lower()
    if _is_tron_address(v):
        return _tron_canonical(v)
    if _is_solana_address(v):
        return v
    return None


class OfacList:
    """Owns (re)loading the sanctioned-address set and tracks whether the
    last reload *degraded* — i.e. an operator-configured ``extra_path`` was
    set but failed to load or parse.

    ``degraded`` exists so ``compliance_service`` can fail closed on it in
    ENFORCE mode: if the operator's supplemental sanctions file was
    configured but didn't actually load, the resulting address set silently
    understates what should be blocked, and ENFORCE must not present that as
    a clean screen. A degraded load still falls back to the seed set so
    MONITOR/DISABLED keep working — only ENFORCE treats "list didn't load"
    as its own block reason (see ``compliance_service.screen``).
    """

    def __init__(self) -> None:
        self.addresses: Set[str] = seed_ofac_addresses()
        self.degraded: bool = False

    def reload(self, extra_path: Optional[str] = None) -> Set[str]:
        """Build the full sanctioned-address set: seed + optional file.

        Args:
            extra_path: Path to a newline-delimited file of addresses (``#``
                and blank lines ignored). A missing/unreadable/unparseable
                file never crashes the swap/withdraw path or blocks boot —
                it falls back to the seed list — but it does mark
                ``self.degraded = True`` so ENFORCE can fail closed on it.

        Returns:
            Canonicalized set of sanctioned addresses (EVM lowercased, TRON
            keyed on 21-byte hex, Solana verbatim).
        """
        addresses = seed_ofac_addresses()
        degraded = False

        if extra_path:
            try:
                with open(extra_path, "r", encoding="utf-8") as fh:
                    loaded = _parse_address_lines(fh)
                addresses.update(loaded)
                logger.info(
                    "Loaded %d sanctioned address(es) from %s (total %d)",
                    len(loaded),
                    extra_path,
                    len(addresses),
                )
            except FileNotFoundError:
                logger.error(
                    "OFAC list path configured but not found — degraded, using seed only: %s",
                    extra_path,
                )
                degraded = True
            except Exception as exc:
                # Broad on purpose: a malformed/unreadable/permission-denied
                # list file must never brick boot — fall back to the seed
                # list and keep going. It IS a degraded load though, so
                # ENFORCE (via compliance_service) can fail closed on it.
                logger.error(
                    "Could not read/parse OFAC list %s: %s — degraded, using seed only",
                    extra_path,
                    exc,
                )
                degraded = True

        self.addresses = addresses
        self.degraded = degraded
        return addresses


# Module-level default instance — mirrors the ``compliance_service`` singleton
# pattern. ``compliance_service.AddressComplianceService`` reads
# ``ofac_list.degraded`` after each ``reload()`` to know whether it can trust
# the loaded list.
ofac_list = OfacList()


def load_ofac_addresses(extra_path: str | None = None) -> Set[str]:
    """Backward-compatible functional wrapper around the ``ofac_list``
    singleton. Returns just the address set; callers that need degraded
    status should read ``ofac_list.degraded`` after calling this (or use
    ``ofac_list.reload()`` directly).
    """
    return ofac_list.reload(extra_path)


def _parse_address_lines(lines: Iterable[str]) -> Set[str]:
    """Parse address-per-line text, skipping comments/blanks.

    Accepts EVM (``0x…``), TRON (base58check ``T…`` or hex
    ``41…``/``0x41…``), and Solana (base58 32-byte pubkey) addresses;
    anything else (including malformed entries) is dropped. Dropped entries
    are counted and logged as a single summary line (with up to the first 5
    offending tokens as examples) rather than one log line per bad row, so a
    badly-formatted file doesn't spam the logs.
    """
    out: Set[str] = set()
    dropped = 0
    examples: List[str] = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        # Tolerate "address, label" or "address  # label" rows.
        parts = line.split(",")[0].split()
        if not parts:
            continue
        token = parts[0]
        norm = _normalize(token)
        if norm:
            out.add(norm)
        else:
            dropped += 1
            if len(examples) < 5:
                examples.append(token)
    if dropped:
        logger.warning(
            "OFAC list file loader: dropped %d unparseable/invalid entr%s (examples: %s%s)",
            dropped,
            "y" if dropped == 1 else "ies",
            ", ".join(examples),
            ", ..." if dropped > len(examples) else "",
        )
    return out
