"""The terminal API must reuse one SwapEngine instead of building one per request."""

import os

os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test-token")
os.environ.setdefault("ENCRYPTION_KEY", "test-encryption-key")
os.environ.setdefault("DATABASE_URL", "sqlite:///test.db")
os.environ.setdefault("KMS_PROVIDER", "dev")


def test_webapp_swap_engine_is_shared():
    from api import webapp

    a = webapp._swap_engine()
    b = webapp._swap_engine()
    assert a is b
