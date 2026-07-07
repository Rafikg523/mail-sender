import os
import base64
import binascii
import time
import json
import random
import uuid
import logging
import mimetypes
import smtplib
import re
import threading
from html import unescape
from email.message import EmailMessage
from datetime import datetime, timezone

from sqlalchemy import create_engine, text
from redis import Redis

from shared.utils import (
    now_ms,
    campaign_queue_key,
    campaign_state_key,
    campaign_events_key,
)

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379/0")

SMTP_HOST = os.environ.get("SMTP_HOST", "")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "")
SMTP_PASS = os.environ.get("SMTP_PASS", "")
SMTP_FROM = os.environ.get("SMTP_FROM", "")
SMTP_STARTTLS = os.environ.get("SMTP_STARTTLS", "1") == "1"
SMTP_DISABLED = os.environ.get("SMTP_DISABLED", "0") == "1"

POLL_INTERVAL = float(os.environ.get("WORKER_POLL_INTERVAL", "0.5"))
LOCK_TTL_MS = int(os.environ.get("WORKER_LOCK_TTL_MS", "300000"))
SENDING_TIMEOUT_SECONDS = int(os.environ.get("SENDING_TIMEOUT_SECONDS", "300"))
MAX_RETRIES = int(os.environ.get("MAX_RETRIES", "3"))
RETRY_BASE_SECONDS = int(os.environ.get("RETRY_BASE_SECONDS", "30"))
RETRY_MAX_SECONDS = int(os.environ.get("RETRY_MAX_SECONDS", "300"))
DEFAULT_DELAY_SECONDS = int(os.environ.get("DEFAULT_DELAY_SECONDS", "0"))
DEFAULT_DELAY_VARIANCE_SECONDS = int(os.environ.get("DEFAULT_DELAY_VARIANCE_SECONDS", "0"))
EVENT_STREAM_MAXLEN = int(os.environ.get("EVENT_STREAM_MAXLEN", "1000"))
SMTP_IDLE_TIMEOUT_SECONDS = int(os.environ.get("SMTP_IDLE_TIMEOUT_SECONDS", "300"))
MAX_ERROR_LENGTH = int(os.environ.get("MAX_ERROR_LENGTH", "1000"))
GLOBAL_SEND_MIN_INTERVAL_MS = int(os.environ.get("GLOBAL_SEND_MIN_INTERVAL_MS", "0"))
GLOBAL_MAX_SENDS_PER_MINUTE = int(os.environ.get("GLOBAL_MAX_SENDS_PER_MINUTE", "0"))
GLOBAL_MAX_SENDS_PER_DAY = int(os.environ.get("GLOBAL_MAX_SENDS_PER_DAY", "0"))
WORKER_MAX_CAMPAIGN_THREADS = int(os.environ.get("WORKER_MAX_CAMPAIGN_THREADS", "0"))

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
redis_conn = Redis.from_url(REDIS_URL, decode_responses=True)

logging.basicConfig(level=logging.INFO)

def ensure_campaign_queue(campaign_id: int) -> None:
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


def emit_event(campaign_id: int, event_type: str, email_id: int | None = None, payload: dict | None = None) -> None:
    fields = {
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


def rebuild_state_from_db(campaign_id: int) -> dict:
    with engine.begin() as conn:
        campaign = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": campaign_id}).fetchone()
        if not campaign:
            return {}
        counts = conn.execute(text("""
            SELECT
                COUNT(*) AS total,
                COUNT(CASE WHEN status='sent' THEN 1 END) AS sent,
                COUNT(CASE WHEN status IN ('failed', 'cancelled') THEN 1 END) AS failed
            FROM email_job WHERE campaign_id=:id
        """), {"id": campaign_id}).mappings().fetchone()

    state = {
        "status": campaign.status,
        "phase": "idle",
        "current_email_id": "",
        "wait_until_ts": "0",
        "sent_count": str(counts["sent"] or 0),
        "fail_count": str(counts["failed"] or 0),
        "total_count": str(counts["total"] or 0),
        "last_error": "",
    }
    redis_conn.hset(campaign_state_key(campaign_id), mapping=state)
    return state


_smtp_conn: smtplib.SMTP | None = None
_smtp_last_used_ts: float = 0.0


def truncate_error(message: str | None) -> str:
    if not message:
        return ""
    msg = str(message)
    if len(msg) > MAX_ERROR_LENGTH:
        return msg[:MAX_ERROR_LENGTH]
    return msg



DATA_IMAGE_RE = re.compile(
    r"(<img\b[^>]*?\bsrc=['\"])(data:image/([a-zA-Z0-9.+-]+);base64,([^'\"]+))(['\"][^>]*>)",
    re.IGNORECASE,
)


def extract_inline_data_images(html_value: str) -> tuple[str, list[dict]]:
    inline_images = []

    def replace(match: re.Match) -> str:
        subtype = (match.group(3) or 'png').lower()
        encoded = re.sub(r'\s+', '', match.group(4) or '')
        try:
            data = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            logging.warning('Invalid inline data image skipped')
            return match.group(0)

        cid = f"inline-{uuid.uuid4().hex}@mail-sender"
        extension = 'jpg' if subtype == 'jpeg' else subtype.replace('+xml', '')
        inline_images.append({
            'cid': cid,
            'data': data,
            'subtype': subtype,
            'filename': f"inline-{len(inline_images) + 1}.{extension}",
        })
        return f"{match.group(1)}cid:{cid}{match.group(5)}"

    return DATA_IMAGE_RE.sub(replace, html_value or ''), inline_images


def html_to_text(html_value: str) -> str:
    if not html_value:
        return ""
    text = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", html_value)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    text = re.sub(r"\s+", " ", text)
    return unescape(text).strip()


def _close_smtp():
    global _smtp_conn
    if _smtp_conn is None:
        return
    try:
        _smtp_conn.quit()
    except Exception:
        try:
            _smtp_conn.close()
        except Exception:
            pass
    _smtp_conn = None


def _get_smtp_conn() -> smtplib.SMTP:
    global _smtp_conn, _smtp_last_used_ts
    now = time.time()
    if _smtp_conn and (now - _smtp_last_used_ts) > SMTP_IDLE_TIMEOUT_SECONDS:
        _close_smtp()
    if _smtp_conn is None:
        s = smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=30)
        s.ehlo()
        if SMTP_STARTTLS:
            s.starttls()
            s.ehlo()
        if SMTP_USER:
            s.login(SMTP_USER, SMTP_PASS)
        _smtp_conn = s
    else:
        try:
            _smtp_conn.noop()
        except Exception:
            _close_smtp()
            return _get_smtp_conn()
    _smtp_last_used_ts = now
    return _smtp_conn


def send_smtp(msg: EmailMessage):
    if SMTP_DISABLED:
        return
    try:
        conn = _get_smtp_conn()
        conn.send_message(msg)
    except Exception:
        _close_smtp()
        raise


def build_message(job: dict, campaign: dict) -> EmailMessage:
    msg = EmailMessage()
    msg["Subject"] = job.get("subject") or campaign["subject"]
    msg["From"] = SMTP_FROM
    msg["To"] = job["to_email"]
    if campaign.get("cc_emails"):
        msg["Cc"] = campaign["cc_emails"]
    html_body, inline_images = extract_inline_data_images(campaign["body"])
    plain_text = html_to_text(html_body)
    msg.set_content(plain_text, subtype="plain")
    msg.add_alternative(html_body, subtype="html")

    if inline_images:
        html_part = msg.get_payload()[-1]
        for image in inline_images:
            html_part.add_related(
                image["data"],
                maintype="image",
                subtype=image["subtype"],
                cid=f'<{image["cid"]}>',
                filename=image["filename"],
            )

    ctype, encoding = mimetypes.guess_type(job["file_path"])
    if not ctype:
        ctype = "application/octet-stream"
    maintype, subtype = ctype.split("/", 1)

    with open(job["file_path"], "rb") as f:
        data = f.read()

    filename = os.path.basename(job["file_path"])
    msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=filename)
    return msg


def acquire_lock(campaign_id: int) -> str | None:
    lock_key = f"campaign:{campaign_id}:lock"
    lock_id = str(uuid.uuid4())
    if redis_conn.set(lock_key, lock_id, nx=True, px=LOCK_TTL_MS):
        return lock_id
    return None


def release_lock(campaign_id: int, lock_id: str) -> None:
    lock_key = f"campaign:{campaign_id}:lock"
    lua = """
    if redis.call('get', KEYS[1]) == ARGV[1] then
        return redis.call('del', KEYS[1])
    end
    return 0
    """
    redis_conn.eval(lua, 1, lock_key, lock_id)


def fetch_running_campaigns() -> list[int]:
    with engine.begin() as conn:
        return conn.execute(text("SELECT id FROM campaign WHERE status IN ('running', 'sending', 'processing')"))\
            .scalars().all()


def get_campaign_status(campaign_id: int) -> str:
    with engine.begin() as conn:
        status = conn.execute(
            text("SELECT status FROM campaign WHERE id=:id"),
            {"id": campaign_id},
        ).scalar()
    return status or ""


def campaign_worker_loop(campaign_id: int, stop_event: threading.Event) -> None:
    logging.info("Campaign worker started: %s", campaign_id)
    while not stop_event.is_set():
        try:
            status = get_campaign_status(campaign_id)
            if status != "running":
                break
            process_campaign(campaign_id)
        except Exception as e:
            logging.exception("Campaign worker error (%s): %s", campaign_id, e)
        time.sleep(POLL_INTERVAL)
    logging.info("Campaign worker stopped: %s", campaign_id)


def compute_wait_seconds(campaign: dict) -> int:
    delay_override = campaign.get("delay_override_seconds")
    if delay_override is not None:
        return max(0, int(delay_override))

    delay_seconds = campaign.get("delay_seconds")
    if delay_seconds is None:
        delay_seconds = DEFAULT_DELAY_SECONDS
    variance = campaign.get("delay_variance_seconds")
    if variance is None:
        variance = DEFAULT_DELAY_VARIANCE_SECONDS

    wait = int(delay_seconds)
    if variance:
        wait = max(0, wait + random.randint(-int(variance), int(variance)))
    return max(0, wait)


def compute_wait_from_initial_delays(campaign_id: int, current_job_id: int, next_job_id: int) -> int | None:
    with engine.begin() as conn:
        rows = conn.execute(text("""
            SELECT id, initial_delay_seconds
            FROM email_job
            WHERE campaign_id=:cid AND id IN (:current, :next)
        """), {"cid": campaign_id, "current": current_job_id, "next": next_job_id}).mappings().all()
    delays = {row["id"]: row["initial_delay_seconds"] for row in rows}
    current_delay = delays.get(current_job_id)
    next_delay = delays.get(next_job_id)
    if current_delay is None or next_delay is None:
        return None
    try:
        return max(0, int(next_delay) - int(current_delay))
    except (TypeError, ValueError):
        return None


def reserve_global_send_slot() -> tuple[int, str]:
    if SMTP_DISABLED:
        return 0, ""
    if (
        GLOBAL_SEND_MIN_INTERVAL_MS <= 0
        and GLOBAL_MAX_SENDS_PER_MINUTE <= 0
        and GLOBAL_MAX_SENDS_PER_DAY <= 0
    ):
        return 0, ""
    now_ms_val = now_ms()
    now_s = int(time.time())
    minute_bucket = int(now_s // 60)
    day_bucket = int(now_s // 86400)
    minute_ttl_ms = max(1000, (60 - (now_s % 60)) * 1000)
    day_ttl_ms = max(1000, (86400 - (now_s % 86400)) * 1000)
    next_key = "global:send:next_ts"
    minute_key = f"global:send:minute:{minute_bucket}"
    day_key = f"global:send:day:{day_bucket}"
    lua = """
    local next_key = KEYS[1]
    local minute_key = KEYS[2]
    local day_key = KEYS[3]
    local now = tonumber(ARGV[1])
    local interval = tonumber(ARGV[2])
    local max_per_minute = tonumber(ARGV[3])
    local max_per_day = tonumber(ARGV[4])
    local minute_ttl = tonumber(ARGV[5])
    local day_ttl = tonumber(ARGV[6])

    local current = tonumber(redis.call('get', next_key) or '0')
    if interval > 0 and current > now then
        return {current - now, "interval"}
    end

    if max_per_minute > 0 then
        local mcount = tonumber(redis.call('get', minute_key) or '0')
        if mcount >= max_per_minute then
            local ttl = tonumber(redis.call('pttl', minute_key) or '0')
            if ttl < 0 then ttl = minute_ttl end
            return {ttl, "per_minute"}
        end
    end

    if max_per_day > 0 then
        local dcount = tonumber(redis.call('get', day_key) or '0')
        if dcount >= max_per_day then
            local ttl = tonumber(redis.call('pttl', day_key) or '0')
            if ttl < 0 then ttl = day_ttl end
            return {ttl, "per_day"}
        end
    end

    if interval > 0 then
        local next = now + interval
        redis.call('set', next_key, next, 'PX', interval * 2)
    end
    if max_per_minute > 0 then
        local mcount = redis.call('incr', minute_key)
        if mcount == 1 then
            redis.call('pexpire', minute_key, minute_ttl)
        end
    end
    if max_per_day > 0 then
        local dcount = redis.call('incr', day_key)
        if dcount == 1 then
            redis.call('pexpire', day_key, day_ttl)
        end
    end

    return {0, ""}
    """
    try:
        result = redis_conn.eval(
            lua,
            3,
            next_key,
            minute_key,
            day_key,
            now_ms_val,
            GLOBAL_SEND_MIN_INTERVAL_MS,
            GLOBAL_MAX_SENDS_PER_MINUTE,
            GLOBAL_MAX_SENDS_PER_DAY,
            minute_ttl_ms,
            day_ttl_ms,
        )
        if isinstance(result, (list, tuple)) and len(result) >= 2:
            wait_ms = int(result[0] or 0)
            reason = result[1] or ""
        else:
            wait_ms = int(result or 0)
            reason = ""
        return max(0, wait_ms), reason
    except Exception:
        return 0, ""


def process_campaign(campaign_id: int) -> None:
    lock_id = acquire_lock(campaign_id)
    if not lock_id:
        return

    try:
        state = redis_conn.hgetall(campaign_state_key(campaign_id))
        if not state:
            state = rebuild_state_from_db(campaign_id)
            if not state:
                return

        if state.get("status") != "running":
            return

        if state.get("phase") == "waiting":
            wait_until = int(state.get("wait_until_ts") or "0")
            if wait_until > now_ms():
                return
            # Pause can happen during wait; re-check before proceeding.
            with engine.begin() as conn:
                current_status = conn.execute(
                    text("SELECT status FROM campaign WHERE id=:id"),
                    {"id": campaign_id},
                ).scalar()
            if current_status != "running":
                redis_conn.hset(campaign_state_key(campaign_id), mapping={"status": current_status or "paused"})
                return
            redis_conn.hset(campaign_state_key(campaign_id), mapping={"phase": "idle", "wait_until_ts": "0"})

        queue_key = campaign_queue_key(campaign_id)
        next_job_id = redis_conn.lindex(queue_key, 0)
        if not next_job_id:
            ensure_campaign_queue(campaign_id)
            next_job_id = redis_conn.lindex(queue_key, 0)
        if not next_job_id:
            with engine.begin() as conn:
                conn.execute(text("UPDATE campaign SET status='done' WHERE id=:id"), {"id": campaign_id})
            redis_conn.hset(campaign_state_key(campaign_id), mapping={
                "status": "done",
                "phase": "idle",
                "current_email_id": "",
                "wait_until_ts": "0",
            })
            emit_event(campaign_id, "campaign_done")
            return

        with engine.begin() as conn:
            campaign = conn.execute(text("""
                SELECT id, subject, body, cc_emails, delay_seconds, delay_variance_seconds,
                       delay_override_seconds, status
                FROM campaign WHERE id=:id
            """), {"id": campaign_id}).mappings().fetchone()
            if not campaign:
                return
            if campaign["status"] != "running":
                redis_conn.hset(campaign_state_key(campaign_id), mapping={"status": campaign["status"]})
                return

            global_wait_ms, global_reason = reserve_global_send_slot()
            if global_wait_ms > 0:
                wait_until = now_ms() + global_wait_ms
                redis_conn.hset(campaign_state_key(campaign_id), mapping={
                    "phase": "waiting",
                    "wait_until_ts": str(wait_until),
                    "current_email_id": "",
                })
                emit_event(campaign_id, "global_wait_started", payload={
                    "wait_seconds": int(global_wait_ms / 1000),
                    "wait_until_ts": wait_until,
                    "reason": global_reason,
                })
                return

            job = conn.execute(text("""
                UPDATE email_job
                SET status='sending', attempts=attempts+1, last_error=NULL, last_attempt_at=NOW()
                WHERE id=:id AND status IN ('queued', 'pending')
                  AND EXISTS (SELECT 1 FROM campaign WHERE id=:cid AND status='running')
                RETURNING id, to_email, subject, file_path, attempts
            """), {"id": int(next_job_id), "cid": campaign_id}).mappings().fetchone()

            if not job:
                job_state = conn.execute(text("""
                    SELECT status, last_attempt_at FROM email_job WHERE id=:id
                """), {"id": int(next_job_id)}).mappings().fetchone()
                if not job_state:
                    redis_conn.lpop(queue_key)
                    return
                if job_state["status"] in ("sent", "failed", "cancelled"):
                    redis_conn.lpop(queue_key)
                    rebuild_state_from_db(campaign_id)
                    return
                if job_state["status"] == "sending":
                    if job_state["last_attempt_at"]:
                        age = (datetime.now(timezone.utc).replace(tzinfo=None) - job_state["last_attempt_at"]).total_seconds()
                        if age > SENDING_TIMEOUT_SECONDS:
                            conn.execute(text("""
                                UPDATE email_job SET status='queued' WHERE id=:id
                            """), {"id": int(next_job_id)})
                            emit_event(campaign_id, "email_retry_scheduled", email_id=int(next_job_id),
                                       payload={"reason": "sending_timeout"})
                    return
                return

        # Mark sending in state
        redis_conn.hset(campaign_state_key(campaign_id), mapping={
            "phase": "sending",
            "current_email_id": str(job["id"]),
        })
        emit_event(campaign_id, "email_sending", email_id=job["id"])

        # Send
        try:
            msg = build_message(job, campaign)
            send_smtp(msg)
            sent_at = datetime.now(timezone.utc).isoformat()
            with engine.begin() as conn:
                conn.execute(text("""
                    UPDATE email_job SET status='sent', sent_at=NOW()
                    WHERE id=:id
                """), {"id": job["id"]})
            success = True
            error_msg = None
        except Exception as e:
            success = False
            error_msg = truncate_error(str(e))

        # Update state + queue
        state = redis_conn.hgetall(campaign_state_key(campaign_id))
        sent_count = int(state.get("sent_count", "0"))
        fail_count = int(state.get("fail_count", "0"))

        if success:
            sent_count += 1
            redis_conn.lpop(queue_key)
            emit_event(campaign_id, "email_sent", email_id=job["id"], payload={"sent_at": sent_at})
        else:
            attempts = int(job["attempts"])
            if attempts >= MAX_RETRIES:
                with engine.begin() as conn:
                    conn.execute(text("""
                        UPDATE email_job SET status='failed', last_error=:err
                        WHERE id=:id
                    """), {"id": job["id"], "err": error_msg})
                fail_count += 1
                redis_conn.lpop(queue_key)
                emit_event(campaign_id, "email_failed", email_id=job["id"], payload={"error": error_msg})
            else:
                with engine.begin() as conn:
                    conn.execute(text("""
                        UPDATE email_job SET status='queued', last_error=:err
                        WHERE id=:id
                    """), {"id": job["id"], "err": error_msg})
                backoff = min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * (2 ** max(attempts - 1, 0)))
                wait_until = now_ms() + int(backoff) * 1000
                redis_conn.hset(campaign_state_key(campaign_id), mapping={
                    "phase": "waiting",
                    "wait_until_ts": str(wait_until),
                    "current_email_id": "",
                    "sent_count": str(sent_count),
                    "fail_count": str(fail_count),
                })
                emit_event(campaign_id, "email_retry_scheduled", email_id=job["id"],
                           payload={"wait_seconds": int(backoff), "wait_until_ts": wait_until, "error": error_msg})
                return

        # Determine next wait or finish
        redis_conn.hset(campaign_state_key(campaign_id), mapping={
            "sent_count": str(sent_count),
            "fail_count": str(fail_count),
            "current_email_id": "",
        })

        next_job_id = redis_conn.lindex(queue_key, 0)
        if not next_job_id:
            ensure_campaign_queue(campaign_id)
            next_job_id = redis_conn.lindex(queue_key, 0)
        if not next_job_id:
            with engine.begin() as conn:
                conn.execute(text("UPDATE campaign SET status='done' WHERE id=:id"), {"id": campaign_id})
            redis_conn.hset(campaign_state_key(campaign_id), mapping={
                "status": "done",
                "phase": "idle",
                "wait_until_ts": "0",
            })
            emit_event(campaign_id, "campaign_done")
            return

        with engine.begin() as conn:
            campaign = conn.execute(text("""
                SELECT delay_seconds, delay_variance_seconds, delay_override_seconds
                FROM campaign WHERE id=:id
            """), {"id": campaign_id}).mappings().fetchone() or {}
        next_job_int = int(next_job_id)
        if campaign.get("delay_override_seconds") is not None:
            wait_seconds = compute_wait_seconds(campaign)
        else:
            wait_seconds = compute_wait_from_initial_delays(campaign_id, job["id"], next_job_int)
            if wait_seconds is None:
                wait_seconds = compute_wait_seconds(campaign)
        if wait_seconds > 0:
            wait_until = now_ms() + wait_seconds * 1000
            redis_conn.hset(campaign_state_key(campaign_id), mapping={
                "phase": "waiting",
                "wait_until_ts": str(wait_until),
            })
            emit_event(campaign_id, "wait_started", payload={
                "wait_seconds": wait_seconds,
                "wait_until_ts": wait_until,
                "next_email_id": next_job_int,
            })
        else:
            redis_conn.hset(campaign_state_key(campaign_id), mapping={
                "phase": "idle",
                "wait_until_ts": "0",
            })

    finally:
        release_lock(campaign_id, lock_id)


def main():
    logging.info("Worker started")
    campaign_threads: dict[int, tuple[threading.Thread, threading.Event]] = {}
    while True:
        try:
            running_ids = set(fetch_running_campaigns())

            for cid in running_ids:
                if cid in campaign_threads:
                    continue
                if WORKER_MAX_CAMPAIGN_THREADS and len(campaign_threads) >= WORKER_MAX_CAMPAIGN_THREADS:
                    logging.warning("Worker thread limit reached; skipping campaign %s", cid)
                    continue
                stop_event = threading.Event()
                t = threading.Thread(target=campaign_worker_loop, args=(cid, stop_event), daemon=True)
                campaign_threads[cid] = (t, stop_event)
                t.start()

            for cid in list(campaign_threads.keys()):
                if cid not in running_ids:
                    t, stop_event = campaign_threads.pop(cid)
                    stop_event.set()

            for cid, (t, _stop_event) in list(campaign_threads.items()):
                if not t.is_alive():
                    campaign_threads.pop(cid, None)
        except Exception as e:
            logging.exception("Worker loop error: %s", e)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
