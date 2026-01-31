import os
import mimetypes
import smtplib
from email.message import EmailMessage
from datetime import datetime

from sqlalchemy import create_engine, text

DATABASE_URL = os.environ["DATABASE_URL"]

SMTP_HOST = os.environ["SMTP_HOST"]
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "")
SMTP_PASS = os.environ.get("SMTP_PASS", "")
SMTP_FROM = os.environ["SMTP_FROM"]
SMTP_STARTTLS = os.environ.get("SMTP_STARTTLS", "1") == "1"

engine = create_engine(DATABASE_URL, pool_pre_ping=True)

def send_smtp(msg: EmailMessage):
    with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=30) as s:
        s.ehlo()
        if SMTP_STARTTLS:
            s.starttls()
            s.ehlo()
        if SMTP_USER:
            s.login(SMTP_USER, SMTP_PASS)
        s.send_message(msg)

def send_email_job(job_id: int):
    with engine.begin() as conn:
        job = conn.execute(text("""
          SELECT j.id, j.to_email, j.file_path, j.status, j.attempts, j.last_error,
                 c.subject, c.body, c.cc_emails
          FROM email_job j
          JOIN campaign c ON c.id = j.campaign_id
          WHERE j.id = :id
          FOR UPDATE
        """), {"id": job_id}).mappings().fetchone()

        if not job:
            return

        if job["status"] == "sent":
            return

        conn.execute(text("""
          UPDATE email_job SET status='sending', attempts=attempts+1, last_error=NULL
          WHERE id=:id
        """), {"id": job_id})

    msg = EmailMessage()
    msg["Subject"] = job["subject"]
    msg["From"] = SMTP_FROM
    msg["To"] = job["to_email"]
    if job["cc_emails"]:
        msg["Cc"] = job["cc_emails"]
    msg.set_content(job["body"], subtype="html")

    ctype, encoding = mimetypes.guess_type(job["file_path"])
    if not ctype:
        ctype = "application/octet-stream"
    maintype, subtype = ctype.split("/", 1)

    with open(job["file_path"], "rb") as f:
        data = f.read()

    filename = os.path.basename(job["file_path"])
    msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=filename)

    try:
        send_smtp(msg)
        with engine.begin() as conn:
            conn.execute(text("""
              UPDATE email_job
              SET status='sent', sent_at=NOW()
              WHERE id=:id
            """), {"id": job_id})
    except Exception as e:
        with engine.begin() as conn:
            conn.execute(text("""
              UPDATE email_job
              SET status='failed', last_error=:err
              WHERE id=:id
            """), {"id": job_id, "err": str(e)})
        raise
