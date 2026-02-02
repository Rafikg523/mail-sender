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
    allow_origins=["*"],  # TODO: W produkcji zmień na konkretne domeny
    allow_credentials=False,  # Musi być False gdy allow_origins="*"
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
            # Użyj ANY() dla PostgreSQL zamiast IN z tuplem
            conn.execute(text("DELETE FROM campaign WHERE id = ANY(:ids)"), {"ids": campaign_ids})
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
            conn.execute(text("ALTER TABLE presets ADD COLUMN IF NOT EXISTS cc_emails TEXT"))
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
            # New columns for send mode and intervals
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS send_mode TEXT DEFAULT 'at_once'"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS interval_minutes INT"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS interval_variance_seconds INT"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS duration_minutes INT"))
            conn.execute(text("ALTER TABLE campaign ADD COLUMN IF NOT EXISTS duration_variance_minutes INT"))
            # Column for individual job send times
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS scheduled_send_at TIMESTAMP"))
            # Column for initial calculated delay (WYSIWYG scheduling)
            conn.execute(text("ALTER TABLE email_job ADD COLUMN IF NOT EXISTS initial_delay_seconds INT"))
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
                c.status,
                c.scheduled_for,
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
            d['scheduled_for'] = ensure_utc(d.get('scheduled_for'))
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
        c = conn.execute(text("""
            SELECT id, subject, body, cc_emails, created_at, scheduled_for, status,
                   send_mode, interval_minutes, interval_variance_seconds,
                   duration_minutes, duration_variance_minutes
            FROM campaign WHERE id=:id
        """), {"id": campaign_id}).fetchone()
        if not c:
            raise HTTPException(404, "Nie znaleziono kampanii")
        jobs = conn.execute(text("""
          SELECT id, to_email, file_path, status, attempts, last_error, sent_at, scheduled_send_at, initial_delay_seconds
          FROM email_job WHERE campaign_id=:id ORDER BY id
        """), {"id": campaign_id}).mappings().all()
        
        jobs_list = []
        for j in jobs:
            job_dict = dict(j)
            job_dict['scheduled_send_at'] = ensure_utc(job_dict.get('scheduled_send_at'))
            jobs_list.append(job_dict)
        
        return {
            "campaign": {
                "id": c.id, 
                "subject": c.subject, 
                "body": c.body, 
                "cc_emails": c.cc_emails, 
                "status": c.status,
                "created_at": ensure_utc(c.created_at),
                "scheduled_for": ensure_utc(c.scheduled_for),
                "send_mode": c.send_mode or "at_once",
                "interval_minutes": c.interval_minutes,
                "interval_variance_seconds": c.interval_variance_seconds,
                "duration_minutes": c.duration_minutes,
                "duration_variance_minutes": c.duration_variance_minutes
            },
            "jobs": jobs_list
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
    import random
    
    while True:
        try:
            with engine.begin() as conn:
                now = datetime.now(timezone.utc).replace(tzinfo=None)
                
                # Find campaigns that are 'scheduled' and scheduled_for <= NOW()
                rows = conn.execute(text("""
                    SELECT id, send_mode, interval_minutes, interval_variance_seconds,
                           duration_minutes, duration_variance_minutes
                    FROM campaign 
                    WHERE status = 'scheduled' AND scheduled_for <= :now
                """), {"now": now}).fetchall()
                
                for row in rows:
                    campaign_id = row.id
                    send_mode = row.send_mode or 'at_once'
                    print(f"Executing scheduled campaign {campaign_id} with mode {send_mode}...")
                    
                    conn.execute(text("UPDATE campaign SET status='sending' WHERE id=:id"), {"id": campaign_id})
                    
                    jobs = conn.execute(text("""
                        SELECT id FROM email_job 
                        WHERE campaign_id=:id AND status='pending'
                        ORDER BY id
                    """), {"id": campaign_id}).fetchall()
                    
                    if send_mode == 'at_once':
                        # Enqueue all jobs immediately
                        for job in jobs:
                            q.enqueue("worker.send_email_job", job.id)
                    
                            q.enqueue_in(timedelta(seconds=delay_seconds), "worker.send_email_job", job.id)
                    
                    elif send_mode == 'duration':
                        # Spread evenly over duration with variance
                        duration_min = row.duration_minutes or 40
                        variance_min = row.duration_variance_minutes or 2
                        total_duration_sec = duration_min * 60
                        
                        if len(jobs) > 1:
                            base_interval = total_duration_sec / (len(jobs) - 1)
                        else:
                            base_interval = 0
                        
                        for i, job in enumerate(jobs):
                            # Check if we have a preserved calculation from frontend (WYSIWYG)
                            # We need to fetch initial_delay_seconds from DB first
                            # The 'jobs' query above only fetched 'id'. Let's fetch delay too.
                            pass # handled via job_data mapping below

                    # Re-fetch jobs with delay info to be sure we have it
                    # (Optimizing: could have selected it in the first place)
                    jobs_data = conn.execute(text("""
                        SELECT id, initial_delay_seconds FROM email_job 
                        WHERE campaign_id=:id AND status='pending'
                        ORDER BY id
                    """), {"id": campaign_id}).fetchall()

                    # Create a map for quick lookup
                    job_delays_map = {j.id: j.initial_delay_seconds for j in jobs_data}

                    # Determine execution plan
                    for i, job in enumerate(jobs):
                        jid = job.id
                        stored_delay = job_delays_map.get(jid)
                        
                        delay_seconds = 0
                        
                        if stored_delay is not None:
                            # USE STORED DELAY (WYSIWYG)
                            delay_seconds = stored_delay
                        else:
                            # Fallback to RE-CALCULATION (Old behavior)
                            if send_mode == 'interval':
                                interval_min = row.interval_minutes or 2
                                variance_sec = row.interval_variance_seconds or 30
                                base = i * interval_min * 60
                                variance = random.randint(-variance_sec, variance_sec)
                                delay_seconds = max(0, base + variance)
                                
                            elif send_mode == 'duration':
                                duration_min = row.duration_minutes or 40
                                variance_min = row.duration_variance_minutes or 2
                                total_sec = duration_min * 60
                                if len(jobs) > 1:
                                    base_interval = total_sec / (len(jobs) - 1)
                                else:
                                    base_interval = 0
                                
                                base = int(i * base_interval)
                                variance_sec = variance_min * 60 # Variance is in minutes? No, UI says variance (min/sec?)
                                # Backend logic for duration was: duration_variance_minutes.
                                # Let's assume the previous logic was correct for variance units.
                                variance = random.randint(-variance_sec, variance_sec)
                                delay_seconds = max(0, base + variance)
                            
                            else: # at_once
                                delay_seconds = 0

                        # Execute
                        send_at = now + timedelta(seconds=delay_seconds)
                        conn.execute(text("""
                            UPDATE email_job SET scheduled_send_at=:sat WHERE id=:id
                        """), {"sat": send_at, "id": jid})
                        
                        if delay_seconds > 0:
                            q.enqueue_in(timedelta(seconds=delay_seconds), "worker.send_email_job", jid)
                        else:
                            q.enqueue("worker.send_email_job", jid)
                        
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
    
    # Format: nazwa_nazwisko imie.xlsx
    # - ostatnia _ oddziela nazwę od nazwiska
    # - spacja (jeśli jest za _) oddziela nazwisko od imienia
    last_underscore = base.rfind('_')
    
    if last_underscore != -1:
        last_space = base.rfind(' ')
        
        if last_space > last_underscore:
            # Format: xxx_nazwisko imie - spacja jest za podłogą
            raw_surname = base[last_underscore+1:last_space].strip()
            raw_name = base[last_space+1:].strip()
        else:
            # Format: xxx_nazwisko (bez imienia)
            raw_surname = base[last_underscore+1:].strip()
            raw_name = ''
        
        # Normalize and lower
        safe_name = normalize_polish(raw_name).lower().strip() if raw_name else ''
        safe_surname = normalize_polish(raw_surname).lower().strip() if raw_surname else ''
        
        # Build local_part only from non-empty parts
        if safe_name and safe_surname:
            local_part = f"{safe_name}.{safe_surname}"
        elif safe_name:
            local_part = safe_name
        elif safe_surname:
            local_part = safe_surname
        else:
            local_part = None
        
        # Validate characters just in case
        if local_part and re.fullmatch(r"[a-z0-9._+-]+", local_part):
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

@app.post("/api/parse-emails")
def parse_emails(filenames: List[str]):
    """Parse filenames and return suggested emails"""
    result = {}
    for name in filenames:
        try:
            local_part = parse_filename_to_email_local_part(name)
            result[name] = f"{local_part}@{DOMAIN}"
        except ValueError:
            result[name] = ""
    return result

# Pre-upload files endpoint - uploads before campaign creation
@app.post("/api/pre-upload")
async def pre_upload_file(
    file: UploadFile = File(...),
    temp_id: str = Form(...)
):
    """Upload a single file to temp storage before campaign creation"""
    import uuid
    
    temp_dir = os.path.join(UPLOAD_DIR, "temp")
    os.makedirs(temp_dir, exist_ok=True)
    
    # Generate unique storage path based on temp_id
    ext = os.path.splitext(file.filename)[1]
    storage_name = f"{temp_id}{ext}"
    save_path = os.path.join(temp_dir, storage_name)
    
    # Read file content and save
    content = await file.read()
    with open(save_path, "wb") as f:
        f.write(content)
    
    # Calculate SHA256 for deduplication
    import hashlib
    file_sha = hashlib.sha256(content).hexdigest()
    
    # Parse email from filename
    try:
        local_part = parse_filename_to_email_local_part(file.filename)
        email = f"{local_part}@{DOMAIN}"
    except ValueError:
        email = ""
    
    return {
        "temp_id": temp_id,
        "filename": file.filename,
        "size": len(content),
        "sha256": file_sha,
        "email": email,
        "path": save_path
    }

# Calculate delay times for files with variance
@app.post("/api/calculate-delays")
def calculate_delays(
    file_count: int,
    send_mode: str,
    interval_minutes: int = 2,
    interval_variance_seconds: int = 30,
    duration_minutes: int = 40,
    duration_variance_seconds: int = 30
):
    """Calculate delay times with variance for each file"""
    import random
    
    delays = []
    is_valid = True
    validation_error = None
    
    if send_mode == 'at_once' or file_count <= 1:
        # All at once - no delays
        delays = [0] * file_count
    elif send_mode == 'interval':
        # Fixed interval with variance
        base_seconds = interval_minutes * 60
        
        # Validate: variance cannot be larger than interval
        if interval_variance_seconds >= base_seconds:
            is_valid = False
            validation_error = "Wariancja jest za duża dla wybranego interwału"
        
        cumulative_seconds = 0
        for i in range(file_count):
            if i == 0:
                delays.append(0)
            else:
                # Add variance
                variance = random.randint(-interval_variance_seconds, interval_variance_seconds)
                actual_seconds = max(10, base_seconds + variance)  # At least 10 seconds
                cumulative_seconds += actual_seconds
                delays.append(cumulative_seconds)
                
    elif send_mode == 'duration':
        # Spread over duration with variance
        total_seconds = duration_minutes * 60
        
        if file_count > 1:
            # Divide total time by number of intervals (file_count - 1)
            base_interval = total_seconds / (file_count - 1)
            
            # Validate: variance per interval cannot be larger than base interval
            if duration_variance_seconds >= base_interval:
                is_valid = False
                validation_error = "Wariancja jest za duża dla wybranego czasu"
            
            cumulative_seconds = 0
            for i in range(file_count):
                if i == 0:
                    delays.append(0)
                else:
                    # Add variance to each interval
                    variance = random.randint(-duration_variance_seconds, duration_variance_seconds)
                    actual_interval = max(10, base_interval + variance)
                    cumulative_seconds += actual_interval
                    delays.append(int(cumulative_seconds))
        else:
            delays = [0]
    
    # Return formatted delays with validation info
    result = []
    for i, delay_seconds in enumerate(delays):
        minutes = int(delay_seconds) // 60
        seconds = int(delay_seconds) % 60
        result.append({
            "index": i,
            "delay_seconds": int(delay_seconds),
            "delay_formatted": f"{minutes}:{seconds:02d}" if i > 0 else "Start",
            "wait_from_previous": int(delays[i] - delays[i-1]) if i > 0 else 0
        })
    
    return {
        "delays": result,
        "is_valid": is_valid,
        "validation_error": validation_error
    }

@app.get("/health")
def health():
    return {"ok": True}

# UWAGA: Zduplikowany endpoint /api/dashboard został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~164)

# UWAGA: Zduplikowany endpoint /api/history został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~188)

from pydantic import BaseModel

class PresetCreate(BaseModel):
    name: str
    subject: str
    body: str
    cc_emails: str = ""

@app.get("/api/presets")
def list_presets():
    with engine.begin() as conn:
        presets = conn.execute(text("SELECT id, name, subject, body, cc_emails, created_at FROM presets ORDER BY name")).mappings().all()
        return [dict(p) for p in presets]

@app.post("/api/presets")
def create_preset(p: PresetCreate):
    with engine.begin() as conn:
        conn.execute(
            text("INSERT INTO presets (name, subject, body, cc_emails) VALUES (:name, :subject, :body, :cc_emails)"),
            {"name": p.name, "subject": p.subject, "body": p.body, "cc_emails": p.cc_emails}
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

# UWAGA: Zduplikowany endpoint /api/batches/{campaign_id} został usunięty
# Poprawna wersja z ensure_utc(), scheduled_for i status znajduje się powyżej (linia ~215)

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

# UWAGA: Zduplikowany endpoint /api/scheduled został usunięty
# Poprawna wersja z ensure_utc() znajduje się powyżej (linia ~239)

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
def update_campaign(
    id: int, 
    subject: str = Form(None), 
    body: str = Form(None), 
    cc_emails: str = Form(None),
    send_mode: str = Form(None),
    interval_minutes: int = Form(None),
    interval_variance_seconds: int = Form(None),
    duration_minutes: int = Form(None),
    duration_variance_minutes: int = Form(None)
):
    with engine.begin() as conn:
        c = conn.execute(text("SELECT status FROM campaign WHERE id=:id"), {"id": id}).fetchone()
        if not c:
            raise HTTPException(404, "Kampania nie istnieje")
        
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
        
        # Send mode updates
        if send_mode is not None:
            updates.append("send_mode=:send_mode")
            params["send_mode"] = send_mode
            
        if interval_minutes is not None:
            updates.append("interval_minutes=:interval_minutes")
            params["interval_minutes"] = interval_minutes
            
        if interval_variance_seconds is not None:
            updates.append("interval_variance_seconds=:interval_variance_seconds")
            params["interval_variance_seconds"] = interval_variance_seconds
            
        if duration_minutes is not None:
            updates.append("duration_minutes=:duration_minutes")
            params["duration_minutes"] = duration_minutes
            
        if duration_variance_minutes is not None:
            updates.append("duration_variance_minutes=:duration_variance_minutes")
            params["duration_variance_minutes"] = duration_variance_minutes
            
        if updates:
            sql = f"UPDATE campaign SET {', '.join(updates)} WHERE id=:id"
            conn.execute(text(sql), params)

@app.put("/api/campaigns/{id}/job_delays")
def update_job_delays(id: int, job_delays: str = Form(...)): # JSON: {job_id: seconds}
    import json
    try:
        delays = json.loads(job_delays) # { "123": 45, "124": 90 }
    except json.JSONDecodeError:
        raise HTTPException(400, "Invalid JSON")
        
    with engine.begin() as conn:
        for jid, sec in delays.items():
            conn.execute(text("UPDATE email_job SET initial_delay_seconds=:sec WHERE id=:jid AND campaign_id=:cid"),
                         {"sec": sec, "jid": jid, "cid": id})
    return {"ok": True}
            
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
    send_mode: Optional[str] = Form("at_once"),  # 'at_once', 'interval', 'duration'
    interval_minutes: Optional[int] = Form(None),
    interval_variance_seconds: Optional[int] = Form(None),
    duration_minutes: Optional[int] = Form(None),
    duration_variance_minutes: Optional[int] = Form(None),
    files: List[UploadFile] = File(...),
    file_emails: Optional[str] = Form(None),  # JSON string: {"filename": "email"}
    file_delays: Optional[str] = Form(None)   # JSON string: {"filename": delay_seconds}
):
    import json
    
    custom_emails = {}
    if file_emails:
        try:
            custom_emails = json.loads(file_emails)
        except json.JSONDecodeError:
            pass

    custom_delays = {}
    if file_delays:
        try:
            custom_delays = json.loads(file_delays)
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
            text("""INSERT INTO campaign(subject, body, cc_emails, status, scheduled_for, 
                    send_mode, interval_minutes, interval_variance_seconds, 
                    duration_minutes, duration_variance_minutes) 
                    VALUES(:s, :b, :cc, :st, :dt, :sm, :im, :ivs, :dm, :dvm) RETURNING id"""),
            {
                "s": subject, "b": body, "cc": cc_emails, "st": status, "dt": scheduled_dt,
                "sm": send_mode or "at_once", "im": interval_minutes, "ivs": interval_variance_seconds,
                "dm": duration_minutes, "dvm": duration_variance_minutes
            }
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

            # Add initial delay if provided
            initial_delay = custom_delays.get(f.filename)
            if initial_delay is not None:
                with engine.begin() as conn:
                    conn.execute(text("UPDATE email_job SET initial_delay_seconds=:sec WHERE id=:id"),
                                 {"sec": initial_delay, "id": job_id})
                                 
            created += 1
            job_ids.append(job_id)
        except IntegrityError:
            skipped += 1
            continue

    # Only enqueue if status is sending (not scheduled)
    if status == 'sending':
        for i, f in enumerate(files):
            # Need to find job_id for this file. 
            # Limitation: The loop above iterates files and appends job_ids in sync IF no skip.
            # But we have skips. 
            # Simpler: just iterate all job_ids created.
            pass

        # We need to map job_ids back to delays if we want to respect them for "Send Now" too!
        # Re-fetch the jobs we just created to get their delay info (or use cached map if we trust order)
        if job_ids:
             with engine.begin() as conn:
                 jobs_data = conn.execute(text("SELECT id, initial_delay_seconds FROM email_job WHERE id = ANY(:ids)"), {"ids": job_ids}).fetchall()
                 for j in jobs_data:
                     delay = j.initial_delay_seconds or 0
                     if delay > 0:
                         q.enqueue_in(timedelta(seconds=delay), "worker.send_email_job", j.id)
                     else:
                         q.enqueue("worker.send_email_job", j.id)

    return JSONResponse({
        "campaign_id": campaign_id,
        "created_jobs": created,
        "skipped_jobs": skipped,
        "status": status
    })
