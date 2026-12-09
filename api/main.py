import os
import re
import json
import asyncio
import hashlib
import time
import logging
import shutil
import threading
import bleach
from bleach.css_sanitizer import CSSSanitizer
from datetime import datetime, timedelta, timezone
from typing import Optional, List, Dict, Any

from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, FileResponse, StreamingResponse
from pydantic import BaseModel
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from redis import Redis

from shared.security import (
    assert_deployment_env,
    is_valid_email_address,
    make_session_token,
    normalize_email_address,
    path_is_within,
    secrets_equal,
    session_token_ok,
    split_address_list,
)
from shared.utils import (
    now_ms,
    campaign_queue_key,
    campaign_state_key,
    campaign_events_key,
    schedule_zset_key,
)

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_URL = os.environ["REDIS_URL"]
UPLOAD_DIR = os.environ.get("UPLOAD_DIR", "/data/uploads")
DOMAIN = os.environ.get("DOMAIN", "gmail.com")

def parse_retention_days(raw: str | None) -> int | None:
    value = (raw if raw is not None else "off").strip().lower()
    if value in {"", "off", "none", "disabled", "false"}:
        return None
    return int(value)

RETENTION_DAYS = parse_retention_days(os.environ.get("RETENTION_DAYS"))
MAX_FILE_SIZE_MB = int(os.environ.get("MAX_FILE_SIZE_MB", "25"))
MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024
EVENT_STREAM_MAXLEN = int(os.environ.get("EVENT_STREAM_MAXLEN", "1000"))
TEMP_UPLOAD_RETENTION_HOURS = int(os.environ.get("TEMP_UPLOAD_RETENTION_HOURS", "24"))
MAX_FILENAME_LENGTH = int(os.environ.get("MAX_FILENAME_LENGTH", "160"))
CORS_ALLOW_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("CORS_ALLOW_ORIGINS", "http://localhost:8081").split(",")
    if origin.strip()
]
APP_PASSWORD = os.environ.get("APP_PASSWORD", "")
SESSION_SECRET = os.environ.get("SESSION_SECRET", "")
SESSION_TTL_SECONDS = int(os.environ.get("SESSION_TTL_SECONDS", str(14 * 24 * 3600)))
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "0") == "1"
ENABLE_DOCS = os.environ.get("ENABLE_DOCS", "0") == "1"
MAX_FILES_PER_REQUEST = int(os.environ.get("MAX_FILES_PER_REQUEST", "100"))
MAX_TEMP_FILES = int(os.environ.get("MAX_TEMP_FILES", "200"))
MAX_DELAY_FILE_COUNT = int(os.environ.get("MAX_DELAY_FILE_COUNT", "1000"))
RETENTION_INTERVAL_SECONDS = int(os.environ.get("RETENTION_INTERVAL_SECONDS", "86400"))
LOGIN_WINDOW_SECONDS = 15 * 60
LOGIN_MAX_FAILURES = 20

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
redis_conn = Redis.from_url(REDIS_URL, decode_responses=True)

DEFAULT_DELAY_SECONDS = int(os.environ.get("DEFAULT_DELAY_SECONDS", "0"))
DEFAULT_DELAY_VARIANCE_SECONDS = int(os.environ.get("DEFAULT_DELAY_VARIANCE_SECONDS", "0"))
MAX_RETRIES = int(os.environ.get("MAX_RETRIES", "3"))
RETRY_BASE_SECONDS = int(os.environ.get("RETRY_BASE_SECONDS", "30"))
RETRY_MAX_SECONDS = int(os.environ.get("RETRY_MAX_SECONDS", "300"))

app = FastAPI(
    docs_url="/docs" if ENABLE_DOCS else None,
    redoc_url="/redoc" if ENABLE_DOCS else None,
    openapi_url="/openapi.json" if ENABLE_DOCS else None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOW_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

_login_failures: Dict[str, List[float]] = {}
PUBLIC_PATHS = {"/health", "/api/login", "/api/logout"}


def _client_ip(request: Request) -> str:
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _too_many_login_failures(ip: str) -> bool:
    now = time.time()
    recent = [stamp for stamp in _login_failures.get(ip, []) if now - stamp < LOGIN_WINDOW_SECONDS]
    _login_failures[ip] = recent
    return len(recent) >= LOGIN_MAX_FAILURES


def _record_login_failure(ip: str) -> None:
    _login_failures.setdefault(ip, []).append(time.time())


def _clear_login_failures(ip: str) -> None:
    _login_failures.pop(ip, None)


def request_is_authenticated(request: Request) -> bool:
    api_key = request.headers.get("x-api-key") or ""
    if secrets_equal(api_key, APP_PASSWORD):
        return True
    authorization = request.headers.get("authorization") or ""
    if authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        if secrets_equal(token, APP_PASSWORD):
            return True
    return session_token_ok(request.cookies.get("ms_session", ""), SESSION_SECRET)


def normalize_cc_or_400(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    emails = split_address_list(value)
    if not emails:
        return ""
    for email in emails:
        if not is_valid_email_address(email):
            raise HTTPException(400, "Nieprawidłowy adres DW")
    unverified = list_unverified_emails(emails)
    raise_if_unverified = unverified
    if raise_if_unverified:
        raise HTTPException(400, "Niezweryfikowane adresy DW: " + ", ".join(raise_if_unverified))
    return ", ".join(emails)


@app.middleware("http")
async def require_operator_auth(request: Request, call_next):
    if request.method == "OPTIONS":
        return await call_next(request)
    path = request.url.path.rstrip("/") or "/"
    if path in PUBLIC_PATHS:
        return await call_next(request)
    if not request_is_authenticated(request):
        return JSONResponse({"detail": "Wymagane logowanie"}, status_code=401)
    return await call_next(request)


class LoginRequest(BaseModel):
    password: str


@app.post("/api/login")
def login(payload: LoginRequest, request: Request):
    ip = _client_ip(request)
    if _too_many_login_failures(ip):
        raise HTTPException(429, "Zbyt wiele prób logowania")
    if not secrets_equal(payload.password, APP_PASSWORD):
        _record_login_failure(ip)
        raise HTTPException(401, "Nieprawidłowe hasło")
    _clear_login_failures(ip)
    response = JSONResponse({"ok": True})
    response.set_cookie(
        "ms_session",
        make_session_token(SESSION_SECRET, SESSION_TTL_SECONDS),
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        max_age=SESSION_TTL_SECONDS,
        path="/",
    )
    return response


@app.post("/api/logout")
def logout():
    response = JSONResponse({"ok": True})
    response.delete_cookie("ms_session", path="/")
    return response


@app.get("/api/me")
def me():
    return {"ok": True}

def emit_event(campaign_id: int, event_type: str, email_id: Optional[int] = None, payload: Optional[Dict[str, Any]] = None) -> None:
    fields: Dict[str, str] = {
        "ts": str(now_ms()),
        "type": event_type,
        "campaign_id": str(campaign_id),
    }
    if email_id is not None:
        fields["email_id"] = str(email_id)
    if payload is not None:
        fields["payload"] = json.dumps(payload, ensure_ascii=False)
    redis_conn.xadd(
        campaign_events_key(campaign_id),
        fields,
        maxlen=EVENT_STREAM_MAXLEN,
        approximate=True,
    )

def init_campaign_state(
    campaign_id: int,
    status: str,
    total_count: int,
    sent_count: int = 0,
    fail_count: int = 0,
    phase: str = "idle",
    current_email_id: Optional[int] = None,
    wait_until_ts: int = 0,
    last_error: Optional[str] = None,
) -> Dict[str, str]:
    state = {
        "status": status,
        "phase": phase,
        "current_email_id": str(current_email_id or ""),
        "wait_until_ts": str(wait_until_ts),
        "sent_count": str(sent_count),
        "fail_count": str(fail_count),
        "total_count": str(total_count),
        "last_error": last_error or "",
    }
    redis_conn.hset(campaign_state_key(campaign_id), mapping=state)
    return state

def get_state(campaign_id: int) -> Dict[str, str]:
    return redis_conn.hgetall(campaign_state_key(campaign_id))

def rebuild_state_from_db(campaign_id: int) -> Dict[str, str]:
    with engine.begin() as conn:
        campaign = conn.execute(text("""
            SELECT status FROM campaign WHERE id=:id
        """), {"id": campaign_id}).fetchone()
        if not campaign:
            raise HTTPException(404, "Nie znaleziono kampanii")

        counts = conn.execute(text("""
            SELECT
                COUNT(*) AS total,
                COUNT(CASE WHEN status='sent' THEN 1 END) AS sent,
                COUNT(CASE WHEN status IN ('failed', 'cancelled') THEN 1 END) AS failed
            FROM email_job WHERE campaign_id=:id
        """), {"id": campaign_id}).mappings().fetchone()

    return init_campaign_state(
        campaign_id=campaign_id,
        status=campaign.status,
        total_count=counts["total"] or 0,
        sent_count=counts["sent"] or 0,
        fail_count=counts["failed"] or 0,
    )

def ensure_campaign_queue(campaign_id: int) -> None:
    """Ensure Redis queue exists for queued jobs."""
    queue_key = campaign_queue_key(campaign_id)
    if redis_conn.llen(queue_key) > 0:
        return
    with engine.begin() as conn:
        job_ids = conn.execute(text("""
            SELECT id FROM email_job
            WHERE campaign_id = :cid AND status IN ('queued', 'pending')
            ORDER BY id
        """), {"cid": campaign_id}).scalars().all()
    if job_ids:
        redis_conn.rpush(queue_key, *[str(j) for j in job_ids])

def compute_delay_config(
    total_count: int,
    send_mode: str,
    interval_minutes: Optional[float],
    interval_variance_seconds: Optional[int],
    duration_minutes: Optional[float],
    duration_variance_seconds: Optional[int],
    delay_seconds: Optional[int],
    delay_variance_seconds: Optional[int],
) -> Dict[str, int]:
    if delay_seconds is not None:
        return {
            "delay_seconds": max(0, int(delay_seconds)),
            "delay_variance_seconds": max(0, int(delay_variance_seconds or 0)),
        }

    mode = (send_mode or "at_once").lower()
    if mode == "interval":
        base = int(round((interval_minutes or 0) * 60))
        variance = int(interval_variance_seconds or 0)
        return {"delay_seconds": max(0, base), "delay_variance_seconds": max(0, variance)}

    if mode == "duration":
        total_sec = int(round((duration_minutes or 0) * 60))
        if total_count > 1:
            base = int(total_sec / (total_count - 1))
        else:
            base = 0
        variance = int(duration_variance_seconds or 0)
        return {"delay_seconds": max(0, base), "delay_variance_seconds": max(0, variance)}

    return {"delay_seconds": 0, "delay_variance_seconds": 0}


ALLOWED_HTML_TAGS = [
    "p", "br", "strong", "em", "u", "s", "a",
    "ol", "ul", "li", "h1", "h2", "h3",
    "blockquote", "pre", "code", "span", "div",
    "img", "hr", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
]
ALLOWED_HTML_ATTRS = {
    "*": ["class", "style"],
    "a": ["href", "title", "target", "rel", "class", "style"],
    "img": ["src", "alt", "title", "width", "height", "class", "style"],
    "table": ["width", "border", "cellpadding", "cellspacing", "class", "style"],
    "td": ["colspan", "rowspan", "width", "height", "class", "style"],
    "th": ["colspan", "rowspan", "width", "height", "class", "style"],
}
ALLOWED_HTML_PROTOCOLS = ["http", "https", "mailto", "tel"]
ALLOWED_CSS_PROPERTIES = [
    "background",
    "background-color",
    "border",
    "border-bottom",
    "border-collapse",
    "border-left",
    "border-right",
    "border-top",
    "clear",
    "color",
    "display",
    "float",
    "font-family",
    "font-size",
    "font-style",
    "font-weight",
    "height",
    "line-height",
    "margin",
    "margin-bottom",
    "margin-left",
    "margin-right",
    "margin-top",
    "max-width",
    "min-width",
    "padding",
    "padding-bottom",
    "padding-left",
    "padding-right",
    "padding-top",
    "text-align",
    "text-decoration",
    "vertical-align",
    "white-space",
    "width",
]
CSS_SANITIZER = CSSSanitizer(allowed_css_properties=ALLOWED_CSS_PROPERTIES)

FILENAME_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")
UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9._-]{8,200}$")


def sanitize_html(value: str) -> str:
    return bleach.clean(
        value or "",
        tags=ALLOWED_HTML_TAGS,
        attributes=ALLOWED_HTML_ATTRS,
        protocols=ALLOWED_HTML_PROTOCOLS,
        css_sanitizer=CSS_SANITIZER,
        strip=True,
    )


def sanitize_filename(name: str) -> str:
    name = os.path.basename(name or "").replace("\x00", "")
    name = FILENAME_SAFE_RE.sub("_", name).strip("._")
    if not name:
        raise HTTPException(400, "Nieprawidłowa nazwa pliku")
    if len(name) > MAX_FILENAME_LENGTH:
        base, ext = os.path.splitext(name)
        keep = max(1, MAX_FILENAME_LENGTH - len(ext))
        name = f"{base[:keep]}{ext}"
    return name


def build_fallback_storage_filename(name: str, default_stem: str = "attachment") -> str:
    raw_name = os.path.basename(name or "").replace("\x00", "")
    _base, raw_ext = os.path.splitext(raw_name)
    ext = re.sub(r"[^A-Za-z0-9]+", "", raw_ext.lstrip("."))[:16]
    safe_stem = sanitize_filename(default_stem) or "attachment"
    return f"{safe_stem}.{ext}" if ext else safe_stem


def normalize_storage_filename(name: str, default_stem: str = "attachment") -> str:
    try:
        return sanitize_filename(name)
    except HTTPException:
        return build_fallback_storage_filename(name, default_stem)


def dedupe_path(base_dir: str, filename: str, default_stem: str = "attachment") -> tuple[str, str]:
    safe_name = normalize_storage_filename(filename, default_stem)
    candidate = os.path.join(base_dir, safe_name)
    if not os.path.exists(candidate):
        return candidate, safe_name
    base, ext = os.path.splitext(safe_name)
    for i in range(1, 1000):
        alt = f"{base}_{i}{ext}"
        path = os.path.join(base_dir, alt)
        if not os.path.exists(path):
            return path, alt
    raise HTTPException(409, "Zbyt wiele duplikatów nazw plików")


def sanitize_upload_id(upload_id: str) -> str:
    if not upload_id:
        raise HTTPException(400, "Brak upload_id")
    if not UPLOAD_ID_RE.fullmatch(upload_id):
        raise HTTPException(400, "Nieprawidłowy upload_id")
    return upload_id


def list_unverified_emails(emails: List[str]) -> List[str]:
    normalized: List[str] = []
    seen = set()

    for raw_email in emails:
        email = normalize_email_address(raw_email)
        if not email or not is_valid_email_address(email):
            continue
        if email in seen:
            continue
        seen.add(email)
        normalized.append(email)

    if not normalized:
        return []

    with engine.begin() as conn:
        verified = conn.execute(
            text("SELECT email FROM verified_email WHERE email = ANY(:emails)"),
            {"emails": normalized}
        ).scalars().all()

    verified_set = set(verified)
    return [email for email in normalized if email not in verified_set]


def cleanup_temp_uploads() -> None:
    temp_dir = os.path.join(UPLOAD_DIR, "temp")
    if not os.path.isdir(temp_dir):
        return
    cutoff = datetime.now(timezone.utc) - timedelta(hours=TEMP_UPLOAD_RETENTION_HOURS)
    for entry in os.scandir(temp_dir):
        if not entry.is_file():
            continue
        try:
            mtime = datetime.fromtimestamp(entry.stat().st_mtime, tz=timezone.utc)
            if mtime < cutoff:
                os.remove(entry.path)
        except FileNotFoundError:
            continue

def cleanup_old_data():
    """Delete campaigns and files older than RETENTION_DAYS. None disables cleanup."""
    if RETENTION_DAYS is None:
        print("Retention disabled.")
        return
    print(f"Running cleanup for data older than {RETENTION_DAYS} days...")
    try:
        with engine.begin() as conn:
            # Find old campaigns
            # We use text() explicitly for interval syntax to be safe across dialects (Postgres here)
            result = conn.execute(text(f"""
                SELECT id FROM campaign 
                WHERE created_at < NOW() - INTERVAL '{RETENTION_DAYS} days'
            """)).fetchall()
            
            campaign_ids = [row.id for row in result]
            
            if not campaign_ids:
                print("No old campaigns to clean up.")
                return

            print(f"Found {len(campaign_ids)} old campaigns to delete: {campaign_ids}")

            # Find associated files to delete
            # We can't trust the campaign folder structure 100% if we want to be thorough, 
            # but usually they are in UPLOAD_DIR/{campaign_id}
            # Also need to check if individual file paths in email_job are elsewhere?
            # Based on create_campaign: save_path = os.path.join(campaign_dir, f.filename)
            # So deleting the campaign directory is sufficient.
            
            for cid in campaign_ids:
                 campaign_dir = os.path.join(UPLOAD_DIR, str(cid))
                 if os.path.exists(campaign_dir):
                     import shutil
                     shutil.rmtree(campaign_dir)
                     print(f"Deleted directory: {campaign_dir}")
            
            # Delete from DB (jobs will cascade)
            # Użyj ANY() dla PostgreSQL zamiast IN z tuplem
            conn.execute(text("DELETE FROM campaign WHERE id = ANY(:ids)"), {"ids": campaign_ids})
            print("Database cleanup complete.")

            # Cleanup Redis keys
            for cid in campaign_ids:
                redis_conn.delete(
                    campaign_queue_key(cid),
                    campaign_state_key(cid),
                    campaign_events_key(cid)
                )
            redis_conn.zrem(schedule_zset_key(), *[str(cid) for cid in campaign_ids])

    except Exception as e:
        print(f"Error during cleanup: {e}")

def init_db():
    with engine.begin() as conn:
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS campaign (
          id SERIAL PRIMARY KEY,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          cc_emails TEXT,
          status TEXT NOT NULL DEFAULT 'running',
          scheduled_for TIMESTAMP,
          delay_seconds INT DEFAULT 0,
          delay_variance_seconds INT DEFAULT 0,
          delay_override_seconds INT,
          send_mode TEXT DEFAULT 'at_once',
          interval_minutes DOUBLE PRECISION,
          interval_variance_seconds INT,
          duration_minutes DOUBLE PRECISION,
          duration_variance_minutes INT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        """))
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS email_job (
          id SERIAL PRIMARY KEY,
          campaign_id INT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
          to_email TEXT NOT NULL,
          subject TEXT,
          file_path TEXT NOT NULL,
          file_sha256 TEXT NOT NULL,
          fingerprint TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INT NOT NULL DEFAULT 0,
          last_error TEXT,
          smtp_message_id TEXT,
          last_attempt_at TIMESTAMP,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          sent_at TIMESTAMP
        );
        """))
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS presets (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        """))
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS verified_email (
          id SERIAL PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        """))

def _retention_loop() -> None:
    interval = max(60, RETENTION_INTERVAL_SECONDS)
    while True:
        time.sleep(interval)
        try:
            cleanup_old_data()
            cleanup_temp_uploads()
        except Exception as exc:
            print(f"Retention error: {exc}")


@app.on_event("startup")
def on_startup():
    assert_deployment_env(
        APP_PASSWORD,
        SESSION_SECRET,
        os.environ.get("REDIS_PASSWORD", ""),
        DATABASE_URL,
    )
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    os.makedirs(os.path.join(UPLOAD_DIR, "temp"), exist_ok=True)
    init_db()
    # Migration: Add cc_emails if missing
    try:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS cc_emails TEXT"))
            conn.execute(text("ALTER TABLE presets ADD COLUMN IF NOT EXISTS cc_emails TEXT"))
    except Exception as e:
        print(f"Migration warning: {e}")
    
    check_schema()
    cleanup_old_data()
    cleanup_temp_uploads()
    threading.Thread(target=_retention_loop, name="retention", daemon=True).start()

def check_schema():
    """Ensure additional columns exist for existing tables"""
    print("Checking schema for scheduled messages...")
    try:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'running'"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMP"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS delay_seconds INT DEFAULT 0"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS delay_variance_seconds INT DEFAULT 0"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS delay_override_seconds INT"))
            # New columns for send mode and intervals
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS send_mode TEXT DEFAULT 'at_once'"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS interval_minutes DOUBLE PRECISION"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS interval_variance_seconds INT"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS duration_minutes DOUBLE PRECISION"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS duration_variance_minutes INT"))
            conn.execute(text("""
                ALTER TABLE campaign
                ALTER COLUMN interval_minutes TYPE DOUBLE PRECISION
                USING interval_minutes::double precision
            """))
            conn.execute(text("""
                ALTER TABLE campaign
                ALTER COLUMN duration_minutes TYPE DOUBLE PRECISION
                USING duration_minutes::double precision
            """))
            # Column for individual job send times
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS scheduled_send_at TIMESTAMP"))
            # Column for initial calculated delay (WYSIWYG scheduling)
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS initial_delay_seconds INT"))
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS subject TEXT"))
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMP"))
            conn.execute(text("ALTER TABLE email_job ALTER COLUMN status SET DEFAULT 'queued'"))
            conn.execute(text("UPDATE email_job SET status='queued' WHERE status='pending'"))
            conn.execute(text("UPDATE campaign SET status='running' WHERE status IN ('sending', 'processing')"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_email_job_campaign ON email_job(campaign_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_email_job_to_email ON email_job(to_email)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_campaign_status_sched ON campaign(status, scheduled_for)"))
    except Exception as e:
        print(f"Schema update error (ignored if matches): {e}")


def parse_to_naive_utc(date_str: str) -> datetime:
    """Parses ISO date string and converts to naive UTC datetime (for DB)"""
    try:
        if date_str.endswith("Z"):
            date_str = date_str[:-1] + "+00:00"
        dt = datetime.fromisoformat(date_str)
        # If naive, assume it's already what user meant (or maybe local? risky).
        # Assuming frontend sends valid ISO with TZ or UTC Z.
        if dt.tzinfo is not None:
             dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        raise HTTPException(400, "Invalid date format")

def ensure_utc(dt: datetime) -> Optional[datetime]:
    if dt is None: return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt

@app.get("/api/dashboard")
def list_campaigns():
    with engine.begin() as conn:
        campaigns = conn.execute(text("""
            SELECT 
                c.id, 
                c.subject, 
                c.created_at,
                c.status,
                c.scheduled_for,
                COUNT(j.id) as total_jobs,
                COUNT(CASE WHEN j.status = 'sent' THEN 1 END) as sent_jobs,
                COUNT(CASE WHEN j.status = 'failed' THEN 1 END) as failed_jobs
            FROM campaign c
            LEFT JOIN email_job j ON c.id = j.campaign_id
            GROUP BY c.id
            ORDER BY c.created_at DESC
        """)).mappings().all()
        
        results = []
        for c in campaigns:
            d = dict(c)
            d['created_at'] = ensure_utc(d['created_at'])
            d['scheduled_for'] = ensure_utc(d.get('scheduled_for'))
            results.append(d)
        return results

@app.get("/api/history")
def get_history(email: str):
    with engine.begin() as conn:
        jobs = conn.execute(text("""
            SELECT 
                j.id, 
                j.campaign_id, 
                c.subject, 
                j.status, 
                j.sent_at, 
                j.created_at
            FROM email_job j
            JOIN campaign c ON j.campaign_id = c.id
            WHERE j.to_email = :email
            ORDER BY j.created_at DESC
        """), {"email": email}).mappings().all()
        
        results = []
        for j in jobs:
            d = dict(j)
            d['created_at'] = ensure_utc(d['created_at'])
            d['sent_at'] = ensure_utc(d['sent_at'])
            results.append(d)
        return results

# ... (skip Presets)

@app.get("/api/batches/{campaign_id}")
def get_campaign(campaign_id: int):
    with engine.begin() as conn:
        c = conn.execute(text("""
            SELECT id, subject, body, cc_emails, created_at, scheduled_for, status,
                   send_mode, interval_minutes, interval_variance_seconds,
                   duration_minutes, duration_variance_minutes,
                   delay_seconds, delay_variance_seconds, delay_override_seconds
            FROM campaign WHERE id=:id
        """), {"id": campaign_id}).fetchone()
        if not c:
            raise HTTPException(404, "Nie znaleziono kampanii")
        jobs = conn.execute(text("""
          SELECT id, to_email, subject, file_path, status, attempts, last_error, sent_at, scheduled_send_at, initial_delay_seconds
          FROM email_job WHERE campaign_id=:id ORDER BY id
        """), {"id": campaign_id}).mappings().all()
        
        jobs_list = []
        for j in jobs:
            job_dict = dict(j)
            job_dict['scheduled_send_at'] = ensure_utc(job_dict.get('scheduled_send_at'))
            jobs_list.append(job_dict)
        
        return {
            "campaign": {
                "id": c.id, 
                "subject": c.subject, 
                "body": c.body, 
                "cc_emails": c.cc_emails, 
                "status": c.status,
                "created_at": ensure_utc(c.created_at),
                "scheduled_for": ensure_utc(c.scheduled_for),
                "send_mode": c.send_mode or "at_once",
                "interval_minutes": c.interval_minutes,
                "interval_variance_seconds": c.interval_variance_seconds,
                "duration_minutes": c.duration_minutes,
                "duration_variance_minutes": c.duration_variance_minutes,
                "delay_seconds": c.delay_seconds,
                "delay_variance_seconds": c.delay_variance_seconds,
                "delay_override_seconds": c.delay_override_seconds
            },
            "jobs": jobs_list
        }

@app.get("/api/campaigns/{campaign_id}/state")
def get_campaign_state(campaign_id: int):
    state = get_state(campaign_id)
    if not state:
        state = rebuild_state_from_db(campaign_id)
    return {**state, "server_now_ms": str(now_ms())}

@app.get("/api/countdown")
def get_countdown(campaign_id: int):
    state = get_state(campaign_id)
    if not state:
        state = rebuild_state_from_db(campaign_id)

    server_now = now_ms()
    ends_at = int(state.get("wait_until_ts") or 0)
    status = state.get("status") or "unknown"

    if ends_at <= server_now:
        if status in ("done", "cancelled"):
            status = "ended"
        else:
            status = "idle"

    return {
        "endsAt": ends_at,
        "serverNow": server_now,
        "status": status
    }

@app.get("/api/campaigns/{campaign_id}/events")
async def stream_campaign_events(campaign_id: int, request: Request):
    # Ensure campaign exists
    with engine.begin() as conn:
        exists = conn.execute(text("SELECT 1 FROM campaign WHERE id=:id"), {"id": campaign_id}).fetchone()
        if not exists:
            raise HTTPException(404, "Nie znaleziono kampanii")

    stream_key = campaign_events_key(campaign_id)
    last_id = request.headers.get("Last-Event-ID") or "0-0"

    async def event_generator():
        nonlocal last_id
        # Send last 50 events as backlog (offload blocking call)
        backlog = await asyncio.to_thread(redis_conn.xrevrange, stream_key, "+", "-", 50)
        for event_id, data in reversed(backlog):
            payload = data.get("payload")
            event_type = data.get("type", "event")
            event_data = {
                "id": event_id,
                "ts": data.get("ts"),
                "type": event_type,
                "campaign_id": data.get("campaign_id"),
                "email_id": data.get("email_id") or None,
                "payload": json.loads(payload) if payload else None,
            }
            last_id = event_id
            yield f"id: {event_id}\ndata: {json.dumps(event_data, ensure_ascii=False)}\n\n"

        while True:
            if await request.is_disconnected():
                break
            results = await asyncio.to_thread(redis_conn.xread, {stream_key: last_id}, count=50, block=5000)
            if not results:
                await asyncio.sleep(0.01)
                continue
            for _, entries in results:
                for event_id, data in entries:
                    payload = data.get("payload")
                    event_type = data.get("type", "event")
                    event_data = {
                        "id": event_id,
                        "ts": data.get("ts"),
                        "type": event_type,
                        "campaign_id": data.get("campaign_id"),
                        "email_id": data.get("email_id") or None,
                        "payload": json.loads(payload) if payload else None,
                    }
                    last_id = event_id
                    yield f"id: {event_id}\ndata: {json.dumps(event_data, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"}
    )

@app.get("/api/scheduled")
def list_scheduled():
    with engine.begin() as conn:
        campaigns = conn.execute(text("""
            SELECT id, subject, created_at, scheduled_for, status
            FROM campaign 
            WHERE status = 'scheduled'
            ORDER BY scheduled_for ASC
        """)).mappings().all()
        
        results = []
        for c in campaigns:
            item = dict(c)
            item['created_at'] = ensure_utc(item['created_at'])
            item['scheduled_for'] = ensure_utc(item['scheduled_for'])
            
            jobs = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": c.id}).scalar()
            item['total_jobs'] = jobs
            results.append(item)
            
        return results

@app.get("/api/scheduler/jobs")
def scheduler_jobs():
    # Backwards-compatible alias
    return list_scheduled()

@app.put("/api/jobs/{id}")
def update_email_job(
    id: int,
    to_email: str = Form(None),
    subject: str = Form(None),
):
    with engine.begin() as conn:
        job = conn.execute(text("""
            SELECT
                j.id,
                j.to_email,
                j.subject,
                j.file_sha256,
                c.status,
                c.subject AS campaign_subject,
                c.body AS campaign_body
            FROM email_job j
            JOIN campaign c ON c.id = j.campaign_id
            WHERE j.id=:id
        """), {"id": id}).mappings().fetchone()
        if not job:
            raise HTTPException(404, "Job not found")
        if job["status"] != "scheduled":
            raise HTTPException(409, "Edycja adresatów możliwa tylko przed startem kampanii")

        if to_email is None and subject is None:
            return {"ok": True}

        normalized_to_email = job["to_email"]
        if to_email is not None:
            normalized_to_email = normalize_email_address(to_email)
            if not is_valid_email_address(normalized_to_email):
                raise HTTPException(400, "Nieprawidłowy email")
            if list_unverified_emails([normalized_to_email]):
                raise HTTPException(400, f"Email nie jest zweryfikowany: {normalized_to_email}")

        normalized_subject = job["subject"]
        if subject is not None:
            stripped_subject = subject.strip()
            normalized_subject = stripped_subject or None

        effective_subject_for_fingerprint = normalized_subject or job["campaign_subject"]
        new_fingerprint = fingerprint(
            normalized_to_email,
            effective_subject_for_fingerprint,
            job["campaign_body"],
            job["file_sha256"],
        )

        try:
            conn.execute(
                text("""
                    UPDATE email_job
                    SET to_email=:email, subject=:subject, fingerprint=:fp
                    WHERE id=:id
                """),
                {
                    "email": normalized_to_email,
                    "subject": normalized_subject,
                    "fp": new_fingerprint,
                    "id": id,
                },
            )
        except IntegrityError:
            raise HTTPException(409, "Istnieje już identyczny adresat dla tego pliku i tematu")

    return {"ok": True}



def normalize_polish(text: str) -> str:
    mapping = {
        'ą': 'a', 'ć': 'c', 'ę': 'e', 'ł': 'l', 'ń': 'n', 
        'ó': 'o', 'ś': 's', 'ź': 'z', 'ż': 'z',
        'Ą': 'A', 'Ć': 'C', 'Ę': 'E', 'Ł': 'L', 'Ń': 'N', 
        'Ó': 'O', 'Ś': 'S', 'Ź': 'Z', 'Ż': 'Z'
    }
    for k, v in mapping.items():
        text = text.replace(k, v)
    return text

def parse_filename_to_email_local_part(name: str) -> str:
    # Strip directory and extension
    name = os.path.basename(name)
    base = name.rsplit(".", 1)[0]
    
    # Format: nazwa_nazwisko imie.xlsx
    # - ostatnia _ oddziela nazwę od nazwiska
    # - spacja (jeśli jest za _) oddziela nazwisko od imienia
    last_underscore = base.rfind('_')
    
    if last_underscore != -1:
        last_space = base.rfind(' ')
        
        if last_space > last_underscore:
            # Format: xxx_nazwisko imie - spacja jest za podłogą
            raw_surname = base[last_underscore+1:last_space].strip()
            raw_name = base[last_space+1:].strip()
        else:
            # Format: xxx_nazwisko (bez imienia)
            raw_surname = base[last_underscore+1:].strip()
            raw_name = ''
        
        # Normalize and lower
        safe_name = normalize_polish(raw_name).lower().strip() if raw_name else ''
        safe_surname = normalize_polish(raw_surname).lower().strip() if raw_surname else ''
        
        # Build local_part only from non-empty parts
        if safe_name and safe_surname:
            local_part = f"{safe_name}.{safe_surname}"
        elif safe_name:
            local_part = safe_name
        elif safe_surname:
            local_part = safe_surname
        else:
            local_part = None
        
        # Validate characters just in case
        if local_part and re.fullmatch(r"[a-z0-9._+-]+", local_part):
            return local_part

    # Fallback to old behavior
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", base):
        # Depending on strictness, we might want to try to sanitize 'base' too?
        # But 'sanitize_base' previously raised ValueError. 
        # Let's clean 'base' from Polish chars as a best effort before validation
        base = normalize_polish(base)
        
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", base):
        raise ValueError(f"Nieprawidłowa nazwa pliku jako lokalna część e-maila: {base}")
    return base

def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

async def save_upload_file_limited(upload: UploadFile, save_path: str, max_bytes: int) -> tuple[int, str]:
    size = 0
    h = hashlib.sha256()
    with open(save_path, "wb") as out:
        while True:
            chunk = await upload.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            if size > max_bytes:
                out.close()
                try:
                    os.remove(save_path)
                except FileNotFoundError:
                    pass
                raise HTTPException(
                    413,
                    f"Plik '{upload.filename}' przekracza limit {MAX_FILE_SIZE_MB} MB",
                )
            h.update(chunk)
            out.write(chunk)
    return size, h.hexdigest()

def fingerprint(to_email: str, subject: str, body: str, file_sha: str) -> str:
    h = hashlib.sha256()
    h.update(to_email.encode("utf-8"))
    h.update(b"\0")
    h.update(subject.encode("utf-8"))
    h.update(b"\0")
    h.update(body.encode("utf-8"))
    h.update(b"\0")
    h.update(file_sha.encode("utf-8"))
    return h.hexdigest()

@app.get("/api/cc-history")
def cc_history():
    with engine.begin() as conn:
        rows = conn.execute(text("""
            SELECT cc_emails
            FROM campaign
            WHERE cc_emails IS NOT NULL AND cc_emails <> ''
            ORDER BY created_at DESC
            LIMIT 200
        """)).fetchall()

    emails: List[str] = []
    seen = set()
    for (cc_emails,) in rows:
        parts = re.split(r"[,\s;]+", cc_emails or "")
        for email in parts:
            email = email.strip()
            if not email:
                continue
            if email in seen:
                continue
            if is_valid_email_address(email):
                seen.add(email)
                emails.append(email)
    return emails

@app.get("/api/config")
def get_config():
    return {"domain": DOMAIN}

@app.post("/api/parse-emails")
def parse_emails(filenames: List[str] = Query(...)):
    """Parse filenames and return suggested emails"""
    result = {}
    for name in filenames:
        try:
            local_part = parse_filename_to_email_local_part(name)
            result[name] = f"{local_part}@{DOMAIN}"
        except ValueError:
            result[name] = ""
    return result


class VerifiedEmailsCheckRequest(BaseModel):
    emails: List[str] = []


class VerifiedEmailCreateRequest(BaseModel):
    email: str


@app.post("/api/verified-emails/check")
def check_verified_emails(payload: VerifiedEmailsCheckRequest):
    requested_emails: List[str] = []
    seen = set()

    for raw_email in payload.emails or []:
        email = normalize_email_address(raw_email)
        if not email or not is_valid_email_address(email):
            continue
        if email in seen:
            continue
        seen.add(email)
        requested_emails.append(email)

    if not requested_emails:
        return {"statuses": {}, "verified_emails": []}

    with engine.begin() as conn:
        verified_rows = conn.execute(
            text("SELECT email FROM verified_email WHERE email = ANY(:emails)"),
            {"emails": requested_emails}
        ).scalars().all()

    verified_set = set(verified_rows)
    statuses = {email: email in verified_set for email in requested_emails}

    return {
        "statuses": statuses,
        "verified_emails": [email for email in requested_emails if email in verified_set]
    }


@app.post("/api/verified-emails")
def add_verified_email(payload: VerifiedEmailCreateRequest):
    email = normalize_email_address(payload.email)
    if not is_valid_email_address(email):
        raise HTTPException(400, "Nieprawidłowy email")

    with engine.begin() as conn:
        result = conn.execute(
            text("""
                INSERT INTO verified_email(email)
                VALUES(:email)
                ON CONFLICT (email) DO NOTHING
            """),
            {"email": email}
        )

    return {
        "ok": True,
        "email": email,
        "added": (result.rowcount or 0) > 0,
    }


@app.get("/api/verified-emails")
def list_verified_emails():
    with engine.begin() as conn:
        rows = conn.execute(text("""
            SELECT email, created_at
            FROM verified_email
            ORDER BY created_at DESC, email ASC
            LIMIT 1000
        """)).mappings().all()

    return [
        {
            "email": row["email"],
            "created_at": ensure_utc(row["created_at"]),
        }
        for row in rows
    ]


@app.delete("/api/verified-emails")
def delete_verified_email(email: str):
    normalized_email = normalize_email_address(email)
    if not is_valid_email_address(normalized_email):
        raise HTTPException(400, "Nieprawidłowy email")

    with engine.begin() as conn:
        result = conn.execute(
            text("DELETE FROM verified_email WHERE email = :email"),
            {"email": normalized_email}
        )

    return {
        "ok": True,
        "email": normalized_email,
        "deleted": (result.rowcount or 0) > 0,
    }

# Pre-upload files endpoint - uploads before campaign creation
@app.post("/api/pre-upload")
async def pre_upload_file(
    file: UploadFile = File(...),
    temp_id: str = Form(...)
):
    """Upload a single file to temp storage before campaign creation"""
    import uuid
    
    temp_dir = os.path.join(UPLOAD_DIR, "temp")
    os.makedirs(temp_dir, exist_ok=True)
    existing_temp = sum(1 for entry in os.scandir(temp_dir) if entry.is_file())
    if existing_temp >= MAX_TEMP_FILES:
        raise HTTPException(429, "Za dużo plików tymczasowych")

    safe_name = normalize_storage_filename(file.filename, "upload")
    ext = os.path.splitext(safe_name)[1]
    upload_id = f"{uuid.uuid4().hex}{ext}"
    save_path = os.path.join(temp_dir, upload_id)
    
    # Read file content and save with per-file limit
    size, file_sha = await save_upload_file_limited(file, save_path, MAX_FILE_SIZE_BYTES)
    
    # Parse email from filename
    try:
        local_part = parse_filename_to_email_local_part(file.filename)
        email = f"{local_part}@{DOMAIN}"
    except ValueError:
        email = ""
    
    return {
        "upload_id": upload_id,
        "original_name": file.filename,
        "size": size,
        "sha256": file_sha,
        "email": email,
    }

# Calculate delay times for files with variance
@app.post("/api/calculate-delays")
def calculate_delays(
    file_count: int,
    send_mode: str,
    interval_minutes: float = 2,
    interval_variance_seconds: int = 30,
    duration_minutes: float = 40,
    duration_variance_seconds: int = 30
):
    """Calculate delay times with variance for each file"""
    if file_count < 0 or file_count > MAX_DELAY_FILE_COUNT:
        raise HTTPException(400, "Zbyt duża liczba plików")
    import random
    
    delays = []
    is_valid = True
    validation_error = None
    
    if send_mode == 'at_once' or file_count <= 1:
        # All at once - no delays
        delays = [0] * file_count
    elif send_mode == 'interval':
        # Fixed interval with variance
        base_seconds = int(round(interval_minutes * 60))
        
        # Validate: variance cannot be larger than interval
        if interval_variance_seconds > base_seconds:
            is_valid = False
            validation_error = "Wariancja jest za duża dla wybranego interwału"
        
        cumulative_seconds = 0
        for i in range(file_count):
            if i == 0:
                delays.append(0)
            else:
                # Add variance
                variance = random.randint(-interval_variance_seconds, interval_variance_seconds)
                actual_seconds = max(0, base_seconds + variance)
                cumulative_seconds += actual_seconds
                delays.append(cumulative_seconds)
                
    elif send_mode == 'duration':
        # Spread over duration with variance
        total_seconds = int(round(duration_minutes * 60))
        
        if file_count > 1:
            # Divide total time by number of intervals (file_count - 1)
            base_interval = total_seconds / (file_count - 1)
            
            # Validate: variance per interval cannot be larger than base interval
            if duration_variance_seconds > base_interval:
                is_valid = False
                validation_error = "Wariancja jest za duża dla wybranego czasu"
            
            cumulative_seconds = 0
            for i in range(file_count):
                if i == 0:
                    delays.append(0)
                else:
                    # Add variance to each interval
                    variance = random.randint(-duration_variance_seconds, duration_variance_seconds)
                    actual_interval = max(0, base_interval + variance)
                    cumulative_seconds += actual_interval
                    delays.append(int(cumulative_seconds))
        else:
            delays = [0]
    
    # Return formatted delays with validation info
    result = []
    for i, delay_seconds in enumerate(delays):
        minutes = int(delay_seconds) // 60
        seconds = int(delay_seconds) % 60
        result.append({
            "index": i,
            "delay_seconds": int(delay_seconds),
            "delay_formatted": f"{minutes}:{seconds:02d}" if i > 0 else "Start",
            "wait_from_previous": int(delays[i] - delays[i-1]) if i > 0 else 0
        })
    
    return {
        "delays": result,
        "is_valid": is_valid,
        "validation_error": validation_error
    }

@app.get("/health")
def health():
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        redis_conn.ping()
    except Exception:
        raise HTTPException(503, "Zależność niedostępna")
    return {"ok": True}

# UWAGA: Zduplikowany endpoint /api/dashboard został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~164)

# UWAGA: Zduplikowany endpoint /api/history został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~188)

class PresetCreate(BaseModel):
    name: str
    subject: str
    body: str
    cc_emails: str = ""

@app.get("/api/presets")
def list_presets():
    with engine.begin() as conn:
        presets = conn.execute(text("SELECT id, name, subject, body, cc_emails, created_at FROM presets ORDER BY name")).mappings().all()
        return [dict(p) for p in presets]

@app.post("/api/presets")
def create_preset(p: PresetCreate):
    with engine.begin() as conn:
        conn.execute(
            text("INSERT INTO presets (name, subject, body, cc_emails) VALUES (:name, :subject, :body, :cc_emails)"),
            {"name": p.name, "subject": p.subject, "body": sanitize_html(p.body), "cc_emails": normalize_cc_or_400(p.cc_emails)}
        )
    return {"ok": True}

@app.delete("/api/presets/{preset_id}")
def delete_preset(preset_id: int):
    with engine.begin() as conn:
        conn.execute(
            text("DELETE FROM presets WHERE id = :id"),
            {"id": preset_id}
        )
    return {"ok": True}

# UWAGA: Zduplikowany endpoint /api/batches/{campaign_id} został usunięty
# Poprawna wersja z ensure_utc(), scheduled_for i status znajduje się powyżej (linia ~215)

@app.get("/api/download/{job_id}")
def download_file(job_id: int):
    with engine.begin() as conn:
        job = conn.execute(text("SELECT file_path FROM email_job WHERE id = :id"), {"id": job_id}).fetchone()
        if not job:
            raise HTTPException(404, "Nie znaleziono zadania")
        
        if not path_is_within(UPLOAD_DIR, job.file_path) or not os.path.isfile(job.file_path):
            raise HTTPException(404, "Plik nie istnieje na serwerze")
            
        filename = os.path.basename(job.file_path)
        return FileResponse(job.file_path, filename=filename)

# UWAGA: Zduplikowany endpoint /api/scheduled został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~239)

@app.delete("/api/campaigns/{id}")
def delete_campaign(id: int):
    with engine.begin() as conn:
        # Check if exists
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        
        # Soft delete
        conn.execute(text("UPDATE campaign SET status='cancelled' WHERE id=:id"), {"id": id})
        # Mark queued jobs as cancelled
        conn.execute(text("""
            UPDATE email_job
            SET status='cancelled'
            WHERE campaign_id=:id AND status IN ('queued', 'pending')
        """), {"id": id})

    # Update Redis state/queue
    redis_conn.delete(campaign_queue_key(id))
    redis_conn.hset(campaign_state_key(id), mapping={
        "status": "cancelled",
        "phase": "idle",
        "current_email_id": "",
        "wait_until_ts": "0",
    })
    redis_conn.zrem(schedule_zset_key(), str(id))
    emit_event(id, "campaign_cancelled")
        
    return {"ok": True}

@app.put("/api/campaigns/{id}")
def update_campaign(
    id: int, 
    subject: str = Form(None), 
    body: str = Form(None), 
    cc_emails: str = Form(None),
    send_mode: str = Form(None),
    interval_minutes: float = Form(None),
    interval_variance_seconds: int = Form(None),
    duration_minutes: float = Form(None),
    duration_variance_minutes: int = Form(None),
    duration_variance_seconds: int = Form(None),
    delay_seconds: int = Form(None),
    delay_variance_seconds: int = Form(None)
):
    with engine.begin() as conn:
        c = conn.execute(text("""
            SELECT status, subject, send_mode, interval_minutes, interval_variance_seconds,
                   duration_minutes, duration_variance_minutes,
                   delay_seconds, delay_variance_seconds
            FROM campaign WHERE id=:id
        """), {"id": id}).mappings().fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")

        if c["status"] != "scheduled":
            # Only delay override is allowed while running/paused
            if any(v is not None for v in [subject, body, cc_emails, send_mode, interval_minutes,
                                           interval_variance_seconds, duration_minutes, duration_variance_minutes,
                                           duration_variance_seconds, delay_seconds, delay_variance_seconds]):
                raise HTTPException(409, "Edycja treści możliwa tylko przed startem kampanii")
        
        updates = []
        params = {"id": id}
        
        if subject is not None:
            updates.append("subject=:subject")
            params["subject"] = subject
            
        if body is not None:
            updates.append("body=:body")
            params["body"] = sanitize_html(body)
            
        if cc_emails is not None:
            updates.append("cc_emails=:cc_emails")
            params["cc_emails"] = normalize_cc_or_400(cc_emails)
        
        # Send mode updates
        if send_mode is not None:
            updates.append("send_mode=:send_mode")
            params["send_mode"] = send_mode
            
        if interval_minutes is not None:
            updates.append("interval_minutes=:interval_minutes")
            params["interval_minutes"] = interval_minutes
            
        if interval_variance_seconds is not None:
            updates.append("interval_variance_seconds=:interval_variance_seconds")
            params["interval_variance_seconds"] = interval_variance_seconds
            
        if duration_minutes is not None:
            updates.append("duration_minutes=:duration_minutes")
            params["duration_minutes"] = duration_minutes
            
        if duration_variance_seconds is not None:
            updates.append("duration_variance_minutes=:duration_variance_minutes")
            params["duration_variance_minutes"] = duration_variance_seconds
        elif duration_variance_minutes is not None:
            updates.append("duration_variance_minutes=:duration_variance_minutes")
            params["duration_variance_minutes"] = duration_variance_minutes

        if delay_seconds is not None:
            updates.append("delay_seconds=:delay_seconds")
            params["delay_seconds"] = delay_seconds

        if delay_variance_seconds is not None:
            updates.append("delay_variance_seconds=:delay_variance_seconds")
            params["delay_variance_seconds"] = delay_variance_seconds
            
        if updates:
            sql = f"UPDATE campaign SET {', '.join(updates)} WHERE id=:id"
            conn.execute(text(sql), params)

        if subject is not None:
            conn.execute(text("""
                UPDATE email_job
                SET subject=:new_subject
                WHERE campaign_id=:id
                  AND (subject IS NULL OR subject=:old_subject)
            """), {
                "id": id,
                "new_subject": subject,
                "old_subject": c["subject"],
            })

        # Recalculate delay config if delay_seconds not explicitly provided
        if c["status"] == "scheduled":
            total_count = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": id}).scalar()
            # Use updated values where provided, otherwise existing
            effective_send_mode = send_mode or c["send_mode"] or "at_once"
            effective_interval_minutes = interval_minutes if interval_minutes is not None else c["interval_minutes"]
            effective_interval_variance_seconds = interval_variance_seconds if interval_variance_seconds is not None else c["interval_variance_seconds"]
            effective_duration_minutes = duration_minutes if duration_minutes is not None else c["duration_minutes"]
            effective_duration_variance_seconds = (
                duration_variance_seconds
                if duration_variance_seconds is not None
                else (duration_variance_minutes if duration_variance_minutes is not None else c["duration_variance_minutes"])
            )
            effective_delay_seconds = delay_seconds if delay_seconds is not None else c["delay_seconds"]
            effective_delay_variance_seconds = delay_variance_seconds if delay_variance_seconds is not None else c["delay_variance_seconds"]

            delay_cfg = compute_delay_config(
                total_count=total_count,
                send_mode=effective_send_mode,
                interval_minutes=effective_interval_minutes,
                interval_variance_seconds=effective_interval_variance_seconds,
                duration_minutes=effective_duration_minutes,
                duration_variance_seconds=effective_duration_variance_seconds,
                delay_seconds=effective_delay_seconds,
                delay_variance_seconds=effective_delay_variance_seconds,
            )
            conn.execute(text("""
                UPDATE campaign SET delay_seconds=:ds, delay_variance_seconds=:dvs WHERE id=:id
            """), {"ds": delay_cfg["delay_seconds"], "dvs": delay_cfg["delay_variance_seconds"], "id": id})

    return {"ok": True}

@app.put("/api/campaigns/{id}/job_delays")
def update_job_delays(id: int, job_delays: str = Form(...)): # JSON: {job_id: seconds}
    import json
    try:
        delays = json.loads(job_delays) # { "123": 45, "124": 90 }
    except json.JSONDecodeError:
        raise HTTPException(400, "Invalid JSON")
        
    with engine.begin() as conn:
        status = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).scalar()
        if status != "scheduled":
            raise HTTPException(409, "Edycja opóźnień możliwa tylko przed startem kampanii")
        for jid, sec in delays.items():
            conn.execute(text("UPDATE email_job SET initial_delay_seconds=:sec WHERE id=:jid AND campaign_id=:cid"),
                         {"sec": sec, "jid": jid, "cid": id})
    return {"ok": True}

@app.put("/api/campaigns/{id}/reschedule")
def reschedule_campaign(id: int, start_date: str = Form(...)): # expecting ISO string or similar
    # Parse date
    dt = parse_to_naive_utc(start_date)

    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        if c.status != "scheduled":
            raise HTTPException(409, "Przesunięcie możliwe tylko przed startem kampanii")

        conn.execute(text("""
            UPDATE campaign SET scheduled_for=:dt, status='scheduled' WHERE id=:id
        """), {"dt": dt, "id": id})

    redis_conn.zadd(schedule_zset_key(), {str(id): int(dt.replace(tzinfo=timezone.utc).timestamp() * 1000)})
    redis_conn.hset(campaign_state_key(id), mapping={
        "status": "scheduled",
        "phase": "idle",
        "wait_until_ts": "0",
        "current_email_id": "",
    })
    emit_event(id, "campaign_rescheduled", payload={"start_ts": int(dt.replace(tzinfo=timezone.utc).timestamp() * 1000)})
        
    return {"ok": True}

@app.post("/api/campaigns/{id}/pause")
def pause_campaign(id: int):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        if c.status not in ("running", "paused", "sending", "processing"):
            raise HTTPException(409, "Nie można wstrzymać kampanii w tym stanie")
        conn.execute(text("UPDATE campaign SET status='paused' WHERE id=:id"), {"id": id})

    redis_conn.hset(campaign_state_key(id), mapping={"status": "paused"})
    emit_event(id, "campaign_paused")
    return {"ok": True}

@app.post("/api/campaigns/{id}/resume")
def resume_campaign(id: int):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        if c.status != "paused":
            raise HTTPException(409, "Kampania nie jest wstrzymana")
        conn.execute(text("UPDATE campaign SET status='running' WHERE id=:id"), {"id": id})

    redis_conn.hset(campaign_state_key(id), mapping={"status": "running"})
    emit_event(id, "campaign_resumed")
    return {"ok": True}

@app.put("/api/campaigns/{id}/delay")
def update_campaign_delay(
    id: int,
    delay_seconds: int = Form(...),
    delay_variance_seconds: Optional[int] = Form(None)
):
    delay_seconds = max(0, int(delay_seconds))
    delay_variance_seconds = max(0, int(delay_variance_seconds or 0))

    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")

        if c.status == "scheduled":
            conn.execute(text("""
                UPDATE campaign
                SET delay_seconds=:ds, delay_variance_seconds=:dvs, delay_override_seconds=NULL
                WHERE id=:id
            """), {"ds": delay_seconds, "dvs": delay_variance_seconds, "id": id})
        else:
            conn.execute(text("""
                UPDATE campaign
                SET delay_override_seconds=:ds
                WHERE id=:id
            """), {"ds": delay_seconds, "id": id})

    # Update wait_until_ts if currently waiting
    state = get_state(id)
    if state and state.get("phase") == "waiting":
        wait_until = now_ms() + delay_seconds * 1000
        redis_conn.hset(campaign_state_key(id), mapping={"wait_until_ts": str(wait_until)})
        emit_event(id, "wait_started", payload={"wait_seconds": delay_seconds, "wait_until_ts": wait_until})

    emit_event(id, "delay_updated", payload={"delay_seconds": delay_seconds, "delay_variance_seconds": delay_variance_seconds})
    return {"ok": True}

@app.delete("/api/jobs/{id}")
def delete_job(id: int):
    with engine.begin() as conn:
        job = conn.execute(text("""
            SELECT j.id, j.campaign_id, c.status
            FROM email_job j
            JOIN campaign c ON c.id = j.campaign_id
            WHERE j.id=:id
        """), {"id": id}).mappings().fetchone()
        if not job:
            raise HTTPException(404, "Nie znaleziono zadania")
        if job["status"] != "scheduled":
            raise HTTPException(409, "Usuwanie adresatów możliwe tylko przed startem kampanii")

        conn.execute(text("UPDATE email_job SET status='cancelled' WHERE id=:id"), {"id": id})

    redis_conn.lrem(campaign_queue_key(job["campaign_id"]), 0, str(id))
    with engine.begin() as conn:
        campaign_row = conn.execute(text("""
            SELECT send_mode, interval_minutes, interval_variance_seconds,
                   duration_minutes, duration_variance_minutes,
                   delay_seconds, delay_variance_seconds
            FROM campaign WHERE id=:id
        """), {"id": job["campaign_id"]}).mappings().fetchone()
        total_count = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": job["campaign_id"]}).scalar()
        delay_cfg = compute_delay_config(
            total_count=total_count,
            send_mode=campaign_row["send_mode"] or "at_once",
            interval_minutes=campaign_row["interval_minutes"],
            interval_variance_seconds=campaign_row["interval_variance_seconds"],
            duration_minutes=campaign_row["duration_minutes"],
            duration_variance_seconds=campaign_row["duration_variance_minutes"],
            delay_seconds=campaign_row["delay_seconds"],
            delay_variance_seconds=campaign_row["delay_variance_seconds"],
        )
        conn.execute(text("""
            UPDATE campaign SET delay_seconds=:ds, delay_variance_seconds=:dvs WHERE id=:id
        """), {"ds": delay_cfg["delay_seconds"], "dvs": delay_cfg["delay_variance_seconds"], "id": job["campaign_id"]})
    rebuild_state_from_db(job["campaign_id"])
    emit_event(job["campaign_id"], "recipient_removed", email_id=id)
    return {"ok": True}

@app.post("/api/campaigns/{id}/files")
async def add_files_to_campaign(
    id: int, 
    files: List[UploadFile] = File(...),
    file_emails: Optional[str] = Form(None),
    file_subjects: Optional[str] = Form(None)
):
    import json
    
    custom_emails = {}
    if file_emails:
        try:
            custom_emails = json.loads(file_emails)
        except json.JSONDecodeError:
            pass

    custom_subjects = {}
    if file_subjects:
        try:
            custom_subjects = json.loads(file_subjects)
            if not isinstance(custom_subjects, dict):
                custom_subjects = {}
        except json.JSONDecodeError:
            pass

    if len(files) > MAX_FILES_PER_REQUEST:
        raise HTTPException(400, "Za dużo plików w jednej kampanii")

    candidate_recipients: List[str] = []
    for f in files:
        custom_email = custom_emails.get(f.filename)
        if custom_email:
            normalized_custom_email = normalize_email_address(custom_email)
            if not is_valid_email_address(normalized_custom_email):
                raise HTTPException(400, f"Nieprawidłowy email: {custom_email}")
            custom_emails[f.filename] = normalized_custom_email
            candidate_recipients.append(normalized_custom_email)
            continue
        try:
            local_part = parse_filename_to_email_local_part(f.filename)
            candidate_recipients.append(f"{local_part}@{DOMAIN}")
        except ValueError:
            # Invalid filename-based email will still be handled in processing loop.
            continue

    unverified = list_unverified_emails(candidate_recipients)
    if unverified:
        raise HTTPException(400, f"Niezweryfikowane maile: {', '.join(unverified)}")

    # Verify campaign exists
    with engine.begin() as conn:
         c = conn.execute(text("SELECT id, subject, body, status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
         if not c:
             raise HTTPException(404, "Kampania nie istnieje")
         if c.status != "scheduled":
              raise HTTPException(409, "Dodawanie adresatów możliwe tylko przed startem kampanii")
         campaign = c

    campaign_dir = os.path.join(UPLOAD_DIR, str(id))
    os.makedirs(campaign_dir, exist_ok=True)
    
    added = 0
    new_job_ids: List[int] = []
    # Process files similar to create_campaign
    for f in files:
         try:
            # Check if we have a custom email for this file
            custom_email = custom_emails.get(f.filename)
            custom_subject = custom_subjects.get(f.filename)
            job_subject = custom_subject.strip() if isinstance(custom_subject, str) and custom_subject.strip() else None

            if custom_email:
                to_email = custom_email
            else:
                local_part = parse_filename_to_email_local_part(f.filename)
                to_email = f"{local_part}@{DOMAIN}"
            
            try:
                save_path, _safe_name = dedupe_path(campaign_dir, f.filename)
            except HTTPException as e:
                logging.error(f"Invalid filename {f.filename}: {e.detail}")
                continue
            _, file_sha = await save_upload_file_limited(f, save_path, MAX_FILE_SIZE_BYTES)
            fp = fingerprint(to_email, job_subject or campaign.subject, campaign.body, file_sha)
            
            with engine.begin() as conn:
                job_id = conn.execute(text("""
                  INSERT INTO email_job(campaign_id, to_email, subject, file_path, file_sha256, fingerprint)
                  VALUES(:cid, :to, :subject, :path, :sha, :fp)
                  RETURNING id
                """), {
                    "cid": id,
                    "to": to_email,
                    "subject": job_subject,
                    "path": save_path,
                    "sha": file_sha,
                    "fp": fp
                }).scalar_one()
                new_job_ids.append(job_id)
            added += 1
         except Exception as e:
             logging.error(f"Failed to add file {f.filename}: {e}")
             pass
             
    if new_job_ids:
        redis_conn.rpush(campaign_queue_key(id), *[str(j) for j in new_job_ids])
        with engine.begin() as conn:
            campaign_row = conn.execute(text("""
                SELECT send_mode, interval_minutes, interval_variance_seconds,
                       duration_minutes, duration_variance_minutes,
                       delay_seconds, delay_variance_seconds
                FROM campaign WHERE id=:id
            """), {"id": id}).mappings().fetchone()
            total_count = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": id}).scalar()
            delay_cfg = compute_delay_config(
                total_count=total_count,
                send_mode=campaign_row["send_mode"] or "at_once",
                interval_minutes=campaign_row["interval_minutes"],
                interval_variance_seconds=campaign_row["interval_variance_seconds"],
                duration_minutes=campaign_row["duration_minutes"],
                duration_variance_seconds=campaign_row["duration_variance_minutes"],
                delay_seconds=campaign_row["delay_seconds"],
                delay_variance_seconds=campaign_row["delay_variance_seconds"],
            )
            conn.execute(text("""
                UPDATE campaign SET delay_seconds=:ds, delay_variance_seconds=:dvs WHERE id=:id
            """), {"ds": delay_cfg["delay_seconds"], "dvs": delay_cfg["delay_variance_seconds"], "id": id})
        rebuild_state_from_db(id)
        emit_event(id, "recipients_added", payload={"count": len(new_job_ids)})
    return {"added": added}

@app.post("/api/batches")
async def create_campaign(
    subject: str = Form(...),
    body: str = Form(...),
    cc_emails: Optional[str] = Form(None),
    scheduled_for: Optional[str] = Form(None),
    send_mode: Optional[str] = Form("at_once"),  # 'at_once', 'interval', 'duration'
    interval_minutes: Optional[float] = Form(None),
    interval_variance_seconds: Optional[int] = Form(None),
    duration_minutes: Optional[float] = Form(None),
    duration_variance_minutes: Optional[int] = Form(None),
    duration_variance_seconds: Optional[int] = Form(None),
    delay_seconds: Optional[int] = Form(None),
    delay_variance_seconds: Optional[int] = Form(None),
    files: Optional[List[UploadFile]] = File(None),
    file_emails: Optional[str] = Form(None),  # JSON string: {"filename": "email"}
    file_subjects: Optional[str] = Form(None),  # JSON string: {"filename": "subject"}
    file_delays: Optional[str] = Form(None),  # JSON string: {"filename": delay_seconds}
    preuploaded_files: Optional[str] = Form(None)  # JSON list of {upload_id, filename, email?, delay_seconds?}
):
    custom_emails = {}
    if file_emails:
        try:
            custom_emails = json.loads(file_emails)
        except json.JSONDecodeError:
            pass

    custom_delays = {}
    if file_delays:
        try:
            custom_delays = json.loads(file_delays)
        except json.JSONDecodeError:
            pass

    custom_subjects = {}
    if file_subjects:
        try:
            custom_subjects = json.loads(file_subjects)
            if not isinstance(custom_subjects, dict):
                custom_subjects = {}
        except json.JSONDecodeError:
            pass

    preuploads = []
    if preuploaded_files:
        try:
            preuploads = json.loads(preuploaded_files)
            if not isinstance(preuploads, list):
                raise ValueError()
        except (json.JSONDecodeError, ValueError):
            raise HTTPException(400, "Invalid preuploaded_files")

    files = files or []
    if len(files) + len(preuploads) > MAX_FILES_PER_REQUEST:
        raise HTTPException(400, "Za dużo plików w jednej kampanii")
    if not files and not preuploads:
        raise HTTPException(400, "Brak plików")

    candidate_recipients: List[str] = []

    for f in files:
        custom_email = custom_emails.get(f.filename)
        if custom_email:
            normalized_custom_email = normalize_email_address(custom_email)
            if not is_valid_email_address(normalized_custom_email):
                raise HTTPException(400, f"Nieprawidłowy email: {custom_email}")
            custom_emails[f.filename] = normalized_custom_email
            candidate_recipients.append(normalized_custom_email)
            continue
        try:
            local_part = parse_filename_to_email_local_part(f.filename)
            candidate_recipients.append(f"{local_part}@{DOMAIN}")
        except ValueError:
            # Invalid filename-based email will still be handled in processing loop.
            continue

    for item in preuploads:
        if not isinstance(item, dict):
            raise HTTPException(400, "Invalid preuploaded_files")
        original_name = item.get("filename") or item.get("original_name") or ""
        custom_email = item.get("email") or custom_emails.get(original_name)
        if custom_email:
            normalized_custom_email = normalize_email_address(custom_email)
            if not is_valid_email_address(normalized_custom_email):
                raise HTTPException(400, f"Nieprawidłowy email: {custom_email}")
            item["email"] = normalized_custom_email
            candidate_recipients.append(normalized_custom_email)
            continue
        try:
            local_part = parse_filename_to_email_local_part(original_name)
            candidate_recipients.append(f"{local_part}@{DOMAIN}")
        except ValueError:
            continue

    unverified = list_unverified_emails(candidate_recipients)
    if unverified:
        raise HTTPException(400, f"Niezweryfikowane maile: {', '.join(unverified)}")

    cc_emails = normalize_cc_or_400(cc_emails)

    scheduled_dt = None
    status = "running"
    if scheduled_for:
        scheduled_dt = parse_to_naive_utc(scheduled_for)
        if scheduled_dt > datetime.now(timezone.utc).replace(tzinfo=None):
            status = "scheduled"

    body = sanitize_html(body)
    effective_duration_variance_seconds = (
        duration_variance_seconds
        if duration_variance_seconds is not None
        else duration_variance_minutes
    )

    with engine.begin() as conn:
        campaign_id = conn.execute(
            text("""
                INSERT INTO campaign(
                    subject, body, cc_emails, status, scheduled_for,
                    send_mode, interval_minutes, interval_variance_seconds,
                    duration_minutes, duration_variance_minutes,
                    delay_seconds, delay_variance_seconds
                )
                VALUES(
                    :s, :b, :cc, :st, :dt,
                    :sm, :im, :ivs,
                    :dm, :dvm,
                    :ds, :dvs
                )
                RETURNING id
            """),
            {
                "s": subject,
                "b": body,
                "cc": cc_emails,
                "st": status,
                "dt": scheduled_dt,
                "sm": send_mode or "at_once",
                "im": interval_minutes,
                "ivs": interval_variance_seconds,
                "dm": duration_minutes,
                "dvm": effective_duration_variance_seconds,
                "ds": delay_seconds,
                "dvs": delay_variance_seconds,
            }
        ).scalar_one()

    campaign_dir = os.path.join(UPLOAD_DIR, str(campaign_id))
    os.makedirs(campaign_dir, exist_ok=True)

    created = 0
    skipped = 0
    job_ids: List[int] = []

    for f in files:
        custom_email = custom_emails.get(f.filename)
        custom_subject = custom_subjects.get(f.filename)
        job_subject = custom_subject.strip() if isinstance(custom_subject, str) and custom_subject.strip() else None

        if custom_email:
            to_email = custom_email
        else:
            try:
                local_part = parse_filename_to_email_local_part(f.filename)
                to_email = f"{local_part}@{DOMAIN}"
            except ValueError as e:
                with engine.begin() as conn:
                    conn.execute(text("""
                      INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint, status, last_error)
                      VALUES(:cid, :to, :fp, :sha, :finger, 'failed', :err)
                    """), {
                        "cid": campaign_id,
                        "to": "invalid",
                        "fp": f"invalid:{f.filename}",
                        "sha": "invalid",
                        "finger": hashlib.sha256(f"invalid:{campaign_id}:{f.filename}".encode()).hexdigest(),
                        "err": str(e)
                    })
                skipped += 1
                continue

        try:
            save_path, _safe_name = dedupe_path(campaign_dir, f.filename)
        except HTTPException as e:
            with engine.begin() as conn:
                conn.execute(text("""
                  INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint, status, last_error)
                  VALUES(:cid, :to, :fp, :sha, :finger, 'failed', :err)
                """), {
                    "cid": campaign_id,
                    "to": to_email,
                    "fp": f"invalid:{f.filename}",
                    "sha": "invalid",
                    "finger": hashlib.sha256(f"invalid:{campaign_id}:{f.filename}".encode()).hexdigest(),
                    "err": str(e.detail) if isinstance(e, HTTPException) else "Invalid filename"
                })
            skipped += 1
            continue

        _, file_sha = await save_upload_file_limited(f, save_path, MAX_FILE_SIZE_BYTES)
        fp = fingerprint(to_email, job_subject or subject, body, file_sha)

        try:
            with engine.begin() as conn:
                job_id = conn.execute(text("""
                  INSERT INTO email_job(campaign_id, to_email, subject, file_path, file_sha256, fingerprint, status)
                  VALUES(:cid, :to, :subject, :path, :sha, :fp, 'queued')
                  RETURNING id
                """), {
                    "cid": campaign_id,
                    "to": to_email,
                    "subject": job_subject,
                    "path": save_path,
                    "sha": file_sha,
                    "fp": fp
                }).scalar_one()

            initial_delay = custom_delays.get(f.filename)
            if initial_delay is not None:
                with engine.begin() as conn:
                    conn.execute(text("UPDATE email_job SET initial_delay_seconds=:sec WHERE id=:id"),
                                 {"sec": initial_delay, "id": job_id})

            created += 1
            job_ids.append(job_id)
        except IntegrityError:
            skipped += 1
            continue

    if preuploads:
        temp_dir = os.path.join(UPLOAD_DIR, "temp")
        temp_dir_abs = os.path.abspath(temp_dir)

        for item in preuploads:
            if not isinstance(item, dict):
                raise HTTPException(400, "Invalid preuploaded_files")
            upload_id = sanitize_upload_id(str(item.get("upload_id") or ""))
            original_name = item.get("filename") or item.get("original_name") or upload_id
            custom_email = item.get("email") or custom_emails.get(original_name)
            item_subject = item.get("subject") if isinstance(item, dict) else None
            custom_subject = item_subject if isinstance(item_subject, str) else custom_subjects.get(original_name)
            job_subject = custom_subject.strip() if isinstance(custom_subject, str) and custom_subject.strip() else None

            if custom_email:
                to_email = custom_email
            else:
                try:
                    local_part = parse_filename_to_email_local_part(original_name)
                    to_email = f"{local_part}@{DOMAIN}"
                except ValueError as e:
                    with engine.begin() as conn:
                        conn.execute(text("""
                          INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint, status, last_error)
                          VALUES(:cid, :to, :fp, :sha, :finger, 'failed', :err)
                        """), {
                            "cid": campaign_id,
                            "to": "invalid",
                            "fp": f"invalid:{original_name}",
                            "sha": "invalid",
                            "finger": hashlib.sha256(f"invalid:{campaign_id}:{original_name}".encode()).hexdigest(),
                            "err": str(e)
                        })
                    skipped += 1
                    temp_path = os.path.join(temp_dir, upload_id)
                    try:
                        if os.path.exists(temp_path):
                            os.remove(temp_path)
                    except FileNotFoundError:
                        pass
                    continue

            temp_path = os.path.join(temp_dir, upload_id)
            temp_path_abs = os.path.abspath(temp_path)
            if not temp_path_abs.startswith(temp_dir_abs + os.sep) or not os.path.exists(temp_path):
                raise HTTPException(400, "Nieprawidłowy plik tymczasowy")

            dest_path = None
            try:
                dest_path, _safe_name = dedupe_path(campaign_dir, original_name)
                file_sha = sha256_file(temp_path)
                fp = fingerprint(to_email, job_subject or subject, body, file_sha)
                shutil.move(temp_path, dest_path)

                with engine.begin() as conn:
                    job_id = conn.execute(text("""
                      INSERT INTO email_job(campaign_id, to_email, subject, file_path, file_sha256, fingerprint, status)
                      VALUES(:cid, :to, :subject, :path, :sha, :fp, 'queued')
                      RETURNING id
                    """), {
                        "cid": campaign_id,
                        "to": to_email,
                        "subject": job_subject,
                        "path": dest_path,
                        "sha": file_sha,
                        "fp": fp
                    }).scalar_one()

                initial_delay = item.get("delay_seconds") if isinstance(item, dict) else None
                if initial_delay is None:
                    initial_delay = custom_delays.get(original_name)
                if initial_delay is not None:
                    with engine.begin() as conn:
                        conn.execute(text("UPDATE email_job SET initial_delay_seconds=:sec WHERE id=:id"),
                                     {"sec": initial_delay, "id": job_id})

                created += 1
                job_ids.append(job_id)
            except IntegrityError:
                skipped += 1
                try:
                    if dest_path and os.path.exists(dest_path):
                        os.remove(dest_path)
                except FileNotFoundError:
                    pass
                try:
                    if os.path.exists(temp_path):
                        os.remove(temp_path)
                except FileNotFoundError:
                    pass
                continue
            except Exception as e:
                skipped += 1
                try:
                    if dest_path and os.path.exists(dest_path):
                        os.remove(dest_path)
                except FileNotFoundError:
                    pass
                try:
                    if os.path.exists(temp_path):
                        os.remove(temp_path)
                except FileNotFoundError:
                    pass
                logging.error(f"Failed to move preupload {upload_id}: {e}")
                continue

    # Recompute delay config if delay_seconds not explicitly provided
    total_for_delay = created + skipped
    if total_for_delay == 0:
        total_for_delay = len(files) + len(preuploads)
    delay_cfg = compute_delay_config(
        total_count=total_for_delay,
        send_mode=send_mode or "at_once",
        interval_minutes=interval_minutes,
        interval_variance_seconds=interval_variance_seconds,
        duration_minutes=duration_minutes,
        duration_variance_seconds=effective_duration_variance_seconds,
        delay_seconds=delay_seconds,
        delay_variance_seconds=delay_variance_seconds,
    )

    with engine.begin() as conn:
        conn.execute(text("""
            UPDATE campaign
            SET delay_seconds=:ds, delay_variance_seconds=:dvs
            WHERE id=:id
        """), {"ds": delay_cfg["delay_seconds"], "dvs": delay_cfg["delay_variance_seconds"], "id": campaign_id})

    # Redis setup
    if job_ids:
        redis_conn.rpush(campaign_queue_key(campaign_id), *[str(j) for j in job_ids])

    total_count = created + skipped
    state = init_campaign_state(
        campaign_id=campaign_id,
        status=status,
        total_count=total_count,
        sent_count=0,
        fail_count=skipped,
    )
    emit_event(campaign_id, "campaign_created", payload={"status": status})

    if status == "scheduled" and scheduled_dt:
        start_ts = int(scheduled_dt.replace(tzinfo=timezone.utc).timestamp() * 1000)
        redis_conn.zadd(schedule_zset_key(), {str(campaign_id): start_ts})
        emit_event(campaign_id, "campaign_scheduled", payload={"start_ts": start_ts})
    elif status == "running":
        emit_event(campaign_id, "campaign_started")

    return JSONResponse({
        "campaign_id": campaign_id,
        "created_jobs": created,
        "skipped_jobs": skipped,
        "status": status,
        "state": state,
    })
