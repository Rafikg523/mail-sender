import hashlib
import os

from helpers import (
    allow_emails,
    campaign_jobs,
    create_campaign,
    db_rows,
    event_types,
    future_iso,
    preupload,
    redis_state,
    schedule_score,
)


def test_campaign_requires_files_and_verified_recipients(client):
    assert create_campaign(client).status_code == 400

    allow_emails(client, "anna.nowak@example.com")
    unverified_recipient = create_campaign(
        client,
        files=[{"name": "a.txt", "content": b"a", "email": "obcy@example.com"}],
    )
    assert unverified_recipient.status_code == 400
    assert "Niezweryfikowane" in unverified_recipient.json()["detail"]

    unverified_cc = create_campaign(
        client,
        files=[{"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"}],
        cc="obcy@example.com",
    )
    assert unverified_cc.status_code == 400
    assert client.get("/api/dashboard").json() == []


def test_direct_upload_personalizes_message_and_serves_attachment(client, modules):
    allow_emails(client, "anna.nowak@example.com", "kopia@example.com")
    response = create_campaign(
        client,
        files=[{
            "name": "umowa_kowalski jan.txt",
            "content": b"tresc-pliku",
            "email": "Anna.Nowak@Example.com",
            "subject": "Umowa dla Anny",
            "delay": 0,
        }],
        body='<p>Dzień dobry</p><script>alert(1)</script><a href="javascript:alert(1)">x</a>',
        cc="Kopia@Example.com",
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    campaign_id = payload["campaign_id"]
    assert payload["created_jobs"] == 1
    assert payload["status"] == "running"

    details = client.get(f"/api/batches/{campaign_id}").json()["campaign"]
    assert details["cc_emails"] == "kopia@example.com"
    assert "Dzień dobry" in details["body"]
    assert "<script" not in details["body"]
    assert "javascript:" not in details["body"]

    job = campaign_jobs(client, campaign_id)[0]
    assert job["to_email"] == "anna.nowak@example.com"
    assert job["subject"] == "Umowa dla Anny"
    assert job["status"] == "queued"
    assert job["initial_delay_seconds"] == 0

    downloaded = client.get(f"/api/download/{job['id']}")
    assert downloaded.content == b"tresc-pliku"

    state = client.get(f"/api/campaigns/{campaign_id}/state").json()
    assert state["status"] == "running"
    assert state["total_count"] == "1"
    countdown = client.get("/api/countdown", params={"campaign_id": campaign_id}).json()
    assert countdown["status"] == "idle"

    types = event_types(modules.api, campaign_id)
    assert types[:2] == ["campaign_created", "campaign_started"]

    modules.api.redis_conn.delete(f"campaign:{campaign_id}:state")
    rebuilt = client.get(f"/api/campaigns/{campaign_id}/state").json()
    assert rebuilt["status"] == "running"
    assert rebuilt["total_count"] == "1"


def test_duplicate_and_invalid_files_do_not_enter_the_queue(client, modules):
    allow_emails(client, "anna.nowak@example.com")
    response = create_campaign(client, files=[
        {"name": "a.txt", "content": b"ta-sama", "email": "anna.nowak@example.com"},
        {"name": "b.txt", "content": b"ta-sama", "email": "anna.nowak@example.com"},
        {"name": "???.bin", "content": b"inny"},
        {"name": "c.txt", "content": b"poprawny", "email": "anna.nowak@example.com", "subject": "Inny temat"},
    ])
    assert response.status_code == 200, response.text
    assert response.json()["created_jobs"] == 2
    assert response.json()["skipped_jobs"] == 2

    jobs = campaign_jobs(client, response.json()["campaign_id"])
    queued = [job for job in jobs if job["status"] == "queued"]
    failed = [job for job in jobs if job["status"] == "failed"]
    assert len(queued) == 2
    assert len(failed) == 1
    assert failed[0]["to_email"] == "invalid"
    assert {job["subject"] for job in queued} == {None, "Inny temat"}

    repeated = create_campaign(
        client,
        subject="Raport miesięczny",
        body="<p>Dzień dobry</p>",
        files=[{"name": "a.txt", "content": b"ta-sama", "email": "anna.nowak@example.com"}],
    )
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["created_jobs"] == 0
    assert repeated.json()["skipped_jobs"] == 1
    assert campaign_jobs(client, repeated.json()["campaign_id"]) == []
    assert modules.api.redis_conn.llen(f"campaign:{repeated.json()['campaign_id']}:queue") == 0


def test_panel_preupload_becomes_a_campaign(client):
    uploaded = preupload(client, "dokument_żółkiewski żóła.txt", b"zalacznik")
    assert uploaded["email"] == "zola.zolkiewski@example.com"
    assert uploaded["sha256"] == hashlib.sha256(b"zalacznik").hexdigest()
    assert uploaded["size"] == len(b"zalacznik")

    allow_emails(client, "zola.zolkiewski@example.com")
    response = create_campaign(client, preuploaded=[{
        "upload_id": uploaded["upload_id"],
        "filename": "dokument_żółkiewski żóła.txt",
        "email": "zola.zolkiewski@example.com",
        "subject": "Dokument dla Żółkiewskiej",
        "delay_seconds": 0,
    }])
    assert response.status_code == 200, response.text
    job = campaign_jobs(client, response.json()["campaign_id"])[0]
    assert job["to_email"] == "zola.zolkiewski@example.com"
    assert job["subject"] == "Dokument dla Żółkiewskiej"
    assert client.get(f"/api/download/{job['id']}").content == b"zalacznik"
    temp_file = os.path.join(os.environ["UPLOAD_DIR"], "temp", uploaded["upload_id"])
    assert not os.path.exists(temp_file)


def test_preupload_limits_and_missing_temp_file(client, modules):
    modules.api.MAX_FILE_SIZE_BYTES = 4
    too_big = client.post(
        "/api/pre-upload",
        data={"temp_id": "temp-panel"},
        files={"file": ("a.txt", b"0123456789", "text/plain")},
    )
    assert too_big.status_code == 413

    modules.api.MAX_FILE_SIZE_BYTES = modules.defaults["MAX_FILE_SIZE_BYTES"]
    modules.api.MAX_TEMP_FILES = 0
    crowded = client.post(
        "/api/pre-upload",
        data={"temp_id": "temp-panel"},
        files={"file": ("a.txt", b"ok", "text/plain")},
    )
    assert crowded.status_code == 429

    modules.api.MAX_TEMP_FILES = modules.defaults["MAX_TEMP_FILES"]
    modules.api.MAX_FILES_PER_REQUEST = 1
    allow_emails(client, "anna.nowak@example.com")
    too_many = create_campaign(client, files=[
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
        {"name": "b.txt", "content": b"b", "email": "anna.nowak@example.com"},
    ])
    assert too_many.status_code == 400

    missing = create_campaign(client, preuploaded=[{
        "upload_id": "abcdef0123456789",
        "filename": "a.txt",
        "email": "anna.nowak@example.com",
    }])
    assert missing.status_code == 400
    unsafe = create_campaign(client, preuploaded=[{
        "upload_id": "../secrets",
        "filename": "a.txt",
        "email": "anna.nowak@example.com",
    }])
    assert unsafe.status_code == 400
    assert db_rows(modules.api, "SELECT id FROM email_job") == []


def test_scheduled_campaign_can_be_edited_like_the_panel(client, modules):
    allow_emails(client, "anna.nowak@example.com", "celina@example.com", "kopia@example.com")
    start = future_iso(2)
    created = create_campaign(
        client,
        files=[{"name": "a.txt", "content": b"pierwszy", "email": "anna.nowak@example.com"}],
        scheduled_for=start,
        send_mode="at_once",
    )
    assert created.status_code == 200, created.text
    campaign_id = created.json()["campaign_id"]
    assert created.json()["status"] == "scheduled"
    assert schedule_score(modules.api, campaign_id) > modules.worker.now_ms()
    assert [row["id"] for row in client.get("/api/scheduled").json()] == [campaign_id]
    assert client.get("/api/scheduler/jobs").json()[0]["id"] == campaign_id
    assert "campaign_scheduled" in event_types(modules.api, campaign_id)

    added = client.post(
        f"/api/campaigns/{campaign_id}/files",
        data={"file_emails": '{"b.txt": "celina@example.com"}', "file_subjects": '{"b.txt": "Temat Celiny"}'},
        files=[("files", ("b.txt", b"drugi", "text/plain"))],
    )
    assert added.status_code == 200, added.text
    assert added.json()["added"] == 1

    updated = client.put(f"/api/campaigns/{campaign_id}", data={
        "subject": "Nowy temat kampanii",
        "body": "<p>Nowa treść</p><script>zle</script>",
        "cc_emails": "kopia@example.com",
        "send_mode": "interval",
        "interval_minutes": "2",
        "interval_variance_seconds": "0",
    })
    assert updated.status_code == 200, updated.text

    jobs = campaign_jobs(client, campaign_id)
    anna = next(job for job in jobs if job["to_email"] == "anna.nowak@example.com")
    celina = next(job for job in jobs if job["to_email"] == "celina@example.com")
    assert anna["subject"] == "Nowy temat kampanii"
    assert celina["subject"] == "Temat Celiny"

    assert client.put(f"/api/jobs/{anna['id']}", data={"to_email": "obcy@example.com"}).status_code == 400
    assert client.put(f"/api/jobs/{anna['id']}", data={"to_email": "to-nie-email"}).status_code == 400
    changed = client.put(f"/api/jobs/{anna['id']}", data={
        "to_email": "anna.nowak@example.com",
        "subject": "Indywidualny temat Anny",
    })
    assert changed.status_code == 200, changed.text

    delays = client.put(
        f"/api/campaigns/{campaign_id}/job_delays",
        data={"job_delays": f'{{"{anna["id"]}": 0, "{celina["id"]}": 45}}'},
    )
    assert delays.status_code == 200, delays.text
    assert client.put(
        f"/api/campaigns/{campaign_id}/job_delays",
        data={"job_delays": "to-nie-json"},
    ).status_code == 400

    later = future_iso(5)
    moved = client.put(f"/api/campaigns/{campaign_id}/reschedule", data={"start_date": later})
    assert moved.status_code == 200, moved.text
    assert client.put(
        f"/api/campaigns/{campaign_id}/reschedule",
        data={"start_date": "nie-data"},
    ).status_code == 400

    paced = client.put(
        f"/api/campaigns/{campaign_id}/delay",
        data={"delay_seconds": "15", "delay_variance_seconds": "2"},
    )
    assert paced.status_code == 200, paced.text

    removed = client.delete(f"/api/jobs/{celina['id']}")
    assert removed.status_code == 200, removed.text

    details = client.get(f"/api/batches/{campaign_id}").json()
    campaign = details["campaign"]
    assert campaign["subject"] == "Nowy temat kampanii"
    assert "<script" not in campaign["body"]
    assert campaign["cc_emails"] == "kopia@example.com"
    assert campaign["send_mode"] == "interval"
    assert campaign["delay_seconds"] == 15
    assert campaign["delay_variance_seconds"] == 2
    assert campaign["status"] == "scheduled"

    visible = [job for job in details["jobs"] if job["status"] != "cancelled"]
    assert len(visible) == 1
    assert visible[0]["to_email"] == "anna.nowak@example.com"
    assert visible[0]["subject"] == "Indywidualny temat Anny"
    assert visible[0]["initial_delay_seconds"] == 0
    cancelled = next(job for job in details["jobs"] if job["id"] == celina["id"])
    assert cancelled["status"] == "cancelled"
    queue = modules.api.redis_conn.lrange(f"campaign:{campaign_id}:queue", 0, -1)
    assert str(celina["id"]) not in queue
    assert schedule_score(modules.api, campaign_id) > modules.worker.now_ms()
    assert client.post(f"/api/campaigns/{campaign_id}/pause").status_code == 409


def test_recipient_edit_rejects_a_duplicate_of_the_same_file(client):
    allow_emails(client, "anna.nowak@example.com", "bartek.wisniewski@example.com")
    created = create_campaign(
        client,
        files=[
            {"name": "a.txt", "content": b"ta-sama", "email": "anna.nowak@example.com", "subject": "Jeden"},
            {"name": "b.txt", "content": b"ta-sama", "email": "bartek.wisniewski@example.com", "subject": "Dwa"},
        ],
        scheduled_for=future_iso(),
        subject="Kampania z dwoma tematami",
    )
    assert created.status_code == 200, created.text
    jobs = campaign_jobs(client, created.json()["campaign_id"])
    duplicate = client.put(f"/api/jobs/{jobs[1]['id']}", data={
        "to_email": "anna.nowak@example.com",
        "subject": "Jeden",
    })
    assert duplicate.status_code == 409


def test_running_campaign_accepts_pause_and_delay_but_not_content_edits(client, modules):
    allow_emails(client, "anna.nowak@example.com", "bartek@example.com")
    created = create_campaign(client, files=[
        {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
        {"name": "b.txt", "content": b"b", "email": "bartek@example.com"},
    ])
    campaign_id = created.json()["campaign_id"]
    job_id = campaign_jobs(client, campaign_id)[0]["id"]

    assert client.put(f"/api/campaigns/{campaign_id}", data={"subject": "za pozno"}).status_code == 409
    assert client.put(f"/api/jobs/{job_id}", data={"to_email": "anna.nowak@example.com"}).status_code == 409
    assert client.delete(f"/api/jobs/{job_id}").status_code == 409
    assert client.put(f"/api/campaigns/{campaign_id}/reschedule", data={"start_date": future_iso()}).status_code == 409
    assert client.put(f"/api/campaigns/{campaign_id}/job_delays", data={"job_delays": "{}"}).status_code == 409
    blocked_upload = client.post(
        f"/api/campaigns/{campaign_id}/files",
        files=[("files", ("c.txt", b"c", "text/plain"))],
        data={"file_emails": '{"c.txt": "anna.nowak@example.com"}'},
    )
    assert blocked_upload.status_code == 409
    assert client.post(f"/api/campaigns/{campaign_id}/resume").status_code == 409

    assert client.post(f"/api/campaigns/{campaign_id}/pause").status_code == 200
    assert client.post(f"/api/campaigns/{campaign_id}/pause").status_code == 200
    assert client.get(f"/api/batches/{campaign_id}").json()["campaign"]["status"] == "paused"
    assert redis_state(modules.api, campaign_id)["status"] == "paused"
    assert client.post(f"/api/campaigns/{campaign_id}/resume").status_code == 200
    assert redis_state(modules.api, campaign_id)["status"] == "running"

    modules.api.redis_conn.hset(
        f"campaign:{campaign_id}:state",
        mapping={"phase": "waiting", "wait_until_ts": "9999999999999", "status": "running"},
    )
    assert client.put(f"/api/campaigns/{campaign_id}/delay", data={"delay_seconds": "10"}).status_code == 200
    state = redis_state(modules.api, campaign_id)
    assert state["phase"] == "waiting"
    assert int(state["wait_until_ts"]) < 9999999999999
    stored = db_rows(modules.api, "SELECT delay_override_seconds FROM campaign WHERE id=:id", id=campaign_id)[0]
    assert stored["delay_override_seconds"] == 10
    countdown = client.get("/api/countdown", params={"campaign_id": campaign_id}).json()
    assert countdown["status"] == "running"
    assert countdown["endsAt"] > modules.worker.now_ms()
    assert "delay_updated" in event_types(modules.api, campaign_id)


def test_download_stays_inside_upload_directory(client, modules):
    allow_emails(client, "anna.nowak@example.com")
    created = create_campaign(client, files=[{
        "name": "a.txt",
        "content": b"tajne",
        "email": "anna.nowak@example.com",
    }])
    job_id = campaign_jobs(client, created.json()["campaign_id"])[0]["id"]
    with modules.api.engine.begin() as conn:
        from sqlalchemy import text
        conn.execute(
            text("UPDATE email_job SET file_path=:path WHERE id=:id"),
            {"path": "/etc/passwd", "id": job_id},
        )
    assert client.get(f"/api/download/{job_id}").status_code == 404
    assert client.get("/api/download/999999").status_code == 404


def test_unknown_campaign_and_job_are_missing(client):
    assert client.get("/api/batches/999").status_code == 404
    assert client.get("/api/campaigns/999/state").status_code == 404
    assert client.get("/api/countdown", params={"campaign_id": 999}).status_code == 404
    assert client.get("/api/campaigns/999/events").status_code == 404
    assert client.delete("/api/campaigns/999").status_code == 404
    assert client.put("/api/jobs/999", data={"to_email": "anna.nowak@example.com"}).status_code == 404
    assert client.delete("/api/jobs/999").status_code == 404


def test_send_modes_are_stored_as_seconds_between_messages(client):
    allow_emails(client, "anna.nowak@example.com", "bartek@example.com")
    interval = create_campaign(
        client,
        files=[
            {"name": "a.txt", "content": b"a", "email": "anna.nowak@example.com"},
            {"name": "b.txt", "content": b"b", "email": "bartek@example.com"},
        ],
        send_mode="interval",
        form={"interval_minutes": "2", "interval_variance_seconds": "0"},
        scheduled_for=future_iso(),
    )
    assert interval.status_code == 200, interval.text
    stored = client.get(f"/api/batches/{interval.json()['campaign_id']}").json()["campaign"]
    assert stored["send_mode"] == "interval"
    assert stored["delay_seconds"] == 120

    duration = create_campaign(
        client,
        files=[
            {"name": "c.txt", "content": b"c", "email": "anna.nowak@example.com"},
            {"name": "d.txt", "content": b"d", "email": "bartek@example.com"},
        ],
        send_mode="duration",
        form={"duration_minutes": "1", "duration_variance_minutes": "0"},
        scheduled_for=future_iso(),
        subject="Rozłożenie",
    )
    assert duration.status_code == 200, duration.text
    spread = client.get(f"/api/batches/{duration.json()['campaign_id']}").json()["campaign"]
    assert spread["delay_seconds"] == 60

    forced = create_campaign(
        client,
        files=[{"name": "e.txt", "content": b"e", "email": "anna.nowak@example.com"}],
        send_mode="interval",
        form={"interval_minutes": "9", "delay_seconds": "7", "delay_variance_seconds": "1"},
        scheduled_for=future_iso(),
        subject="Wymuszony odstęp",
    )
    assert forced.status_code == 200, forced.text
    override = client.get(f"/api/batches/{forced.json()['campaign_id']}").json()["campaign"]
    assert override["delay_seconds"] == 7
    assert override["delay_variance_seconds"] == 1
