import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from shared.utils import campaign_state_key, now_ms, schedule_zset_key

from helpers import (
    allow_emails,
    campaign_jobs,
    create_campaign,
    db_rows,
    drain_campaign,
    event_types,
    future_iso,
    preupload,
    redis_state,
)


def _running_campaign(client, files):
    allow_emails(client, *[item["email"] for item in files])
    response = create_campaign(client, files=files)
    assert response.status_code == 200, response.text
    return response.json()["campaign_id"]


def test_worker_sends_personalized_mail_and_records_history(client, modules):
    allow_emails(client, "anna.nowak@example.com", "kopia@example.com")
    created = create_campaign(
        client,
        files=[{
            "name": "umowa.txt",
            "content": b"umowa-pdf",
            "email": "anna.nowak@example.com",
            "subject": "Umowa dla Anny",
        }],
        body="<p>Dzień dobry</p>",
        cc="kopia@example.com",
    )
    campaign_id = created.json()["campaign_id"]
    job = dict(campaign_jobs(client, campaign_id)[0])
    campaign = dict(db_rows(modules.api, "SELECT * FROM campaign WHERE id=:id", id=campaign_id)[0])

    message = modules.worker.build_message(job, campaign)
    assert message["To"] == "anna.nowak@example.com"
    assert message["Subject"] == "Umowa dla Anny"
    assert message["Cc"] == "kopia@example.com"
    assert message["From"] == "no-reply@example.com"
    assert message.get_body(preferencelist=("plain",)).get_content().strip() == "Dzień dobry"
    attachment = list(message.iter_attachments())[0]
    assert attachment.get_payload(decode=True) == b"umowa-pdf"

    state = drain_campaign(modules.worker, campaign_id)
    assert state["status"] == "done"
    assert state["sent_count"] == "1"

    sent = campaign_jobs(client, campaign_id)[0]
    assert sent["status"] == "sent"
    assert sent["sent_at"] is not None
    history = client.get("/api/history", params={"email": "anna.nowak@example.com"}).json()
    assert len(history) == 1
    assert history[0]["status"] == "sent"
    assert history[0]["campaign_id"] == campaign_id
    assert client.get("/api/history", params={"email": "nikt@example.com"}).json() == []

    dashboard = client.get("/api/dashboard").json()
    assert dashboard[0]["sent_jobs"] == 1
    assert dashboard[0]["failed_jobs"] == 0
    types = event_types(modules.api, campaign_id)
    assert "email_sending" in types
    assert "email_sent" in types
    assert types[-1] == "campaign_done"
    countdown = client.get("/api/countdown", params={"campaign_id": campaign_id}).json()
    assert countdown["status"] == "ended"


def test_initial_delay_holds_the_next_recipient(client, modules):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com", "delay": 0},
        {"name": "b.txt", "content": b"b", "email": "bartek.wisniewski@example.com", "delay": 40},
    ])
    modules.worker.process_campaign(campaign_id)
    state = redis_state(modules.api, campaign_id)
    assert state["phase"] == "waiting"
    assert int(state["wait_until_ts"]) > now_ms()
    jobs = campaign_jobs(client, campaign_id)
    assert [job["status"] for job in jobs] == ["sent", "queued"]

    finished = drain_campaign(modules.worker, campaign_id)
    assert finished["status"] == "done"
    assert [job["status"] for job in campaign_jobs(client, campaign_id)] == ["sent", "sent"]


def test_pause_stops_sending_until_resume(client, modules):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
        {"name": "b.txt", "content": b"b", "email": "bartek.wisniewski@example.com"},
    ])
    assert client.post(f"/api/campaigns/{campaign_id}/pause").status_code == 200
    modules.worker.process_campaign(campaign_id)
    assert [job["status"] for job in campaign_jobs(client, campaign_id)] == ["queued", "queued"]

    assert client.post(f"/api/campaigns/{campaign_id}/resume").status_code == 200
    state = drain_campaign(modules.worker, campaign_id)
    assert state["status"] == "done"
    assert [job["status"] for job in campaign_jobs(client, campaign_id)] == ["sent", "sent"]


def test_cancel_keeps_sent_messages_and_drops_the_rest(client, modules):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com", "delay": 0},
        {"name": "b.txt", "content": b"b", "email": "bartek.wisniewski@example.com", "delay": 90},
    ])
    modules.worker.process_campaign(campaign_id)
    assert client.delete(f"/api/campaigns/{campaign_id}").status_code == 200

    details = client.get(f"/api/batches/{campaign_id}").json()
    assert details["campaign"]["status"] == "cancelled"
    statuses = {job["to_email"]: job["status"] for job in details["jobs"]}
    assert statuses["anna.nowak@example.com"] == "sent"
    assert statuses["bartek.wisniewski@example.com"] == "cancelled"
    assert modules.api.redis_conn.llen(f"campaign:{campaign_id}:queue") == 0
    assert redis_state(modules.api, campaign_id)["status"] == "cancelled"
    assert "campaign_cancelled" in event_types(modules.api, campaign_id)

    modules.worker.process_campaign(campaign_id)
    assert statuses["bartek.wisniewski@example.com"] == "cancelled"
    still = {job["to_email"]: job["status"] for job in campaign_jobs(client, campaign_id)}
    assert still["bartek.wisniewski@example.com"] == "cancelled"


def test_scheduler_starts_only_due_campaigns_and_worker_finishes_them(client, modules):
    allow_emails(client, "anna.nowak@example.com")
    created = create_campaign(
        client,
        files=[{"name": "a.txt", "content": b"list", "email": "anna.nowak@example.com"}],
        scheduled_for=future_iso(1),
    )
    campaign_id = created.json()["campaign_id"]
    def start_campaigns_due_now():
        due_ids = modules.api.redis_conn.zrangebyscore(schedule_zset_key(), 0, now_ms())
        for raw_id in due_ids:
            modules.scheduler.start_due_campaign(int(raw_id))
            modules.api.redis_conn.zrem(schedule_zset_key(), raw_id)

    start_campaigns_due_now()
    assert client.get(f"/api/batches/{campaign_id}").json()["campaign"]["status"] == "scheduled"

    modules.api.redis_conn.zadd(schedule_zset_key(), {str(campaign_id): 1})
    start_campaigns_due_now()
    assert client.get(f"/api/batches/{campaign_id}").json()["campaign"]["status"] == "running"
    assert "campaign_started" in event_types(modules.api, campaign_id)

    modules.scheduler.start_due_campaign(campaign_id)
    assert event_types(modules.api, campaign_id).count("campaign_started") == 1

    state = drain_campaign(modules.worker, campaign_id)
    assert state["status"] == "done"
    assert campaign_jobs(client, campaign_id)[0]["status"] == "sent"
    assert client.get("/api/scheduled").json() == []


def test_temporary_smtp_error_is_retried_and_a_permanent_one_fails(client, modules, monkeypatch):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
    ])
    calls = {"n": 0}

    def flaky(_message):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("chwilowy blad smtp")

    monkeypatch.setattr(modules.worker, "send_smtp", flaky)
    modules.worker.RETRY_BASE_SECONDS = 0
    modules.worker.process_campaign(campaign_id)
    retried = campaign_jobs(client, campaign_id)[0]
    assert retried["status"] == "queued"
    assert retried["attempts"] == 1
    assert "chwilowy blad smtp" in retried["last_error"]
    assert redis_state(modules.api, campaign_id)["phase"] == "waiting"
    assert "email_retry_scheduled" in event_types(modules.api, campaign_id)

    assert drain_campaign(modules.worker, campaign_id)["status"] == "done"
    assert campaign_jobs(client, campaign_id)[0]["status"] == "sent"

    second = _running_campaign(client, [
        {"name": "b.txt", "content": b"b", "email": "bartek.wisniewski@example.com"},
    ])

    def broken(_message):
        raise RuntimeError("smtp niedostepny")

    monkeypatch.setattr(modules.worker, "send_smtp", broken)
    modules.worker.RETRY_BASE_SECONDS = 0
    state = drain_campaign(modules.worker, second, rounds=16)
    assert state["status"] == "done"
    failed = campaign_jobs(client, second)[0]
    assert failed["status"] == "failed"
    assert failed["attempts"] == modules.worker.MAX_RETRIES
    assert "smtp niedostepny" in failed["last_error"]
    assert "email_failed" in event_types(modules.api, second)


def test_stuck_sending_job_returns_to_the_queue(client, modules):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
    ])
    job_id = campaign_jobs(client, campaign_id)[0]["id"]
    stale = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=2)
    with modules.api.engine.begin() as conn:
        conn.execute(
            text("UPDATE email_job SET status='sending', attempts=1, last_attempt_at=:ts WHERE id=:id"),
            {"ts": stale, "id": job_id},
        )
    modules.worker.process_campaign(campaign_id)
    assert campaign_jobs(client, campaign_id)[0]["status"] == "queued"
    assert "email_retry_scheduled" in event_types(modules.api, campaign_id)
    assert drain_campaign(modules.worker, campaign_id)["status"] == "done"
    assert campaign_jobs(client, campaign_id)[0]["status"] == "sent"


def test_second_worker_waits_for_the_campaign_lock(client, modules):
    campaign_id = _running_campaign(client, [
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
    ])
    lock_id = modules.worker.acquire_lock(campaign_id)
    assert lock_id
    modules.worker.process_campaign(campaign_id)
    assert campaign_jobs(client, campaign_id)[0]["status"] == "queued"
    modules.worker.release_lock(campaign_id, lock_id)
    modules.worker.process_campaign(campaign_id)
    assert campaign_jobs(client, campaign_id)[0]["status"] == "sent"


def test_global_send_limits_hold_real_smtp_and_skip_disabled_mode(client, modules):
    worker = modules.worker
    assert worker.reserve_global_send_slot() == (0, "")

    worker.SMTP_DISABLED = False
    worker.GLOBAL_SEND_MIN_INTERVAL_MS = 0
    worker.GLOBAL_MAX_SENDS_PER_MINUTE = 1
    worker.GLOBAL_MAX_SENDS_PER_DAY = 0
    first_wait, first_reason = worker.reserve_global_send_slot()
    second_wait, second_reason = worker.reserve_global_send_slot()
    assert (first_wait, first_reason) == (0, "")
    assert second_wait > 0
    assert second_reason == "per_minute"

    def clear_send_counters():
        keys = list(worker.redis_conn.scan_iter("global:send:*"))
        if keys:
            worker.redis_conn.delete(*keys)

    clear_send_counters()
    worker.GLOBAL_MAX_SENDS_PER_MINUTE = 0
    worker.GLOBAL_MAX_SENDS_PER_DAY = 1
    assert worker.reserve_global_send_slot() == (0, "")
    day_wait, day_reason = worker.reserve_global_send_slot()
    assert day_wait > 0
    assert day_reason == "per_day"

    clear_send_counters()
    worker.GLOBAL_MAX_SENDS_PER_DAY = 0
    worker.GLOBAL_SEND_MIN_INTERVAL_MS = 10_000
    assert worker.reserve_global_send_slot()[0] == 0
    gap_wait, gap_reason = worker.reserve_global_send_slot()
    assert gap_wait > 0
    assert gap_reason == "interval"
    worker.SMTP_DISABLED = True


def test_retention_removes_old_campaigns_and_temp_files(client, modules):
    allow_emails(client, "anna.nowak@example.com")
    old = create_campaign(client, files=[{
        "name": "old.txt",
        "content": b"stare",
        "email": "anna.nowak@example.com",
    }])
    fresh = create_campaign(
        client,
        subject="Świeża",
        files=[{"name": "new.txt", "content": b"nowe", "email": "anna.nowak@example.com"}],
    )
    old_id = old.json()["campaign_id"]
    fresh_id = fresh.json()["campaign_id"]
    with modules.api.engine.begin() as conn:
        conn.execute(
            text("UPDATE campaign SET created_at = NOW() - INTERVAL '10 days' WHERE id=:id"),
            {"id": old_id},
        )
    modules.api.RETENTION_DAYS = 1
    modules.api.cleanup_old_data()

    assert client.get(f"/api/batches/{old_id}").status_code == 404
    assert client.get(f"/api/batches/{fresh_id}").status_code == 200
    assert not os.path.isdir(os.path.join(modules.api.UPLOAD_DIR, str(old_id)))
    assert os.path.isdir(os.path.join(modules.api.UPLOAD_DIR, str(fresh_id)))
    assert modules.api.redis_conn.exists(campaign_state_key(old_id)) == 0

    uploaded = preupload(client, "tymczasowy.txt", b"temp")
    temp_path = os.path.join(modules.api.UPLOAD_DIR, "temp", uploaded["upload_id"])
    assert os.path.exists(temp_path)
    old_stamp = (datetime.now(timezone.utc) - timedelta(hours=48)).timestamp()
    os.utime(temp_path, (old_stamp, old_stamp))
    modules.api.TEMP_UPLOAD_RETENTION_HOURS = 24
    modules.api.cleanup_temp_uploads()
    assert not os.path.exists(temp_path)

    kept = preupload(client, "zostaje.txt", b"zostaje")
    modules.api.cleanup_temp_uploads()
    assert os.path.exists(os.path.join(modules.api.UPLOAD_DIR, "temp", kept["upload_id"]))
