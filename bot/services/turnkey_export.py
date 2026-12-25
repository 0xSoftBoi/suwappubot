"""
Export private keys from Turnkey and store encrypted backups.

Pipeline: generate HPKE keypair → export from Turnkey → decrypt bundle →
encrypt with KMS envelope encryption → store in DB.
"""

import logging
from datetime import datetime, timezone

from sqlalchemy import or_

from bot.config.settings import settings
from bot.models.user import Wallet
from bot.utils.envelope_crypto import encrypt_private_key_v2, encode_for_db

logger = logging.getLogger(__name__)

# Placeholder stored in wallets.encrypted_private_key until a backup exists.
NO_BACKUP_SENTINEL = "turnkey_managed"


def missing_backup_clause():
    """SQL condition: this wallet row holds no key material yet."""
    return or_(
        Wallet.encrypted_private_key.is_(None),
        Wallet.encrypted_private_key.in_(("", NO_BACKUP_SENTINEL)),
    )


async def export_and_backup_wallet(wallet_row, turnkey_client, session) -> bool:
    """
    Export a private key from Turnkey and store an encrypted backup in the DB.

    Never replaces an existing backup: a row that already holds key material is
    left untouched, checked before the export and again in the UPDATE itself.

    Args:
        wallet_row: Wallet ORM object (must be a Turnkey wallet)
        turnkey_client: Configured TurnkeyClient instance
        session: Active SQLAlchemy session

    Returns:
        True if the wallet has a backup (stored now or already present)

    Raises:
        RuntimeError: KMS_PROVIDER=dev, a local mock that must never wrap a real key.
    """
    if not wallet_row.turnkey_wallet_id:
        logger.warning(f"Wallet {wallet_row.id} has no Turnkey wallet ID, skipping export")
        return False

    if wallet_row.encrypted_private_key not in (None, "", NO_BACKUP_SENTINEL):
        logger.info(f"Wallet {wallet_row.id} already has a backup key, skipping export")
        return True

    if settings.kms_provider.lower() == "dev":
        raise RuntimeError("Refusing to back up a wallet key with KMS_PROVIDER=dev")

    raw_key = None
    try:
        # Export from Turnkey via ACTIVITY_TYPE_EXPORT_WALLET
        raw_key = await turnkey_client.export_wallet(
            wallet_id=wallet_row.turnkey_wallet_id,
            organization_id=wallet_row.turnkey_sub_org_id,
            chain_type=wallet_row.chain_type or "evm",
            expected_address=wallet_row.address,
        )

        if not raw_key:
            logger.error(f"Turnkey returned empty key for wallet {wallet_row.id}")
            return False

        # Encrypt with KMS envelope encryption
        encrypted = encrypt_private_key_v2(raw_key)
        db_fields = encode_for_db(encrypted)

        # Store backup fields, only while the row still has none (a concurrent export may
        # have finished while this one awaited Turnkey).
        stored = (
            session.query(Wallet)
            .filter(Wallet.id == wallet_row.id, missing_backup_clause())
            .update(
                {**db_fields, "backup_key_exported_at": datetime.now(timezone.utc)},
                synchronize_session=False,
            )
        )
        session.refresh(wallet_row)
        if not stored:
            logger.info(f"Wallet {wallet_row.id} got a backup key concurrently, keeping it")
            return True

        logger.info(
            f"Stored encrypted backup key for wallet {wallet_row.id} ({wallet_row.address[:10]}...)"
        )
        return True

    except Exception as e:
        logger.error(f"Failed to export/backup wallet {wallet_row.id}: {e}")
        raise
    finally:
        # Best-effort zeroize raw key
        if raw_key and isinstance(raw_key, str):
            del raw_key
