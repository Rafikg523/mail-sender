from helpers import allow_emails, create_campaign


def test_filename_rules_and_html_sanitizer(modules):
    parse = modules.api.parse_filename_to_email_local_part
    assert parse("umowa_kowalski jan.pdf") == "jan.kowalski"
    assert parse("dokument_żółkiewski żóła.pdf") == "zola.zolkiewski"
    assert parse("dokument_kowalski.pdf") == "kowalski"
    try:
        parse("???.bin")
    except ValueError:
        pass
    else:
        raise AssertionError("nieprawidłowa nazwa powinna zostać odrzucona")

    clean = modules.api.sanitize_html(
        '<p style="color:red" onclick="alert(1)">Cześć</p>'
        '<script>alert(1)</script>'
        '<a href="javascript:alert(1)">link</a>'
    )
    assert "Cześć" in clean
    assert "<script" not in clean
    assert "onclick" not in clean
    assert "javascript:" not in clean

    delay = modules.api.compute_delay_config(
        total_count=4,
        send_mode="interval",
        interval_minutes=2,
        interval_variance_seconds=5,
        duration_minutes=None,
        duration_variance_seconds=None,
        delay_seconds=9,
        delay_variance_seconds=1,
    )
    assert delay == {"delay_seconds": 9, "delay_variance_seconds": 1}

    spread = modules.api.compute_delay_config(
        total_count=3,
        send_mode="duration",
        interval_minutes=None,
        interval_variance_seconds=None,
        duration_minutes=2,
        duration_variance_seconds=0,
        delay_seconds=None,
        delay_variance_seconds=None,
    )
    assert spread["delay_seconds"] == 60


def test_plain_text_conversion_removes_markup(modules):
    assert modules.worker.html_to_text("<p>Cześć <b>Anno</b></p><script>x</script>") == "Cześć Anno"
    assert modules.worker.truncate_error("") == ""
    assert len(modules.worker.truncate_error("x" * 5000)) == modules.worker.MAX_ERROR_LENGTH


def test_verified_address_book(client):
    created = client.post("/api/verified-emails", json={"email": "Anna.Nowak@Example.com"})
    assert created.json() == {"ok": True, "email": "anna.nowak@example.com", "added": True}
    again = client.post("/api/verified-emails", json={"email": "anna.nowak@example.com"})
    assert again.json()["added"] is False
    assert client.post("/api/verified-emails", json={"email": "nie-email"}).status_code == 400

    checked = client.post("/api/verified-emails/check", json={
        "emails": ["Anna.Nowak@Example.com", "anna.nowak@example.com", "brak@example.com", "zle"],
    })
    body = checked.json()
    assert body["statuses"] == {"anna.nowak@example.com": True, "brak@example.com": False}
    assert body["verified_emails"] == ["anna.nowak@example.com"]

    listed = client.get("/api/verified-emails").json()
    assert [row["email"] for row in listed] == ["anna.nowak@example.com"]

    removed = client.delete("/api/verified-emails", params={"email": "Anna.Nowak@Example.com"})
    assert removed.json()["deleted"] is True
    missing = client.delete("/api/verified-emails", params={"email": "anna.nowak@example.com"})
    assert missing.json()["deleted"] is False
    assert client.delete("/api/verified-emails", params={"email": "zle"}).status_code == 400


def test_panel_parses_filenames_and_calculates_delays(client):
    assert client.get("/api/config").json() == {"domain": "example.com"}

    parsed = client.post("/api/parse-emails", params=[
        ("filenames", "umowa_kowalski jan.pdf"),
        ("filenames", "dokument_żółkiewski żóła.pdf"),
        ("filenames", "???.bin"),
    ])
    assert parsed.status_code == 200, parsed.text
    assert parsed.json() == {
        "umowa_kowalski jan.pdf": "jan.kowalski@example.com",
        "dokument_żółkiewski żóła.pdf": "zola.zolkiewski@example.com",
        "???.bin": "",
    }

    at_once = client.post("/api/calculate-delays", params={
        "file_count": 3,
        "send_mode": "at_once",
    })
    assert at_once.status_code == 200, at_once.text
    delays = at_once.json()["delays"]
    assert [item["delay_seconds"] for item in delays] == [0, 0, 0]
    assert delays[0]["delay_formatted"] == "Start"
    assert delays[1]["delay_formatted"] == "0:00"

    interval = client.post("/api/calculate-delays", params={
        "file_count": 3,
        "send_mode": "interval",
        "interval_minutes": 2,
        "interval_variance_seconds": 0,
    })
    assert [item["delay_seconds"] for item in interval.json()["delays"]] == [0, 120, 240]
    assert interval.json()["is_valid"] is True

    too_wide = client.post("/api/calculate-delays", params={
        "file_count": 3,
        "send_mode": "interval",
        "interval_minutes": 1,
        "interval_variance_seconds": 61,
    })
    assert too_wide.json()["is_valid"] is False

    duration = client.post("/api/calculate-delays", params={
        "file_count": 3,
        "send_mode": "duration",
        "duration_minutes": 2,
        "duration_variance_seconds": 0,
    })
    assert [item["delay_seconds"] for item in duration.json()["delays"]] == [0, 60, 120]

    crowded = client.post("/api/calculate-delays", params={
        "file_count": 3,
        "send_mode": "duration",
        "duration_minutes": 1,
        "duration_variance_seconds": 31,
    })
    assert crowded.json()["is_valid"] is False
    assert client.post("/api/calculate-delays", params={"file_count": 1001, "send_mode": "at_once"}).status_code == 400
    assert client.post("/api/calculate-delays", params={"file_count": -1, "send_mode": "at_once"}).status_code == 400


def test_presets_keep_sanitized_body_and_only_verified_cc(client):
    assert client.get("/api/presets").json() == []
    allow_emails(client, "kopia@example.com")

    rejected = client.post("/api/presets", json={
        "name": "Oferta",
        "subject": "Temat",
        "body": "<p>Treść</p>",
        "cc_emails": "obcy@example.com",
    })
    assert rejected.status_code == 400

    created = client.post("/api/presets", json={
        "name": "Oferta",
        "subject": "Temat oferty",
        "body": "<p>Treść</p><script>alert(1)</script>",
        "cc_emails": "Kopia@Example.com",
    })
    assert created.status_code == 200, created.text

    presets = client.get("/api/presets").json()
    assert len(presets) == 1
    assert presets[0]["name"] == "Oferta"
    assert presets[0]["cc_emails"] == "kopia@example.com"
    assert "<script" not in presets[0]["body"]
    assert "Treść" in presets[0]["body"]

    assert client.delete(f"/api/presets/{presets[0]['id']}").status_code == 200
    assert client.get("/api/presets").json() == []
    assert client.delete("/api/presets/999").status_code == 200


def test_cc_history_collects_addresses_used_in_campaigns(client):
    assert client.get("/api/cc-history").json() == []
    allow_emails(client, "anna@example.com", "kopia@example.com", "druga@example.com")

    first = create_campaign(
        client,
        files=[{"name": "a.txt", "content": b"jeden", "email": "anna@example.com"}],
        cc="Kopia@Example.com, druga@example.com",
    )
    assert first.status_code == 200, first.text
    second = create_campaign(
        client,
        files=[{"name": "b.txt", "content": b"dwa", "email": "anna@example.com"}],
        cc="druga@example.com",
        subject="Inny temat",
    )
    assert second.status_code == 200, second.text

    assert client.get("/api/cc-history").json() == ["druga@example.com", "kopia@example.com"]
