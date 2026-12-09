import os
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import text

ROOT = Path(__file__).resolve().parents[1]


def _ensure_env(upload_dir: Path) -> None:
    defaults = {
        "DATABASE_URL": "postgresql+psycopg2://mail:mail@127.0.0.1:55432/mailsender",
        "REDIS_URL": "redis://127.0.0.1:56379/0",
        "REDIS_PASSWORD": "test-redis-password",
        "APP_PASSWORD": "test-operator-password",
        "SESSION_SECRET": "test-session-secret-value-32",
        "DOMAIN": "example.com",
        "SMTP_DISABLED": "1",
        "SMTP_FROM": "no-reply@example.com",
        "SMTP_HOST": "localhost",
        "SMTP_PORT": "587",
        "RETENTION_DAYS": "30",
        "RETENTION_INTERVAL_SECONDS": "86400",
        "ENABLE_DOCS": "0",
        "COOKIE_SECURE": "0",
        "DEFAULT_DELAY_SECONDS": "0",
        "DEFAULT_DELAY_VARIANCE_SECONDS": "0",
        "MAX_RETRIES": "3",
        "RETRY_BASE_SECONDS": "30",
        "GLOBAL_SEND_MIN_INTERVAL_MS": "1000",
        "GLOBAL_MAX_SENDS_PER_MINUTE": "20",
        "GLOBAL_MAX_SENDS_PER_DAY": "500",
        "CORS_ALLOW_ORIGINS": "http://localhost:8081",
        "MAX_FILE_SIZE_MB": "25",
        "WORKER_POLL_INTERVAL": "0.5",
        "SCHEDULER_POLL_INTERVAL": "1",
    }
    for key, value in defaults.items():
        os.environ.setdefault(key, value)
    os.environ["UPLOAD_DIR"] = str(upload_dir)


def _prepare_path() -> None:
    for entry in (ROOT, ROOT / "worker", ROOT / "api"):
        path = str(entry)
        if path in sys.path:
            sys.path.remove(path)
        sys.path.insert(0, path)


def _snapshot(modules: SimpleNamespace) -> dict:
    api = modules.api
    worker = modules.worker
    return {
        "RETENTION_DAYS": api.RETENTION_DAYS,
        "LOGIN_MAX_FAILURES": api.LOGIN_MAX_FAILURES,
        "MAX_FILE_SIZE_BYTES": api.MAX_FILE_SIZE_BYTES,
        "MAX_FILES_PER_REQUEST": api.MAX_FILES_PER_REQUEST,
        "MAX_TEMP_FILES": api.MAX_TEMP_FILES,
        "MAX_DELAY_FILE_COUNT": api.MAX_DELAY_FILE_COUNT,
        "TEMP_UPLOAD_RETENTION_HOURS": api.TEMP_UPLOAD_RETENTION_HOURS,
        "SMTP_DISABLED": worker.SMTP_DISABLED,
        "MAX_RETRIES": worker.MAX_RETRIES,
        "RETRY_BASE_SECONDS": worker.RETRY_BASE_SECONDS,
        "GLOBAL_SEND_MIN_INTERVAL_MS": worker.GLOBAL_SEND_MIN_INTERVAL_MS,
        "GLOBAL_MAX_SENDS_PER_MINUTE": worker.GLOBAL_MAX_SENDS_PER_MINUTE,
        "GLOBAL_MAX_SENDS_PER_DAY": worker.GLOBAL_MAX_SENDS_PER_DAY,
    }


def _restore_settings(modules: SimpleNamespace) -> None:
    api = modules.api
    worker = modules.worker
    saved = modules.defaults
    api.RETENTION_DAYS = saved["RETENTION_DAYS"]
    api.LOGIN_MAX_FAILURES = saved["LOGIN_MAX_FAILURES"]
    api.MAX_FILE_SIZE_BYTES = saved["MAX_FILE_SIZE_BYTES"]
    api.MAX_FILES_PER_REQUEST = saved["MAX_FILES_PER_REQUEST"]
    api.MAX_TEMP_FILES = saved["MAX_TEMP_FILES"]
    api.MAX_DELAY_FILE_COUNT = saved["MAX_DELAY_FILE_COUNT"]
    api.TEMP_UPLOAD_RETENTION_HOURS = saved["TEMP_UPLOAD_RETENTION_HOURS"]
    worker.SMTP_DISABLED = saved["SMTP_DISABLED"]
    worker.MAX_RETRIES = saved["MAX_RETRIES"]
    worker.RETRY_BASE_SECONDS = saved["RETRY_BASE_SECONDS"]
    worker.GLOBAL_SEND_MIN_INTERVAL_MS = saved["GLOBAL_SEND_MIN_INTERVAL_MS"]
    worker.GLOBAL_MAX_SENDS_PER_MINUTE = saved["GLOBAL_MAX_SENDS_PER_MINUTE"]
    worker.GLOBAL_MAX_SENDS_PER_DAY = saved["GLOBAL_MAX_SENDS_PER_DAY"]
    api._login_failures.clear()


def _empty_storage(upload_dir: str) -> None:
    os.makedirs(upload_dir, exist_ok=True)
    for entry in os.scandir(upload_dir):
        if entry.is_dir():
            shutil.rmtree(entry.path)
        else:
            os.remove(entry.path)
    os.makedirs(os.path.join(upload_dir, "temp"), exist_ok=True)


def _reset_data(modules: SimpleNamespace) -> None:
    _restore_settings(modules)
    with modules.api.engine.begin() as conn:
        conn.execute(text(
            "TRUNCATE email_job, campaign, presets, verified_email RESTART IDENTITY CASCADE"
        ))
    modules.api.redis_conn.flushdb()
    _empty_storage(modules.api.UPLOAD_DIR)


@pytest.fixture(scope="session")
def modules(tmp_path_factory):
    upload_dir = tmp_path_factory.mktemp("uploads")
    _ensure_env(upload_dir)
    _prepare_path()

    import main as api_main
    import scheduler as mail_scheduler
    import worker as mail_worker

    loaded = SimpleNamespace(api=api_main, worker=mail_worker, scheduler=mail_scheduler)
    loaded.defaults = _snapshot(loaded)
    return loaded


@pytest.fixture(scope="session")
def app_client(modules):
    from fastapi.testclient import TestClient

    try:
        with modules.api.engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        modules.api.redis_conn.ping()
    except Exception as exc:
        pytest.fail(
            "Testy usługi potrzebują PostgreSQL i Redis. "
            "Lokalnie: docker compose -f tests/docker-compose.yml up -d --wait. "
            f"Szczegóły: {exc}"
        )

    with TestClient(modules.api.app) as client:
        client.headers["X-API-Key"] = os.environ["APP_PASSWORD"]
        yield client


@pytest.fixture
def client(app_client, modules):
    _reset_data(modules)
    app_client.cookies.clear()
    app_client.headers.clear()
    app_client.headers["X-API-Key"] = os.environ["APP_PASSWORD"]
    yield app_client
    _restore_settings(modules)
    app_client.cookies.clear()
    app_client.headers.clear()
    app_client.headers["X-API-Key"] = os.environ["APP_PASSWORD"]
