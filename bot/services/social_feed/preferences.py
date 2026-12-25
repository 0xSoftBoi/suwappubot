"""Turning trade sharing on and off."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from bot.config.settings import settings
from bot.models.copy_trading import TraderProfile
from bot.models.social_feed import SocialPreference
from bot.services.social_feed import names
from bot.services.social_feed.serialize import iso, public_name
from bot.services.social_feed.visibility import sharing_trader, suspension_until

WEB_RECORD_LAG = timedelta(seconds=60)


class InvalidPublicName(Exception):
    """The chosen feed name is empty, too long or could pass for something else."""


class ProfileNotPublic(Exception):
    """Sharing needs a public trader profile and the caller did not agree to one."""


_NAME = re.compile(r"[^\W_][\w '-]{0,28}[^\W_]")


def clean_public_name(raw: str) -> Optional[str]:
    """Normalize a chosen name. Blank clears it.

    Letters, digits, spaces and a few marks only, so a name cannot hold a link, a
    handle, a wallet address or invisible characters.
    """
    name = " ".join(unicodedata.normalize("NFKC", raw).split())
    if not name:
        return None
    if not _NAME.fullmatch(name) or name.lower().startswith("0x"):
        raise InvalidPublicName()
    return name


def sharing_state(session: Session, user_id: int) -> dict:
    pref = session.get(SocialPreference, user_id)
    profile = session.query(TraderProfile).filter(TraderProfile.user_id == user_id).first()
    is_public = bool(profile and profile.is_public)
    is_suspended, until = suspension_until(session, user_id)
    return {
        "shareTrades": bool(pref and pref.share_trades and is_public),
        "showAmounts": bool(pref and pref.show_amounts),
        "profilePublic": is_public,
        "traderId": str(profile.id) if profile else None,
        "publicName": pref.public_name if pref else None,
        # An operator took this trader off the feed. Nothing is published, whatever
        # the switch says, and the person is told so.
        "suspended": is_suspended,
        "suspendedUntil": iso(until),
        # Trades signed in the person's own wallet are left out unless this is true.
        "sharesWebWalletTrades": bool(settings.SOCIAL_FEED_WEB_WALLET_TRADES),
    }


def feed_name(session: Session, viewer_id: int, user_id: int) -> str:
    """What this viewer may call a trader.

    The chosen name belongs to the feed. Someone who isn't sharing, or who blocked
    the viewer, is a number, and nothing tells those cases apart.
    """
    profile = session.query(TraderProfile).filter(TraderProfile.user_id == user_id).first()
    if profile is None:
        return "Trader"
    seen = sharing_trader(session, viewer_id, profile.id)
    return public_name(profile, seen[1] if seen else None)


def set_sharing(
    session: Session,
    user_id: int,
    *,
    share_trades: Optional[bool] = None,
    show_amounts: Optional[bool] = None,
    public_name: Optional[str] = None,
    make_profile_public: bool = False,
) -> dict:
    # Row lock: two concurrent "on" requests must not both read the same epoch.
    pref = (
        session.query(SocialPreference)
        .filter(SocialPreference.user_id == user_id)
        .with_for_update()
        .first()
    )
    if pref is None:
        pref = SocialPreference(
            user_id=user_id, share_trades=False, show_amounts=False, share_epoch=0
        )
        session.add(pref)

    if share_trades is True:
        profile = session.query(TraderProfile).filter(TraderProfile.user_id == user_id).first()
        if profile is None or not profile.is_public:
            if not make_profile_public:
                raise ProfileNotPublic()
            if profile is None:
                profile = TraderProfile(user_id=user_id)
                session.add(profile)
            profile.is_public = True
            # A profile that went private while sharing was on starts over, so
            # trades made in between, or before, are not published now.
            pref.share_trades = False
        if not pref.share_trades:
            pref.share_trades = True
            pref.share_epoch = int(pref.share_epoch or 0) + 1
            pref.share_trades_since = datetime.utcnow()
            pref.share_web_trades_since = pref.share_trades_since + WEB_RECORD_LAG
    elif share_trades is False:
        pref.share_trades = False

    if public_name is not None:
        pref.public_name = clean_public_name(public_name)
        names.claim(session, user_id, pref.public_name)
    elif share_trades is True and pref.public_name:
        names.claim(session, user_id, pref.public_name)
    if show_amounts is not None:
        pref.show_amounts = show_amounts

    session.flush()
    return sharing_state(session, user_id)


def stop_sharing(session: Session, user_id: int) -> None:
    """Called wherever a trader profile's public switch changes, either way.

    Without this, making the profile public again would resume sharing under the
    old consent and publish trades made while the profile was private. Running it
    on the way back to public too closes the race where sharing was being switched
    on in another request while the profile went private.
    """
    session.query(SocialPreference).filter(
        SocialPreference.user_id == user_id, SocialPreference.share_trades.is_(True)
    ).update({SocialPreference.share_trades: False}, synchronize_session="fetch")
