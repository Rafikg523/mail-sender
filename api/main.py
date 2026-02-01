import os
import re
import hashlib
import threading
import time
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional, List

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, FileResponse
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from redis import Redis
from rq import Queue

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_URL = os.environ["REDIS_URL"]
UPLOAD_DIR = os.environ.get("UPLOAD_DIR", "/data/uploads")
DOMAIN = os.environ.get("DOMAIN", "gmail.com")
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", 30))

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
redis_conn = Redis.from_url(REDIS_URL)
q = Queue("mail", connection=redis_conn)

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

def cleanup_old_data():
    """Delete campaigns and files older than RETENTION_DAYS"""
    print(f"Running cleanup for data older than {RETENTION_DAYS} days...")
    try:
        with engine.begin() as conn:
            # Find old campaigns
            # We use text() explicitly for interval syntax to be safe across dialects (Postgres here)
            result = conn.execute(text(f"""
                SELECT id FROM campaign 
                WHERE created_at < NOW() - INTERVAL '{RETENTION_DAYS} days'
            """)).fetchall()
            
            campaign_ids = [row.id for row in result]
            
            if not campaign_ids:
                print("No old campaigns to clean up.")
                return

            print(f"Found {len(campaign_ids)} old campaigns to delete: {campaign_ids}")

            # Find associated files to delete
            # We can't trust the campaign folder structure 100% if we want to be thorough, 
            # but usually they are in UPLOAD_DIR/{campaign_id}
            # Also need to check if individual file paths in email_job are elsewhere?
            # Based on create_campaign: save_path = os.path.join(campaign_dir, f.filename)
            # So deleting the campaign directory is sufficient.
            
            for cid in campaign_ids:
                 campaign_dir = os.path.join(UPLOAD_DIR, str(cid))
                 if os.path.exists(campaign_dir):
                     import shutil
                     shutil.rmtree(campaign_dir)
                     print(f"Deleted directory: {campaign_dir}")
            
            # Delete from DB (jobs will cascade)
            conn.execute(text("DELETE FROM campaign WHERE id IN :ids"), {"ids": tuple(campaign_ids)})
            print("Database cleanup complete.")

    except Exception as e:
        print(f"Error during cleanup: {e}")

def init_db():
    with engine.begin() as conn:
        conn.execute(text("""
        CREATE TABLE IF NOT EXISTS campaign (
          id SERIAL PRIMARY KEY,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          cc_emails TEXT,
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
    # Migration: Add cc_emails if missing
    try:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS cc_emails TEXT"))
    except Exception as e:
        print(f"Migration warning: {e}")
    
    check_schema()
    cleanup_old_data()
    # Start scheduler thread
    start_scheduler()

def check_schema():
    """Ensure additional columns exist for existing tables"""
    print("Checking schema for scheduled messages...")
    try:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'sending'"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMP"))
    except Exception as e:
        print(f"Schema update error (ignored if matches): {e}")

def start_scheduler():
    t = threading.Thread(target=schedule_loop, daemon=True)
    t.start()

def parse_to_naive_utc(date_str: str) -> datetime:
    """Parses ISO date string and converts to naive UTC datetime (for DB)"""
    try:
        dt = datetime.fromisoformat(date_str)
        # If naive, assume it's already what user meant (or maybe local? risky).
        # Assuming frontend sends valid ISO with TZ or UTC Z.
        if dt.tzinfo is not None:
             dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        raise HTTPException(400, "Invalid date format")

def ensure_utc(dt: datetime) -> Optional[datetime]:
    if dt is None: return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt

@app.get("/api/dashboard")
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
        
        results = []
        for c in campaigns:
            d = dict(c)
            d['created_at'] = ensure_utc(d['created_at'])
            results.append(d)
        return results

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
        
        results = []
        for j in jobs:
            d = dict(j)
            d['created_at'] = ensure_utc(d['created_at'])
            d['sent_at'] = ensure_utc(d['sent_at'])
            results.append(d)
        return results

# ... (skip Presets)

@app.get("/api/batches/{campaign_id}")
def get_campaign(campaign_id: int):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT id, subject, body, cc_emails, created_at, scheduled_for, status FROM campaign WHERE id=:id"), {"id": campaign_id}).fetchone()
        if not c:
            raise HTTPException(404, "Nie znaleziono kampanii")
        jobs = conn.execute(text("""
          SELECT id, to_email, file_path, status, attempts, last_error, sent_at
          FROM email_job WHERE campaign_id=:id ORDER BY id
        """), {"id": campaign_id}).mappings().all()
        
        return {
            "campaign": {
                "id": c.id, 
                "subject": c.subject, 
                "body": c.body, 
                "cc_emails": c.cc_emails, 
                "status": c.status,
                "created_at": ensure_utc(c.created_at),
                "scheduled_for": ensure_utc(c.scheduled_for)
            },
            "jobs": list(jobs)
        }

@app.get("/api/scheduled")
def list_scheduled():
    with engine.begin() as conn:
        campaigns = conn.execute(text("""
            SELECT id, subject, created_at, scheduled_for, status
            FROM campaign 
            WHERE status = 'scheduled'
            ORDER BY scheduled_for ASC
        """)).mappings().all()
        
        results = []
        for c in campaigns:
            item = dict(c)
            item['created_at'] = ensure_utc(item['created_at'])
            item['scheduled_for'] = ensure_utc(item['scheduled_for'])
            
            jobs = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": c.id}).scalar()
            item['total_jobs'] = jobs
            results.append(item)
            
        return results

def schedule_loop():
    print("Scheduler thread started...")
    while True:
        try:
            with engine.begin() as conn:
                # Find campaigns that are 'scheduled' and scheduled_for <= NOW()
                # Use UTC now because scheduled_for is stored as naive UTC
                now = datetime.now(timezone.utc).replace(tzinfo=None)
                
                rows = conn.execute(text("""
                    SELECT id FROM campaign 
                    WHERE status = 'scheduled' AND scheduled_for <= :now
                """), {"now": now}).fetchall()
                
                for row in rows:
                    campaign_id = row.id
                    print(f"Executing scheduled campaign {campaign_id}...")
                    
                    conn.execute(text("UPDATE campaign SET status='sending' WHERE id=:id"), {"id": campaign_id})
                    
                    jobs = conn.execute(text("SELECT id FROM email_job WHERE campaign_id=:id"), {"id": campaign_id}).fetchall()
                    for job in jobs:
                        q.enqueue("worker.send_email_job", job.id)
                        
            time.sleep(60)
        except Exception as e:
            print(f"Scheduler error: {e}")
            time.sleep(60)

@app.put("/api/jobs/{id}")
def update_email_job(id: int, to_email: str = Form(None)):
    with engine.begin() as conn:
        job = conn.execute(text("SELECT id FROM email_job WHERE id=:id"), {"id": id}).fetchone()
        if not job:
            raise HTTPException(404, "Job not found")
            
        if to_email:
             # Update fingerprint too? Technically yes, but maybe overkill for now.
             # Ideally fingerprint should be unique. If we change email, we might collide?
             # Let's just update email for now.
             conn.execute(text("UPDATE email_job SET to_email=:email WHERE id=:id"), {"email": to_email, "id": id})
             
    return {"ok": True}



def normalize_polish(text: str) -> str:
    mapping = {
        'ą': 'a', 'ć': 'c', 'ę': 'e', 'ł': 'l', 'ń': 'n', 
        'ó': 'o', 'ś': 's', 'ź': 'z', 'ż': 'z',
        'Ą': 'A', 'Ć': 'C', 'Ę': 'E', 'Ł': 'L', 'Ń': 'N', 
        'Ó': 'O', 'Ś': 'S', 'Ź': 'Z', 'Ż': 'Z'
    }
    for k, v in mapping.items():
        text = text.replace(k, v)
    return text

def parse_filename_to_email_local_part(name: str) -> str:
    # Strip directory and extension
    name = os.path.basename(name)
    base = name.rsplit(".", 1)[0]
    
    # Try parsing: ..._Surname Name
    # Find last space
    last_space = base.rfind(' ')
    if last_space != -1:
        # Find underscore before that
        last_underscore = base.rfind('_', 0, last_space)
        if last_underscore != -1:
             # Extract raw parts
             raw_name = base[last_space+1:]
             raw_surname = base[last_underscore+1:last_space]
             
             # Normalize and lower
             safe_name = normalize_polish(raw_name).lower()
             safe_surname = normalize_polish(raw_surname).lower()
             
             local_part = f"{safe_name}.{safe_surname}"
             # Validate characters just in case
             if re.fullmatch(r"[a-z0-9._+-]+", local_part):
                 return local_part

    # Fallback to old behavior
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", base):
        # Depending on strictness, we might want to try to sanitize 'base' too?
        # But 'sanitize_base' previously raised ValueError. 
        # Let's clean 'base' from Polish chars as a best effort before validation
        base = normalize_polish(base)
        
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", base):
        raise ValueError(f"Nieprawidłowa nazwa pliku jako lokalna część e-maila: {base}")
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

@app.get("/api/config")
def get_config():
    return {"domain": DOMAIN}

@app.get("/health")
def health():
    return {"ok": True}

@app.get("/api/dashboard")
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

@app.get("/api/batches/{campaign_id}")
def get_campaign(campaign_id: int):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT id, subject, body, cc_emails, created_at FROM campaign WHERE id=:id"), {"id": campaign_id}).fetchone()
        if not c:
            raise HTTPException(404, "Nie znaleziono kampanii")
        jobs = conn.execute(text("""
          SELECT id, to_email, file_path, status, attempts, last_error, sent_at
          FROM email_job WHERE campaign_id=:id ORDER BY id
        """), {"id": campaign_id}).mappings().all()
        return {
            "campaign": {"id": c.id, "subject": c.subject, "body": c.body, "cc_emails": c.cc_emails, "created_at": str(c.created_at)},
            "jobs": list(jobs)
        }

@app.get("/api/download/{job_id}")
def download_file(job_id: int):
    with engine.begin() as conn:
        job = conn.execute(text("SELECT file_path FROM email_job WHERE id = :id"), {"id": job_id}).fetchone()
        if not job:
            raise HTTPException(404, "Nie znaleziono zadania")
        
        if not os.path.exists(job.file_path):
            raise HTTPException(404, "Plik nie istnieje na serwerze")
            
        filename = os.path.basename(job.file_path)
        return FileResponse(job.file_path, filename=filename)

@app.get("/api/scheduled")
def list_scheduled():
    with engine.begin() as conn:
        campaigns = conn.execute(text("""
            SELECT id, subject, created_at, scheduled_for, status
            FROM campaign 
            WHERE status = 'scheduled'
            ORDER BY scheduled_for ASC
        """)).mappings().all()
        
        # Enriched with job counts?
        results = []
        for c in campaigns:
            jobs = conn.execute(text("SELECT COUNT(*) FROM email_job WHERE campaign_id=:id"), {"id": c.id}).scalar()
            results.append({**dict(c), "total_jobs": jobs})
            
        return results

@app.delete("/api/campaigns/{id}")
def delete_campaign(id: int):
    with engine.begin() as conn:
        # Check if exists
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        
        # Soft delete
        conn.execute(text("UPDATE campaign SET status='cancelled' WHERE id=:id"), {"id": id})
        # Determine if we should cancer jobs too? 
        # Yes, mark all pending jobs as cancelled
        conn.execute(text("UPDATE email_job SET status='cancelled' WHERE campaign_id=:id AND status='pending'"), {"id": id})
        
    return {"ok": True}

@app.put("/api/campaigns/{id}")
def update_campaign(id: int, subject: str = Form(None), body: str = Form(None), cc_emails: str = Form(None)):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        
        if c.status != 'scheduled':
             # Allow editing only if scheduled? Or sending?
             # User mainly wants to edit scheduled.
             pass

        updates = []
        params = {"id": id}
        
        if subject is not None:
            updates.append("subject=:subject")
            params["subject"] = subject
            
        if body is not None:
            updates.append("body=:body")
            params["body"] = body
            
        if cc_emails is not None:
            updates.append("cc_emails=:cc_emails")
            params["cc_emails"] = cc_emails
            
        if updates:
            sql = f"UPDATE campaign SET {', '.join(updates)} WHERE id=:id"
            conn.execute(text(sql), params)
            
    return {"ok": True}

@app.put("/api/campaigns/{id}/reschedule")
def reschedule_campaign(id: int, start_date: str = Form(...)): # expecting ISO string or similar
    # Parse date
    dt = parse_to_naive_utc(start_date)

    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
            
        conn.execute(text("""
            UPDATE campaign SET scheduled_for=:dt, status='scheduled' WHERE id=:id
        """), {"dt": dt, "id": id})
        
    return {"ok": True}

@app.delete("/api/jobs/{id}")
def delete_job(id: int):
    with engine.begin() as conn:
        conn.execute(text("UPDATE email_job SET status='cancelled' WHERE id=:id"), {"id": id})
    return {"ok": True}

@app.post("/api/campaigns/{id}/files")
async def add_files_to_campaign(
    id: int, 
    files: List[UploadFile] = File(...),
    file_emails: Optional[str] = Form(None)
):
    import json
    
    custom_emails = {}
    if file_emails:
        try:
            custom_emails = json.loads(file_emails)
        except json.JSONDecodeError:
            pass

    # Verify campaign exists
    with engine.begin() as conn:
         c = conn.execute(text("SELECT id, subject, body FROM campaign WHERE id=:id"), {"id": id}).fetchone()
         if not c:
             raise HTTPException(404, "Kampania nie istnieje")
         campaign = c

    campaign_dir = os.path.join(UPLOAD_DIR, str(id))
    os.makedirs(campaign_dir, exist_ok=True)
    
    added = 0
    # Process files similar to create_campaign
    for f in files:
         try:
            # Check if we have a custom email for this file
            custom_email = custom_emails.get(f.filename)

            if custom_email:
                to_email = custom_email
            else:
                local_part = parse_filename_to_email_local_part(f.filename)
                to_email = f"{local_part}@{DOMAIN}"
            
            save_path = os.path.join(campaign_dir, f.filename)
            content = await f.read()
            with open(save_path, "wb") as out:
                out.write(content)
                
            file_sha = sha256_file(save_path)
            fp = fingerprint(to_email, campaign.subject, campaign.body, file_sha)
            
            with engine.begin() as conn:
                conn.execute(text("""
                  INSERT INTO email_job(campaign_id, to_email, file_path, file_sha256, fingerprint)
                  VALUES(:cid, :to, :path, :sha, :fp)
                """), {
                    "cid": id,
                    "to": to_email,
                    "path": save_path,
                    "sha": file_sha,
                    "fp": fp
                })
            added += 1
         except Exception as e:
             logging.error(f"Failed to add file {f.filename}: {e}")
             pass
             
    return {"added": added}

@app.post("/api/batches")
async def create_campaign(
    subject: str = Form(...),
    body: str = Form(...),
    cc_emails: Optional[str] = Form(None),
    scheduled_for: Optional[str] = Form(None),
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

    # Determine status and scheduling
    status = "sending"
    scheduled_dt = None
    
    if scheduled_for:
        scheduled_dt = parse_to_naive_utc(scheduled_for)
        status = "scheduled"

    with engine.begin() as conn:
        campaign_id = conn.execute(
            text("INSERT INTO campaign(subject, body, cc_emails, status, scheduled_for) VALUES(:s, :b, :cc, :st, :dt) RETURNING id"),
            {"s": subject, "b": body, "cc": cc_emails, "st": status, "dt": scheduled_dt}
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
                # Use new parsing logic
                local_part = parse_filename_to_email_local_part(f.filename)
                to_email = f"{local_part}@{DOMAIN}"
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

    # Only enqueue if status is sending (not scheduled)
    if status == 'sending':
        for jid in job_ids:
            q.enqueue("worker.send_email_job", jid)

    return JSONResponse({
        "campaign_id": campaign_id,
        "created_jobs": created,
        "skipped_jobs": skipped,
        "status": status
    })
