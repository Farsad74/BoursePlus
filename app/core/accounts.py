"""SQLite identities. Only the server-issued session determines workspace ownership."""

import hashlib
import hmac
import os
import re
import secrets
import smtplib
import sqlite3
import ssl
import time
from contextlib import contextmanager
from email.message import EmailMessage
from urllib.parse import urlsplit

from fastapi import BackgroundTasks, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse, JSONResponse
from pydantic import BaseModel, Field

from app.core.auth import cookie_name, using_https
from app.core.config import TEMPLATES_DIR

DAY = 86400
INVALID = "اطلاعات واردشده نادرست است یا اعتبار آن پایان یافته است."


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def derive(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600000)


def smtp_send(to, subject, body):
    msg = EmailMessage()
    msg["From"] = os.environ["SMTP_FROM"]
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    port = int(os.getenv("SMTP_PORT", "465"))
    ctx = ssl.create_default_context()
    host = os.environ["SMTP_HOST"]
    with (
        smtplib.SMTP_SSL(host, port, context=ctx, timeout=15)
        if port == 465
        else smtplib.SMTP(host, port, timeout=15)
    ) as server:
        if port != 465:
            server.starttls(context=ctx)
        server.login(os.environ["SMTP_USER"], os.environ["SMTP_PASS"])
        server.send_message(msg)


class Form(BaseModel):
    email: str = Field("", max_length=254)
    password: str = Field("", max_length=128)
    code: str = Field("", max_length=128)


class Accounts:
    def __init__(self, root, sender=None):
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root = root
        self.sender = sender or smtp_send
        self.path = root / "accounts.sqlite3"
        self.path.touch(mode=0o600, exist_ok=True)
        with self.db() as db:
            db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS users(
              id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt BLOB NOT NULL,
              verifier BLOB NOT NULL, admin INTEGER NOT NULL, locked INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS sounds(
              uid TEXT REFERENCES users(id) ON DELETE CASCADE, kind TEXT, enabled INTEGER,
              PRIMARY KEY(uid,kind));
            CREATE TABLE IF NOT EXISTS sessions(
              token TEXT PRIMARY KEY, uid TEXT REFERENCES users(id) ON DELETE CASCADE, expires INTEGER);
            CREATE TABLE IF NOT EXISTS challenges(
              email TEXT, purpose TEXT, secret TEXT, expires INTEGER, attempts INTEGER,
              PRIMARY KEY(email,purpose));
            CREATE TABLE IF NOT EXISTS limits(bucket TEXT PRIMARY KEY, hits INTEGER, expires INTEGER);
            CREATE TABLE IF NOT EXISTS deliveries(ref TEXT PRIMARY KEY, created INTEGER, state TEXT);
            CREATE TABLE IF NOT EXISTS secrets(id INTEGER PRIMARY KEY, value BLOB);
            """)
            db.execute(
                "INSERT OR IGNORE INTO secrets VALUES(1,?)", (secrets.token_bytes(32),)
            )
            self.key = db.execute("SELECT value FROM secrets WHERE id=1").fetchone()[0]

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    def identity(self, token):
        if not token:
            return None
        with self.db() as db:
            row = db.execute(
                """SELECT id,email,admin FROM users JOIN sessions ON uid=id
                             WHERE token=? AND expires>? AND locked=0""",
                (digest(token), time.time()),
            ).fetchone()
            if not row:
                return None
            sounds = [
                r[0]
                for r in db.execute(
                    "SELECT kind FROM sounds WHERE uid=? AND enabled=1", (row["id"],)
                )
            ]
            return dict(row, sounds=sounds)

    def limit(self, name, maximum, seconds):
        now = int(time.time())
        with self.db() as db:
            for table in ("limits", "sessions", "challenges"):
                db.execute(f"DELETE FROM {table} WHERE expires<=?", (now,))
            key = digest(name)
            db.execute(
                """INSERT INTO limits VALUES(?,1,?) ON CONFLICT(bucket)
                       DO UPDATE SET hits=hits+1""",
                (key, now + seconds),
            )
            hits = db.execute(
                "SELECT hits FROM limits WHERE bucket=?", (key,)
            ).fetchone()[0]
        if hits > maximum:
            raise HTTPException(
                429, "تعداد تلاش‌ها زیاد است. کمی بعد دوباره امتحان کنید."
            )

    def signature(self, email, purpose, value):
        return hmac.digest(
            self.key, f"{purpose}:{email}:{value}".encode(), "sha256"
        ).hex()

    def deliver(self, ref, email, purpose, signature, body):
        try:
            self.sender(
                email,
                "بورس پلاس | تأیید ایمیل"
                if purpose == "register"
                else "بورس پلاس | بازیابی رمز عبور",
                body,
            )
            state = "accepted"
        except Exception as exc:
            state = "failed " + type(exc).__name__
        with self.db() as db:
            if state != "accepted":
                db.execute(
                    "DELETE FROM challenges WHERE email=? AND purpose=? AND secret=?",
                    (email, purpose, signature),
                )
            db.execute("UPDATE deliveries SET state=? WHERE ref=?", (state, ref))

    def issue(self, email, purpose, tasks):
        self.limit("mail:" + email, 4, 900)
        base = os.getenv("APP_URL", "").rstrip("/")
        if not os.getenv("ADMIN_EMAIL", "").strip():
            raise HTTPException(503, "ایمیل مدیر سامانه تنظیم نشده است.")
        if self.sender is smtp_send and not all(
            os.getenv(k) for k in ("SMTP_USER", "SMTP_PASS", "SMTP_FROM", "SMTP_HOST")
        ):
            raise HTTPException(503, "سرویس ارسال ایمیل پیکربندی نشده است.")
        if purpose == "forgot" and (
            urlsplit(base).scheme != "https" or not urlsplit(base).hostname
        ):
            raise HTTPException(503, "نشانی امن سایت تنظیم نشده است.")
        signup = purpose == "register"
        value = (
            str(secrets.randbelow(900000) + 100000)
            if signup
            else secrets.token_urlsafe(32)
        )
        signature = self.signature(email, purpose, value)
        ref = secrets.token_hex(6)
        now = int(time.time())
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT locked FROM users WHERE email=?", (email,)
            ).fetchone()
            eligible = row is None if signup else row is not None and not row["locked"]
            db.execute("DELETE FROM deliveries WHERE created<?", (now - 7 * DAY,))
            db.execute(
                "INSERT INTO deliveries VALUES(?,?,?)",
                (ref, now, "queued" if eligible else "skipped"),
            )
            if eligible:
                db.execute(
                    "INSERT OR REPLACE INTO challenges VALUES(?,?,?,?,0)",
                    (email, purpose, signature, now + (600 if signup else 1800)),
                )
                body = (
                    "کد تأیید شما برای ۱۰ دقیقه معتبر است.\n" + value
                    if signup
                    else "این لینک تا ۳۰ دقیقه معتبر است. اگر درخواست نداده‌اید آن را نادیده بگیرید.\n"
                    + base
                    + "/login#reset="
                    + value
                )
                tasks.add_task(self.deliver, ref, email, purpose, signature, body)
        return {"ref": ref}

    def redeem(self, email, action, form):
        if not 10 <= len(form.password) <= 128:
            raise HTTPException(400, "رمز باید دست‌کم ۱۰ نویسه داشته باشد.")
        purpose = "register" if action == "verify" else "forgot"
        signature = self.signature(email, purpose, form.code)
        salt = secrets.token_bytes(16)
        verifier = derive(form.password, salt)
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT * FROM challenges WHERE email=? AND purpose=?", (email, purpose)
            ).fetchone()
            if not row or row["attempts"] >= 5 or row["expires"] <= time.time():
                raise HTTPException(400, INVALID)
            if hmac.compare_digest(signature, row["secret"]):
                if action == "verify":
                    admin = email == os.getenv("ADMIN_EMAIL", "").strip().lower()
                    db.execute(
                        "INSERT INTO users VALUES(?,?,?,?,?,0)",
                        (secrets.token_hex(16), email, salt, verifier, admin),
                    )
                else:
                    if not db.execute(
                        "UPDATE users SET salt=?, verifier=? WHERE email=? AND locked=0",
                        (salt, verifier, email),
                    ).rowcount:
                        raise HTTPException(400, INVALID)
                    db.execute(
                        "DELETE FROM sessions WHERE uid=(SELECT id FROM users WHERE email=?)",
                        (email,),
                    )
                db.execute("DELETE FROM challenges WHERE email=?", (email,))
                return {"ok": True}
            if action == "verify":
                db.execute(
                    "UPDATE challenges SET attempts=attempts+1 WHERE email=? AND purpose=?",
                    (email, purpose),
                )
        raise HTTPException(400, INVALID)

    def login(self, email, password):
        self.limit("login:" + email, 10, 600)
        with self.db() as db:
            row = db.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
            key = derive(password, row["salt"] if row else bytes(16))
            if (
                not row
                or row["locked"]
                or not hmac.compare_digest(key, row["verifier"])
            ):
                raise HTTPException(401, INVALID)
            token = secrets.token_urlsafe(32)
            if not db.execute(
                """INSERT INTO sessions SELECT ?,id,? FROM users
                              WHERE id=? AND locked=0 AND verifier=?""",
                (digest(token), int(time.time()) + DAY, row["id"], key),
            ).rowcount:
                raise HTTPException(401, INVALID)
        return token


def routes(app, accounts, get_collector):
    @app.get("/login")
    def login_page():
        return FileResponse(TEMPLATES_DIR / "access.html")

    @app.post("/logout")
    def logout(request: Request):
        name = cookie_name(request)
        with accounts.db() as db:
            db.execute(
                "DELETE FROM sessions WHERE token=?",
                (digest(request.cookies.get(name, "")),),
            )
        result = RedirectResponse("/", 303)
        result.delete_cookie(name, secure=using_https(request))
        return result

    @app.post("/api/account/{action}")
    def account(action: str, form: Form, request: Request, tasks: BackgroundTasks):
        accounts.limit(
            "ip:" + (request.client.host if request.client else "unknown"), 60, 60
        )
        email = form.email.strip().lower()
        if not re.fullmatch(r"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}", email):
            raise HTTPException(400, "ایمیل معتبر وارد کنید.")
        if action in ("register", "forgot"):
            return accounts.issue(email, action, tasks)
        if action in ("verify", "reset"):
            return accounts.redeem(email, action, form)
        if action != "login":
            raise HTTPException(404)
        token = accounts.login(email, form.password)
        result = JSONResponse({"ok": True})
        result.set_cookie(
            cookie_name(request),
            token,
            max_age=DAY,
            httponly=True,
            secure=using_https(request),
            samesite="lax",
        )
        return result

    @app.put("/api/preferences/sound/{kind}/{enabled}")
    def sound(kind: str, enabled: bool, request: Request):
        if kind not in ("match", "drop"):
            raise HTTPException(400)
        with accounts.db() as db:
            db.execute(
                "INSERT OR REPLACE INTO sounds VALUES(?,?,?)",
                (request.state.user["id"], kind, enabled),
            )
        return {"ok": True}

    @app.get("/admin")
    def admin_page():
        return FileResponse(TEMPLATES_DIR / "admin.html")

    @app.get("/api/admin")
    def summary():
        runtime = get_collector()
        runtime.refresh_published()
        runtime.refresh_collection_interval()
        with accounts.db() as db:
            users = [
                dict(r)
                for r in db.execute(
                    "SELECT id,email,admin,locked FROM users ORDER BY email"
                )
            ]
            events = [
                dict(r)
                for r in db.execute(
                    "SELECT * FROM deliveries ORDER BY rowid DESC LIMIT 10"
                )
            ]
        return dict(
            users=users,
            deliveries=events,
            enabled=runtime.enabled(),
            run_state=runtime.collection_status()["run_state"],
            interval=runtime.collection_interval.interval_seconds,
            last=(runtime.report or {}).get("received_at"),
        )

    @app.post("/api/admin/collection/{action}")
    def control(action: str):
        if action not in ("start", "stop"):
            raise HTTPException(400)
        runtime = get_collector()
        runtime.set_enabled(action == "start")
        return {"enabled": runtime.enabled()}

    @app.post("/api/admin/users/{uid}/{action}")
    def change(uid: str, action: str, request: Request):
        from app.services.personal import remove_workspace

        with accounts.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT email,admin FROM users WHERE id=?", (uid,)
            ).fetchone()
            if (
                not row
                or row["admin"]
                or uid == request.state.user["id"]
                or action not in ("lock", "unlock", "delete")
            ):
                raise HTTPException(403)
            db.execute("DELETE FROM sessions WHERE uid=?", (uid,))
            db.execute("DELETE FROM challenges WHERE email=?", (row["email"],))
            if action == "delete":
                db.execute("DELETE FROM users WHERE id=?", (uid,))
            else:
                db.execute(
                    "UPDATE users SET locked=? WHERE id=?", (action == "lock", uid)
                )
        if action == "delete":
            remove_workspace(accounts.root, uid)
        return {"ok": True}
