"""Keeps feed names from passing for Suwappu, for staff or for another trader.

Two names count as the same when they look the same: case, accents, spacing,
full-width forms and common look-alike letters from other alphabets are folded
away before comparing. This stops the easy copies, not every possible one; the
rest is what reports are for.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Optional

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from bot.models.social_safety import SocialPublicName


class PublicNameUnavailable(Exception):
    """Reserved, held by someone else or taken away by a moderator.

    One error for all three, so nobody can use it to look up who holds a name.
    """


# Letters that look like a Latin one, after case folding.
_LOOKALIKES = str.maketrans(
    {
        # Cyrillic
        **dict(zip("авекмнорстухіјѕԁԛԝһӏьгпѵ", "abekmhopctyxijsdqwhlbrnv", strict=True)),
        # Greek
        **dict(zip("αβγεηικνορστυχωϲϳ", "abyenikvopotuxwcj", strict=True)),
        # Armenian
        **dict(zip("ոսօցհզք", "nuoghqp", strict=True)),
        # Latin letters that do not decompose to a plain one
        **dict(
            zip("ıłøđðħŧɑɡɩɪʟɴʀʏᴀʙᴄᴅᴇᴊᴋᴍᴏᴘᴛᴜᴠᴡᴢꜰꜱ", "iloddhtagiilnryabcdejkmoptuvwzfs", strict=True)
        ),
        "æ": "ae",
        "œ": "oe",
        "þ": "p",
    }
)
_DIGIT_LOOKS = str.maketrans("01i", "oll")
_LEET = str.maketrans("345678", "easgtb")
# Mixing these with Latin letters in one name has no use except to imitate.
_CONFUSABLE_SCRIPTS = {"CYRILLIC", "GREEK", "ARMENIAN", "COPTIC", "CHEROKEE", "LISU", "DESERET"}


def _plain(name: str) -> str:
    """Lower case, no accents, look-alikes and digits written in ASCII."""
    out = []
    for ch in unicodedata.normalize("NFKD", name.casefold()):
        if unicodedata.combining(ch):
            continue
        digit = unicodedata.digit(ch, None)
        out.append(ch if digit is None else str(digit))
    return "".join(out).translate(_LOOKALIKES)


def name_key(name: str) -> str:
    """Two names with the same key are too alike to show side by side."""
    letters = "".join(ch for ch in _plain(name) if ch.isalnum())
    return letters.translate(_DIGIT_LOOKS)


def _hard(text: str) -> str:
    """Stricter folding, used only against the reserved words."""
    folded = text.translate(_DIGIT_LOOKS).translate(_LEET).replace("9", "g")
    return folded.replace("vv", "w").replace("rn", "m")


_RESERVED_ANYWHERE = tuple(
    _hard(word)
    for word in (
        "suwapp",
        "suwapu",
        "official",
        "support",
        "moderator",
        "administrator",
        "helpdesk",
        "customerservice",
        "customercare",
    )
)
# Ordinary words contain these ("badminton"), so only as a whole word, or at the
# start or end once the spaces are gone.
_RESERVED_EDGE = tuple(_hard(word) for word in ("admin",))
_RESERVED_WORD = {_hard(word) for word in ("mod", "mods", "staff", "security")}
# "Trader 12" is what somebody else is called until they choose a name.
_DEFAULT_NAME = re.compile(r"trader[\W_]*[0-9oil]*[0-9][0-9oil]*")


def is_reserved(name: str) -> bool:
    plain = _plain(name)
    if _DEFAULT_NAME.fullmatch(plain.strip()):
        return True
    words = [_hard(word) for word in re.split(r"[\W_]+", plain) if word]
    joined = _hard("".join(ch for ch in plain if ch.isalnum()))
    return (
        any(word in joined for word in _RESERVED_ANYWHERE)
        or any(joined.startswith(word) or joined.endswith(word) for word in _RESERVED_EDGE)
        or any(word in _RESERVED_WORD for word in words)
    )


def mixes_scripts(name: str) -> bool:
    scripts = {
        unicodedata.name(ch, "").split(" ")[0]
        for ch in unicodedata.normalize("NFKC", name)
        if ch.isalpha()
    }
    return "LATIN" in scripts and bool(scripts & _CONFUSABLE_SCRIPTS)


def claim(session: Session, user_id: int, name: Optional[str]) -> None:
    """Give ``user_id`` this name and let go of the one they held.

    The primary key decides when two people ask for the same name at once. A name
    stays held while its owner is not sharing, so nobody can step into it.
    """
    key = name_key(name) if name else None
    if name and (not key or mixes_scripts(name) or is_reserved(name)):
        raise PublicNameUnavailable()
    held = session.query(SocialPublicName).filter_by(user_id=user_id).first()
    if held is not None:
        if held.name_key == key:
            return
        session.delete(held)
        session.flush()
    if key is None:
        return
    try:
        with session.begin_nested():
            session.add(SocialPublicName(name_key=key, user_id=user_id))
            session.flush()
    except IntegrityError as exc:
        raise PublicNameUnavailable() from exc


def retire(session: Session, name: str) -> None:
    """Take a name out of use for everyone."""
    key = name_key(name)
    row = session.get(SocialPublicName, key)
    if row is None:
        session.add(SocialPublicName(name_key=key, user_id=None))
    else:
        row.user_id = None
    session.flush()
