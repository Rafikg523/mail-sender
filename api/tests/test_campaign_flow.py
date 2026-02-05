import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

# Ensure repo root on path for worker import
REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.append(str(REPO_ROOT))

from main import app, init_db, redis_conn, engine


@pytest.fixture(scope="module")
def client():
    init_db()
    return TestClient(app)


def create_campaign(client, scheduled_for=None, delay_seconds=None):
    data = {
        "subject": "Test Campaign",
        "body": "<p>Hello</p>",
        "cc_emails": "",
    }
    if scheduled_for:
        data["scheduled_for"] = scheduled_for
    if delay_seconds is not None:
        data["delay_seconds"] = str(delay_seconds)

    files = [
        ("files", ("plik_1.txt", b"hello", "text/plain")),
        ("files", ("plik_2.txt", b"world", "text/plain")),
    ]

    res = client.post("/api/batches", data=data, files=files)
    assert res.status_code == 200
    return res.json()


@pytest.mark.skipif("DATABASE_URL" not in os.environ or "REDIS_URL" not in os.environ, reason="Requires DB/Redis")
def test_schedule_queue(client):
    start_time = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
    resp = create_campaign(client, scheduled_for=start_time)
    assert resp["status"] == "scheduled"
    campaign_id = resp["campaign_id"]

    # Ensure schedule zset contains campaign
    score = redis_conn.zscore("campaigns:schedule", str(campaign_id))
    assert score is not None


@pytest.mark.skipif("DATABASE_URL" not in os.environ or "REDIS_URL" not in os.environ, reason="Requires DB/Redis")
def test_pause_resume_cancel(client):
    resp = create_campaign(client)
    campaign_id = resp["campaign_id"]

    pause = client.post(f"/api/campaigns/{campaign_id}/pause")
    assert pause.status_code == 200

    resume = client.post(f"/api/campaigns/{campaign_id}/resume")
    assert resume.status_code == 200

    cancel = client.delete(f"/api/campaigns/{campaign_id}")
    assert cancel.status_code == 200

    with engine.begin() as conn:
        status = conn.execute(
            text("SELECT status FROM campaign WHERE id=:id"), {"id": campaign_id}
        ).scalar()
    assert status == "cancelled"


@pytest.mark.skipif("DATABASE_URL" not in os.environ or "REDIS_URL" not in os.environ, reason="Requires DB/Redis")
def test_worker_wait_and_no_duplicates(client):
    os.environ["SMTP_DISABLED"] = "1"
    from worker import worker as worker_module

    resp = create_campaign(client, delay_seconds=2)
    campaign_id = resp["campaign_id"]

    # Ensure campaign is running
    with engine.begin() as conn:
        conn.execute(text("UPDATE campaign SET status='running' WHERE id=:id"), {"id": campaign_id})

    # Process first email
    worker_module.process_campaign(campaign_id)

    with engine.begin() as conn:
        sent_count = conn.execute(
            text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id AND status='sent'"), {"id": campaign_id}
        ).scalar()
    assert sent_count == 1

    # Immediately processing again should respect wait_until_ts
    worker_module.process_campaign(campaign_id)

    with engine.begin() as conn:
        sent_count_after = conn.execute(
            text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id AND status='sent'"), {"id": campaign_id}
        ).scalar()
    assert sent_count_after == 1

    # Fast-forward wait
    state_key = f"campaign:{campaign_id}:state"
    redis_conn.hset(state_key, mapping={"phase": "waiting", "wait_until_ts": str(int(time.time() * 1000) - 1000)})

    worker_module.process_campaign(campaign_id)

    with engine.begin() as conn:
        sent_count_final = conn.execute(
            text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id AND status='sent'"), {"id": campaign_id}
        ).scalar()
    assert sent_count_final >= 1
