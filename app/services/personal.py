"""A private SQLite file per immutable account. Market ingestion never opens these files."""

import logging
import re
import sqlite3
import threading
from contextlib import closing, contextmanager
from types import SimpleNamespace

from fastapi import HTTPException

from app.repositories.filter_activity import FilterActivityStore
from app.schemas.bourseyar import BourseYarSettings
from app.services.bourseyar import BourseYarWorkspace, _compile


def private_path(root, uid):
    if not re.fullmatch("[a-f0-9]{32}", uid):
        raise ValueError("Invalid account id")
    return root / "profiles" / (uid + ".sqlite3")


def remove_workspace(root, uid):
    path = private_path(root, uid)
    for suffix in ("", "-journal", "-wal", "-shm"):
        path.with_name(path.name + suffix).unlink(missing_ok=True)


class PersonalWorkspace(BourseYarWorkspace):
    def __init__(self, collector, uid):
        self.collector = collector
        self.lock = threading.RLock()
        self.path = private_path(collector.root, uid)
        self.path.parent.mkdir(exist_ok=True, mode=0o700)
        self.transaction = None
        self.warning = None
        self.clear_capture()
        with closing(sqlite3.connect(collector.root / "accounts.sqlite3")) as accounts:
            if not accounts.execute(
                "SELECT 1 FROM users WHERE id=? AND locked=0", (uid,)
            ).fetchone():
                raise HTTPException(401)
        if not self.path.exists():
            self.path.touch(exist_ok=True, mode=0o600)
        self.activity = FilterActivityStore(self.connect)
        with closing(self.connect()) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS profile(id INTEGER PRIMARY KEY, settings TEXT)"
            )
        self.settings = None
        self._refresh_settings()

    def connect(self):
        return sqlite3.connect(self.path.as_uri() + "?mode=rw", uri=True, timeout=3)

    @contextmanager
    def _settings_write(self):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self.transaction = db
            try:
                yield
            finally:
                self.transaction = None

    def _refresh_settings(self):
        def read(db):
            return db.execute("SELECT settings FROM profile WHERE id=1").fetchone()

        if self.transaction:
            row = read(self.transaction)
        else:
            with closing(self.connect()) as db:
                row = read(db)
        settings = (
            BourseYarSettings.model_validate_json(row[0])
            if row
            else BourseYarSettings()
        )
        if self.settings != settings:
            self.settings = settings
            self.compiled = _compile(settings)
            self.matches.clear()

    def _persist(self, settings):
        self.transaction.execute(
            "INSERT OR REPLACE INTO profile VALUES(1,?)", (settings.model_dump_json(),)
        )

    def _sync_activity(self, report, now):
        if not report.get("poll_id"):
            return
        day = now.date().isoformat()
        with closing(self.connect()) as db, db:
            if (
                self.activity.previous(
                    db, day, report["poll_id"], self.settings.revision
                )
                is None
            ):
                return
            self._capture(report)
            db.execute("BEGIN IMMEDIATE")
            for table in ("events", "batches", "state"):
                db.execute(
                    f"DELETE FROM bourseyar_filter_{table} WHERE market_day<>?", (day,)
                )
            self._record_activity(db, report, None, now)


def personal_runtime(collector, uid):
    return SimpleNamespace(workspace=PersonalWorkspace(collector, uid))


def process_activity(collector, report, rows, stamp):
    """Run outside the collector thread. A broken rule cannot roll back a market capture."""
    path = collector.root / "accounts.sqlite3"
    if not path.exists():
        return
    with closing(sqlite3.connect(path)) as db:
        ids = db.execute("SELECT id FROM users WHERE locked=0").fetchall()
    for (uid,) in ids:
        try:
            workspace = PersonalWorkspace(collector, uid)
            with closing(workspace.connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                for table in ("events", "batches", "state"):
                    db.execute(
                        f"DELETE FROM bourseyar_filter_{table} WHERE market_day<>?",
                        (stamp.date().isoformat(),),
                    )
                workspace._record_activity(db, report, rows, stamp)
        except Exception:
            logging.error("Private filter evaluation failed for one profile")
