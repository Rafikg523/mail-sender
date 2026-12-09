import json
import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from shared.utils import campaign_events_key, campaign_state_key, schedule_zset_key


def allow_emails(client, *emails: str) -> None:
    for email in emails:
        response = client.post("/api/verified-emails", json={"email": email})
        assert response.status_code == 200, response.text


def future_iso(days: int = 2) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).isoformat()


def create_campaign(client, *, files=(), preuploaded=None, subject="Raport miesięczny",
                    body="<p>Dzień dobry</p>", cc=None, scheduled_for=None,
                    send_mode="at_once", form=None):
    data = {"subject": subject, "body": body, "send_mode": send_mode}
    if cc is not None:
        data["cc_emails"] = cc
    if scheduled_for is not None:
        data["scheduled_for"] = scheduled_for
    if form:
        data.update(form)

    file_emails = {}
    file_subjects = {}
    file_delays = {}
    multipart = []
    for item in files:
        name = item["name"]
        multipart.append(("files", (name, item["content"], item.get("type", "text/plain"))))
        if item.get("email"):
            file_emails[name] = item["email"]
        if item.get("subject"):
            file_subjects[name] = item["subject"]
        if item.get("delay") is not None:
            file_delays[name] = item["delay"]

    if file_emails:
        data["file_emails"] = json.dumps(file_emails)
    if file_subjects:
        data["file_subjects"] = json.dumps(file_subjects)
    if file_delays:
        data["file_delays"] = json.dumps(file_delays)
    if preuploaded is not None:
        data["preuploaded_files"] = json.dumps(preuploaded)

    kwargs = {"data": data}
    if multipart:
        kwargs["files"] = multipart
    return client.post("/api/batches", **kwargs)


def preupload(client, name: str, content: bytes):
    response = client.post(
        "/api/pre-upload",
        data={"temp_id": "temp-panel"},
        files={"file": (name, content, "text/plain")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def campaign_jobs(client, campaign_id: int) -> list[dict]:
    response = client.get(f"/api/batches/{campaign_id}")
    assert response.status_code == 200, response.text
    return response.json()["jobs"]


def event_types(api, campaign_id: int) -> list[str]:
    entries = api.redis_conn.xrange(campaign_events_key(campaign_id))
    return [fields["type"] for _, fields in entries]


def redis_state(api, campaign_id: int) -> dict:
    return api.redis_conn.hgetall(campaign_state_key(campaign_id))


def drain_campaign(worker, campaign_id: int, rounds: int = 12) -> dict:
    for _ in range(rounds):
        state = worker.redis_conn.hgetall(campaign_state_key(campaign_id))
        if state.get("status") in {"done", "cancelled"}:
            return state
        if state.get("phase") == "waiting":
            worker.redis_conn.hset(
                campaign_state_key(campaign_id),
                mapping={"wait_until_ts": "0"},
            )
        worker.process_campaign(campaign_id)
    return worker.redis_conn.hgetall(campaign_state_key(campaign_id))


def db_rows(api, sql: str, **params):
    with api.engine.begin() as conn:
        return conn.execute(text(sql), params).mappings().all()


def schedule_score(api, campaign_id: int):
    return api.redis_conn.zscore(schedule_zset_key(), str(campaign_id))


def password() -> str:
    return os.environ["APP_PASSWORD"]
