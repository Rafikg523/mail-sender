import os
import re
import hashlib
from datetime import datetime
from typing import Optional, List

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from redis import Redis
from rq import Queue

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_URL = os.environ["REDIS_URL"]
UPLOAD_DIR = os.environ.get("UPLOAD_DIR", "/data/uploads")
DOMAIN = os.environ.get("DOMAIN", "gmail.com")

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
redis_conn = Redis.from_url(REDIS_URL)
q = Queue("mail", connection=redis_conn)

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:8081"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

def init_db():
    with engine.begin() as conn:
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS campaign (
          id SERIAL PRIMARY KEY,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        """))
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS email_job (
          id SERIAL PRIMARY KEY,
          campaign_id INT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
          to_email TEXT NOT NULL,
          file_path TEXT NOT NULL,
          file_sha256 TEXT NOT NULL,
          fingerprint TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INT NOT NULL DEFAULT 0,
          last_error TEXT,
          smtp_message_id TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          sent_at TIMESTAMP
        );
        """))
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS presets (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        """))

@app.on_event("startup")
def on_startup():
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    init_db()

def sanitize_base(name: str) -> str:
    base = name.rsplit(".", 1)[0]
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", base):
        raise ValueError("Nieprawidłowa nazwa pliku jako lokalna część e-maila")
    return base

def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def fingerprint(to_email: str, subject: str, body: str, file_sha: str) -> str:
    h = hashlib.sha256()
    h.update(to_email.encode("utf-8"))
    h.update(b"\0")
    h.update(subject.encode("utf-8"))
    h.update(b"\0")
    h.update(body.encode("utf-8"))
    h.update(b"\0")
    h.update(file_sha.encode("utf-8"))
    return h.hexdigest()

@app.get("/health")
def health():
    return {"ok": True}

@app.get("/api/campaigns")
def list_campaigns():
    with engine.begin() as conn:
        campaigns = conn.execute(text("""
            SELECT 
                c.id, 
                c.subject, 
                c.created_at,
                COUNT(j.id) as total_jobs,
                COUNT(CASE WHEN j.status = 'sent' THEN 1 END) as sent_jobs,
                COUNT(CASE WHEN j.status = 'failed' THEN 1 END) as failed_jobs
            FROM campaign c
            LEFT JOIN email_job j ON c.id = j.campaign_id
            GROUP BY c.id
            ORDER BY c.created_at DESC
        """)).mappings().all()
        return [dict(c) for c in campaigns]

@app.get("/api/history")
def get_history(email: str):
    with engine.begin() as conn:
        jobs = conn.execute(text("""
            SELECT 
                j.id, 
                j.campaign_id, 
                c.subject, 
                j.status, 
                j.sent_at, 
                j.created_at
            FROM email_job j
            JOIN campaign c ON j.campaign_id = c.id
            WHERE j.to_email = :email
            ORDER BY j.created_at DESC
        """), {"email": email}).mappings().all()
        return [dict(j) for j in jobs]

from pydantic import BaseModel

class PresetCreate(BaseModel):
    name: str
    subject: str
    body: str

@app.get("/api/presets")
def list_presets():
    with engine.begin() as conn:
        presets = conn.execute(text("SELECT id, name, subject, body, created_at FROM presets ORDER BY name")).mappings().all()
        return [dict(p) for p in presets]

@app.post("/api/presets")
def create_preset(p: PresetCreate):
    with engine.begin() as conn:
        conn.execute(
            text("INSERT INTO presets (name, subject, body) VALUES (:name, :subject, :body)"),
            {"name": p.name, "subject": p.subject, "body": p.body}
        )
    return {"ok": True}

@app.delete("/api/presets/{preset_id}")
def delete_preset(preset_id: int):
    with engine.begin() as conn:
        conn.execute(
            text("DELETE FROM presets WHERE id = :id"),
            {"id": preset_id}
        )
    return {"ok": True}

@app.get("/api/email-job/{campaign_id}")
def get_campaign(campaign_id: int):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT id, subject, body, created_at FROM campaign WHERE id=:id"), {"id": campaign_id}).fetchone()
        if not c:
            raise HTTPException(404, "Nie znaleziono kampanii")
        jobs = conn.execute(text("""
          SELECT id, to_email, file_path, status, attempts, last_error, sent_at
          FROM email_job WHERE campaign_id=:id ORDER BY id
        """), {"id": campaign_id}).mappings().all()
        return {
            "campaign": {"id": c.id, "subject": c.subject, "body": c.body, "created_at": str(c.created_at)},
            "jobs": list(jobs)
        }

@app.post("/api/email-job")
async def create_campaign(
    subject: str = Form(...),
    body: str = Form(...),
    files: List[UploadFile] = File(...),
    file_emails: Optional[str] = Form(None)  # JSON string: {"filename": "email"}
):
    import json
    
    custom_emails = {}
    if file_emails:
        try:
            custom_emails = json.loads(file_emails)
        except json.JSONDecodeError:
            pass

    if not files:
        raise HTTPException(400, "Brak plików")
    for f in files:
        if not f.filename.lower().endswith(".xlsx"):
            raise HTTPException(400, f"Dozwolone tylko .xlsx: {f.filename}")

    with engine.begin() as conn:
        campaign_id = conn.execute(
            text("INSERT INTO campaign(subject, body) VALUES(:s, :b) RETURNING id"),
            {"s": subject, "b": body}
        ).scalar_one()

    campaign_dir = os.path.join(UPLOAD_DIR, str(campaign_id))
    os.makedirs(campaign_dir, exist_ok=True)

    created = 0
    skipped = 0
    job_ids = []

    for f in files:
        # Check if we have a custom email for this file
        custom_email = custom_emails.get(f.filename)

        if custom_email:
            to_email = custom_email
        else:
            try:
                base = sanitize_base(f.filename)
                to_email = f"{base}@{DOMAIN}"
            except ValueError as e:
                with engine.begin() as conn:
                    conn.execute(text("""
                      INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint, status, last_error)
                      VALUES(:cid, :to, :fp, :sha, :finger, 'failed', :err)
                    """), {
                        "cid": campaign_id,
                        "to": "invalid",
                        "fp": f"invalid:{f.filename}",
                        "sha": "invalid",
                        "finger": hashlib.sha256(f"invalid:{campaign_id}:{f.filename}".encode()).hexdigest(),
                        "err": str(e)
                    })
                skipped += 1
                continue

        save_path = os.path.join(campaign_dir, f.filename)

        content = await f.read()
        with open(save_path, "wb") as out:
            out.write(content)

        file_sha = sha256_file(save_path)
        fp = fingerprint(to_email, subject, body, file_sha)

        try:
            with engine.begin() as conn:
                job_id = conn.execute(text("""
                  INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint)
                  VALUES(:cid, :to, :path, :sha, :fp)
                  RETURNING id
                """), {
                    "cid": campaign_id,
                    "to": to_email,
                    "path": save_path,
                    "sha": file_sha,
                    "fp": fp
                }).scalar_one()
            created += 1
            job_ids.append(job_id)
        except IntegrityError:
            skipped += 1
            continue

    for jid in job_ids:
        q.enqueue("worker.send_email_job", jid)

    return JSONResponse({
        "campaign_id": campaign_id,
        "created_jobs": created,
        "skipped_jobs": skipped
    })
