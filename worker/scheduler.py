import os
import time
import json
import logging
from datetime import datetime, timezone

from sqlalchemy import create_engine, text
from redis import Redis

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379/0")

POLL_INTERVAL = float(os.environ.get("SCHEDULER_POLL_INTERVAL", "1"))
BATCH_SIZE = int(os.environ.get("SCHEDULER_BATCH_SIZE", "100"))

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


def schedule_zset_key() -> str:
    return "campaigns:schedule"


def emit_event(campaign_id: int, event_type: str, payload: dict | None = None) -> None:
    fields = {
        "ts": str(now_ms()),
        "type": event_type,
        "campaign_id": str(campaign_id),
    }
    if payload is not None:
        fields["payload"] = json.dumps(payload, ensure_ascii=False)
    redis_conn.xadd(campaign_events_key(campaign_id), fields)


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


def start_due_campaign(campaign_id: int) -> None:
    with engine.begin() as conn:
        updated = conn.execute(text("""
            UPDATE campaign SET status='running'
            WHERE id=:id AND status='scheduled'
            RETURNING id
        """), {"id": campaign_id}).fetchone()

    if updated:
        ensure_campaign_queue(campaign_id)
        state = redis_conn.hgetall(campaign_state_key(campaign_id))
        if not state:
            rebuild_state_from_db(campaign_id)
        redis_conn.hset(campaign_state_key(campaign_id), mapping={
            "status": "running",
            "phase": "idle",
            "wait_until_ts": "0",
            "current_email_id": "",
        })
        emit_event(campaign_id, "campaign_started")


def loop():
    logging.info("Scheduler started")
    while True:
        try:
            now = now_ms()
            due_ids = redis_conn.zrangebyscore(schedule_zset_key(), 0, now, start=0, num=BATCH_SIZE)
            if due_ids:
                for cid in due_ids:
                    start_due_campaign(int(cid))
                    redis_conn.zrem(schedule_zset_key(), cid)
        except Exception as e:
            logging.exception("Scheduler error: %s", e)
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    loop()
