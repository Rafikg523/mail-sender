import os
import time
import json
import random
import uuid
import logging
import mimetypes
import smtplib
from email.message import EmailMessage
from datetime import datetime, timezone

from sqlalchemy import create_engine, text
from redis import Redis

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
LOCK_TTL_MS = int(os.environ.get("WORKER_LOCK_TTL_MS", "30000"))
SENDING_TIMEOUT_SECONDS = int(os.environ.get("SENDING_TIMEOUT_SECONDS", "300"))
MAX_RETRIES = int(os.environ.get("MAX_RETRIES", "3"))
RETRY_BASE_SECONDS = int(os.environ.get("RETRY_BASE_SECONDS", "30"))
RETRY_MAX_SECONDS = int(os.environ.get("RETRY_MAX_SECONDS", "300"))
DEFAULT_DELAY_SECONDS = int(os.environ.get("DEFAULT_DELAY_SECONDS", "0"))
DEFAULT_DELAY_VARIANCE_SECONDS = int(os.environ.get("DEFAULT_DELAY_VARIANCE_SECONDS", "0"))

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
redis_conn = Redis.from_url(REDIS_URL, decode_responses=True)

logging.basicConfig(level=logging.INFO)


def now_ms() -> int:
    return int(time.time() * 1000)


def campaign_queue_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:queue"


def campaign_state_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:state"


def campaign_events_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:events"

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
    redis_conn.xadd(campaign_events_key(campaign_id), fields)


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


def send_smtp(msg: EmailMessage):
    if SMTP_DISABLED:
        return
    with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=30) as s:
        s.ehlo()
        if SMTP_STARTTLS:
            s.starttls()
            s.ehlo()
        if SMTP_USER:
            s.login(SMTP_USER, SMTP_PASS)
        s.send_message(msg)


def build_message(job: dict, campaign: dict) -> EmailMessage:
    msg = EmailMessage()
    msg["Subject"] = campaign["subject"]
    msg["From"] = SMTP_FROM
    msg["To"] = job["to_email"]
    if campaign.get("cc_emails"):
        msg["Cc"] = campaign["cc_emails"]
    msg.set_content(campaign["body"], subtype="html")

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

            job = conn.execute(text("""
                UPDATE email_job
                SET status='sending', attempts=attempts+1, last_error=NULL, last_attempt_at=NOW()
                WHERE id=:id AND status IN ('queued', 'pending')
                  AND EXISTS (SELECT 1 FROM campaign WHERE id=:cid AND status='running')
                RETURNING id, to_email, file_path, attempts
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
            error_msg = str(e)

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
    while True:
        try:
            campaign_ids = fetch_running_campaigns()
            for cid in campaign_ids:
                process_campaign(cid)
        except Exception as e:
            logging.exception("Worker loop error: %s", e)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
