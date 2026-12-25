"""
Envelope encryption utilities for wallet private keys.

Uses AES-256-GCM with KMS-wrapped data encryption keys (DEKs).
"""

import os
import base64
import logging
import ctypes
from typing import Optional
from dataclasses import dataclass

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger(__name__)


# Encryption scheme identifiers
SCHEME_LEGACY_FERNET_V1 = "legacy_fernet_v1"
SCHEME_KMS_AESGCM_V2 = "kms_aesgcm_v2"


@dataclass
class EncryptedWalletKey:
    """Container for encrypted wallet key data."""

    scheme: str  # Encryption scheme identifier
    ciphertext: bytes  # AES-GCM encrypted private key
    nonce: bytes  # 12-byte nonce for AES-GCM
    wrapped_dek: bytes  # KMS-encrypted DEK
    kms_key_id: str  # Which KMS key was used
    key_version: int = 1  # For future rotation tracking


def zeroize(data: bytearray) -> None:
    """
    Best-effort zeroization of sensitive data in memory.

    Note: Python doesn't guarantee memory clearing, but this helps.
    """
    if data is None:
        return
    try:
        for i in range(len(data)):
            data[i] = 0
    except Exception:
        pass


def zeroize_bytes(data: bytes) -> None:
    """
    Best-effort zeroization for bytes objects.

    Bytes are immutable in Python, so we try to overwrite via ctypes.
    This is not guaranteed but helps reduce exposure window.
    """
    if data is None or len(data) == 0:
        return
    try:
        # Attempt to overwrite the buffer directly
        ptr = ctypes.cast(ctypes.c_char_p(data), ctypes.POINTER(ctypes.c_char))
        ctypes.memset(ptr, 0, len(data))
    except Exception:
        pass


def encrypt_private_key_v2(
    private_key: str,
    kms_client=None,
) -> EncryptedWalletKey:
    """
    Encrypt a private key using envelope encryption (KMS + AES-GCM).

    Args:
        private_key: The plaintext private key (hex string or base58)
        kms_client: Optional KMS client (uses default if not provided)

    Returns:
        EncryptedWalletKey with all fields populated
    """
    if kms_client is None:
        from bot.services.kms_client import get_kms_client

        kms_client = get_kms_client()

    # Generate data key via KMS
    data_key_result = kms_client.generate_data_key()
    plaintext_dek = bytearray(data_key_result.plaintext_key)

    try:
        # Generate random nonce for AES-GCM
        nonce = os.urandom(12)

        # Encrypt the private key with AES-256-GCM
        aesgcm = AESGCM(bytes(plaintext_dek))
        ciphertext = aesgcm.encrypt(nonce, private_key.encode("utf-8"), None)

        return EncryptedWalletKey(
            scheme=SCHEME_KMS_AESGCM_V2,
            ciphertext=ciphertext,
            nonce=nonce,
            wrapped_dek=data_key_result.encrypted_key,
            kms_key_id=data_key_result.key_id,
            key_version=1,
        )
    finally:
        # Best-effort zeroize the plaintext DEK
        zeroize(plaintext_dek)


def decrypt_private_key_v2(
    encrypted_data: EncryptedWalletKey,
    kms_client=None,
) -> str:
    """
    Decrypt a private key that was encrypted with envelope encryption.

    Args:
        encrypted_data: The encrypted wallet key data
        kms_client: Optional KMS client (uses default if not provided)

    Returns:
        Decrypted private key string
    """
    if kms_client is None:
        from bot.services.kms_client import get_kms_client

        kms_client = get_kms_client()

    # Decrypt the DEK via KMS
    plaintext_dek = bytearray(kms_client.decrypt_data_key(encrypted_data.wrapped_dek))

    try:
        # Decrypt the private key with AES-GCM
        aesgcm = AESGCM(bytes(plaintext_dek))
        plaintext = aesgcm.decrypt(
            encrypted_data.nonce,
            encrypted_data.ciphertext,
            None,
        )
        return plaintext.decode("utf-8")
    finally:
        # Best-effort zeroize
        zeroize(plaintext_dek)


# --- Database field encoding/decoding ---


def encode_for_db(encrypted: EncryptedWalletKey) -> dict:
    """
    Encode EncryptedWalletKey fields for database storage.

    Returns a dict with base64-encoded binary fields.
    """
    return {
        "encrypted_private_key": base64.b64encode(encrypted.ciphertext).decode("ascii"),
        "encryption_scheme": encrypted.scheme,
        "kms_wrapped_dek": base64.b64encode(encrypted.wrapped_dek).decode("ascii"),
        "aesgcm_nonce": base64.b64encode(encrypted.nonce).decode("ascii"),
        "kms_key_id": encrypted.kms_key_id,
        "key_version": encrypted.key_version,
    }


def decode_from_db(
    encrypted_private_key: str,
    encryption_scheme: str,
    kms_wrapped_dek: Optional[str],
    aesgcm_nonce: Optional[str],
    kms_key_id: Optional[str],
    key_version: Optional[int] = 1,
) -> EncryptedWalletKey:
    """
    Decode database fields back into EncryptedWalletKey.

    For legacy schemes, only encrypted_private_key is used.
    """
    if encryption_scheme == SCHEME_KMS_AESGCM_V2:
        if not all([kms_wrapped_dek, aesgcm_nonce, kms_key_id]):
            raise ValueError("Missing required fields for v2 decryption")

        return EncryptedWalletKey(
            scheme=encryption_scheme,
            ciphertext=base64.b64decode(encrypted_private_key),
            nonce=base64.b64decode(aesgcm_nonce),
            wrapped_dek=base64.b64decode(kms_wrapped_dek),
            kms_key_id=kms_key_id,
            key_version=key_version or 1,
        )
    else:
        # Legacy scheme - ciphertext is the full encrypted blob
        return EncryptedWalletKey(
            scheme=encryption_scheme or SCHEME_LEGACY_FERNET_V1,
            ciphertext=encrypted_private_key.encode("utf-8"),  # Legacy stores as string
            nonce=b"",
            wrapped_dek=b"",
            kms_key_id="",
            key_version=0,
        )


def decrypt_wallet_key(
    encrypted_private_key: str,
    encryption_scheme: Optional[str] = None,
    kms_wrapped_dek: Optional[str] = None,
    aesgcm_nonce: Optional[str] = None,
    kms_key_id: Optional[str] = None,
    key_version: Optional[int] = None,
) -> str:
    """
    Unified decryption function that handles both legacy and v2 schemes.

    Args:
        encrypted_private_key: The ciphertext (base64 for v2, legacy string for v1)
        encryption_scheme: Scheme identifier (None = legacy)
        kms_wrapped_dek: Base64 wrapped DEK (v2 only)
        aesgcm_nonce: Base64 nonce (v2 only)
        kms_key_id: KMS key identifier (v2 only)
        key_version: Key version (v2 only)

    Returns:
        Decrypted private key string
    """
    scheme = encryption_scheme or SCHEME_LEGACY_FERNET_V1

    if scheme == SCHEME_KMS_AESGCM_V2:
        encrypted_data = decode_from_db(
            encrypted_private_key=encrypted_private_key,
            encryption_scheme=scheme,
            kms_wrapped_dek=kms_wrapped_dek,
            aesgcm_nonce=aesgcm_nonce,
            kms_key_id=kms_key_id,
            key_version=key_version,
        )
        return decrypt_private_key_v2(encrypted_data)
    else:
        # Legacy decryption
        from bot.utils.encryption import decrypt_private_key as legacy_decrypt
        from bot.config.settings import settings

        return legacy_decrypt(encrypted_private_key, settings.encryption_key)


def migrate_to_v2(
    encrypted_private_key: str,
    encryption_scheme: Optional[str] = None,
    kms_wrapped_dek: Optional[str] = None,
    aesgcm_nonce: Optional[str] = None,
    kms_key_id: Optional[str] = None,
    key_version: Optional[int] = None,
) -> Optional[dict]:
    """
    Migrate a wallet key from legacy to v2 encryption.

    Args:
        (same as decrypt_wallet_key)

    Returns:
        Dict of new DB fields if migration performed, None if already v2
    """
    scheme = encryption_scheme or SCHEME_LEGACY_FERNET_V1

    if scheme == SCHEME_KMS_AESGCM_V2:
        # Already v2, no migration needed
        return None

    # Decrypt with legacy
    private_key = decrypt_wallet_key(
        encrypted_private_key=encrypted_private_key,
        encryption_scheme=scheme,
        kms_wrapped_dek=kms_wrapped_dek,
        aesgcm_nonce=aesgcm_nonce,
        kms_key_id=kms_key_id,
        key_version=key_version,
    )

    try:
        # Re-encrypt with v2
        encrypted = encrypt_private_key_v2(private_key)
        return encode_for_db(encrypted)
    finally:
        # Best-effort clear
        if isinstance(private_key, str):
            # Can't truly clear a string in Python, but we can dereference
            del private_key


def _persist_v2_migration(wallet_row, session, private_key: str) -> bool:
    """
    Re-encrypt a legacy row with v2 and store it, if nobody else has changed it.

    Every key column is written by one UPDATE that only matches while the row still
    holds the scheme and ciphertext we decrypted, so the stored ciphertext, nonce and
    wrapped DEK always come from the same writer. KMS is only called before that
    UPDATE, never while its row lock is held.

    Commits `session`, or rolls it back and re-raises if the write fails.

    Returns:
        True if this call migrated the row, False if the row was left as it is
    """
    model = type(wallet_row)
    wallet_id = wallet_row.id
    old_scheme = wallet_row.encryption_scheme  # may be NULL, which means legacy
    old_ciphertext = wallet_row.encrypted_private_key

    new_fields = migrate_to_v2(
        encrypted_private_key=old_ciphertext,
        encryption_scheme=old_scheme,
    )
    if not new_fields:
        return False

    # The legacy ciphertext is about to be overwritten: prove the new record is readable.
    if decrypt_wallet_key(**new_fields) != private_key:
        logger.error(
            f"Auto-migration of {model.__name__} {wallet_id} failed its round-trip check; "
            "keeping the legacy record"
        )
        return False

    try:
        migrated = (
            session.query(model)
            .filter(
                model.id == wallet_id,
                model.encryption_scheme == old_scheme,
                model.encrypted_private_key == old_ciphertext,
            )
            .update(new_fields, synchronize_session=False)
        )
        # Win or lose, leave the in-memory row matching what is stored now.
        session.refresh(wallet_row)
        session.commit()
    except Exception:
        session.rollback()
        raise

    return bool(migrated)


def get_private_key_with_auto_migrate(
    wallet_row,
    session=None,
    auto_migrate: bool = True,
) -> str:
    """
    Get a decrypted private key, optionally auto-migrating legacy wallets.

    A failed or lost migration never affects the result: the key has already been
    decrypted, and the stored row stays readable.

    Args:
        wallet_row: SQLAlchemy wallet or hot_wallet row
        session: DB session that `wallet_row` was loaded in. Needed to migrate, and must
            hold no other pending work, because a migration commits it (or rolls it back)
        auto_migrate: Whether to migrate legacy wallets to v2

    Returns:
        Decrypted private key string
    """
    from bot.config.settings import settings

    scheme = getattr(wallet_row, "encryption_scheme", None) or SCHEME_LEGACY_FERNET_V1

    # Decrypt
    private_key = decrypt_wallet_key(
        encrypted_private_key=wallet_row.encrypted_private_key,
        encryption_scheme=scheme,
        kms_wrapped_dek=getattr(wallet_row, "kms_wrapped_dek", None),
        aesgcm_nonce=getattr(wallet_row, "aesgcm_nonce", None),
        kms_key_id=getattr(wallet_row, "kms_key_id", None),
        key_version=getattr(wallet_row, "key_version", None),
    )

    # Auto-migrate if enabled and still on legacy
    if (
        auto_migrate
        and session is not None
        and settings.auto_migrate_legacy_wallets
        and scheme != SCHEME_KMS_AESGCM_V2
    ):
        label = f"{type(wallet_row).__name__} {wallet_row.id}"
        try:
            if _persist_v2_migration(wallet_row, session, private_key):
                logger.info(f"Auto-migrated {label} to v2 encryption")
            else:
                logger.info(f"Auto-migration of {label} not applied by this call")
        except Exception as e:
            # Type only: a SQLAlchemy error's text includes the statement's parameters,
            # which here are the wallet's encrypted key and wrapped DEK.
            logger.warning(f"Auto-migration failed for {label}: {type(e).__name__}")

    return private_key
