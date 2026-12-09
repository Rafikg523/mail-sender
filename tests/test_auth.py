import os

from helpers import password


def test_panel_requires_login_and_accepts_session_or_key(client):
    saved = dict(client.headers)
    client.headers.pop("X-API-Key", None)
    try:
        assert client.get("/api/dashboard").status_code == 401
        assert client.get("/docs").status_code == 401
        assert client.get("/health").status_code == 200
        assert client.get("/health").json() == {"ok": True}
        assert client.get("/docs", headers={"X-API-Key": password()}).status_code == 404
        assert client.request("OPTIONS", "/api/dashboard").status_code != 401

        rejected = client.post("/api/login", json={"password": "zle-haslo-12345"})
        assert rejected.status_code == 401
        assert "set-cookie" not in {name.lower() for name in rejected.headers}

        signed_in = client.post("/api/login", json={"password": password()})
        assert signed_in.status_code == 200
        cookie = signed_in.headers["set-cookie"].lower()
        assert "ms_session=" in cookie
        assert "httponly" in cookie
        assert client.get("/api/me").json() == {"ok": True}
        assert client.get("/api/dashboard").status_code == 200

        assert client.post("/api/logout").status_code == 200
        assert client.get("/api/me").status_code == 401

        bearer = client.get(
            "/api/me",
            headers={"Authorization": f"Bearer {password()}"},
        )
        assert bearer.status_code == 200
    finally:
        client.cookies.clear()
        client.headers.clear()
        client.headers.update(saved)


def test_login_lockout_does_not_disable_the_api_key(client, modules):
    modules.api.LOGIN_MAX_FAILURES = 2
    modules.api._login_failures.clear()
    saved = dict(client.headers)
    client.headers.pop("X-API-Key", None)
    try:
        assert client.post("/api/login", json={"password": "pierwsze-zle"}).status_code == 401
        assert client.post("/api/login", json={"password": "drugie-zle"}).status_code == 401
        locked = client.post("/api/login", json={"password": password()})
        assert locked.status_code == 429
    finally:
        client.cookies.clear()
        client.headers.clear()
        client.headers.update(saved)

    assert client.get("/api/me", headers={"X-API-Key": os.environ["APP_PASSWORD"]}).status_code == 200
