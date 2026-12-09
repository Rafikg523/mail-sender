import hashlib
import hmac
import os
import re
import time

EMAIL_RE = re.compile(r"^[^\s@<>\"']+@[^\s@<>\"']+\.[^\s@<>\"']+$")
ADDRESS_SPLIT_RE = re.compile(r"[,\s;]+")

UNSAFE_SECRETS = {
    "",
    "change_me",
    "change_me_app_password",
    "change_me_session_secret_32chars",
    "password",
    "secret",
}


def normalize_email_address(value: str) -> str:
    return (value or "").strip().lower()


def is_valid_email_address(value: str) -> bool:
    return bool(EMAIL_RE.fullmatch(normalize_email_address(value)))


def split_address_list(value: str) -> list[str]:
    emails: list[str] = []
    seen = set()
    for part in ADDRESS_SPLIT_RE.split(value or ""):
        email = normalize_email_address(part)
        if not email or email in seen:
            continue
        seen.add(email)
        emails.append(email)
    return emails


def path_is_within(root: str, candidate: str) -> bool:
    root_abs = os.path.abspath(root)
    candidate_abs = os.path.abspath(candidate)
    try:
        return os.path.commonpath([root_abs, candidate_abs]) == root_abs
    except ValueError:
        return False


def assert_runtime_secrets(password: str, session_secret: str) -> None:
    if password in UNSAFE_SECRETS or len(password) < 12:
        raise RuntimeError(
            "Ustaw APP_PASSWORD na własne hasło o długości co najmniej 12 znaków."
        )
    if session_secret in UNSAFE_SECRETS or len(session_secret) < 24:
        raise RuntimeError(
            "Ustaw SESSION_SECRET na własny ciąg o długości co najmniej 24 znaków."
        )


def make_session_token(secret: str, ttl_seconds: int, now: int | None = None) -> str:
    issued_at = int(time.time() if now is None else now)
    expires_at = issued_at + int(ttl_seconds)
    message = str(expires_at)
    signature = hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    return f"{message}.{signature}"


def secrets_equal(left: str, right: str) -> bool:
    if not isinstance(left, str) or not isinstance(right, str) or not left or not right:
        return False
    try:
        return hmac.compare_digest(left.encode(), right.encode())
    except Exception:
        return False


def assert_deployment_env(password: str, session_secret: str, redis_password: str, database_url: str) -> None:
    assert_runtime_secrets(password, session_secret)
    if redis_password in UNSAFE_SECRETS or redis_password in {"change_me_redis"}:
        raise RuntimeError("Ustaw REDIS_PASSWORD i wpisz to samo hasło w REDIS_URL.")
    if "change_me" in (database_url or ""):
        raise RuntimeError("Zmień POSTGRES_PASSWORD oraz hasło w DATABASE_URL.")


def session_token_ok(token: str, secret: str, now: int | None = None) -> bool:
    if not token or "." not in token:
        return False
    message, signature = token.rsplit(".", 1)
    try:
        expires_at = int(message)
    except ValueError:
        return False
    current = int(time.time() if now is None else now)
    if expires_at < current:
        return False
    expected = hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)
