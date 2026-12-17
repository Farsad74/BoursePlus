"""Small independent database for the cross-process market switch and request cadence."""

import sqlite3
from contextlib import closing


class CollectionControl:
    def __init__(self, root, interval):
        self.path = root / "collection.sqlite3"
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS control(
                id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL,
                seconds INTEGER CHECK(seconds BETWEEN 2 AND 86400), started REAL)""")
            db.execute("INSERT OR IGNORE INTO control VALUES(1,0,?,NULL)", (interval,))

    def read(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute(
                "SELECT enabled,seconds FROM control WHERE id=1"
            ).fetchone()

    def switch(self, enabled):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE control SET enabled=? WHERE id=1", (int(enabled),))

    def interval(self, seconds):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE control SET seconds=? WHERE id=1", (seconds,))

    def claim(self, stamp):
        # One atomic conditional write even if two schedulers wake at the same time.
        with closing(sqlite3.connect(self.path)) as db, db:
            return bool(
                db.execute(
                    """UPDATE control SET started=? WHERE id=1 AND enabled=1
                AND (started IS NULL OR started+seconds<=?)""",
                    (stamp, stamp),
                ).rowcount
            )
