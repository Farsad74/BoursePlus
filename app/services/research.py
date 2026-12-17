"""Backfill and replay archived captures without sending upstream requests."""

import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path

from app.domain.event_scanner import ScanConfig, update
from app.domain.market_monitor import TEHRAN
from app.repositories.analytics_store import persist_minutes
from app.repositories.capture_store import CaptureStore, read_snapshot, stock_rows


def backfill(path, now=None):
    """Rebuild closed-session analytics in place, skipping unchanged watermarks."""
    now = now or datetime.now(TEHRAN)
    store = CaptureStore(path)
    config = ScanConfig()
    day = now.astimezone(TEHRAN).date().isoformat()
    with closing(store.connect()) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS analytics_backfills (
            market_day TEXT PRIMARY KEY, watermark INTEGER NOT NULL, profile TEXT NOT NULL)""")
        days = db.execute(
            'SELECT market_date, MAX(id) FROM captures WHERE market_date<? '
            'GROUP BY market_date ORDER BY market_date',
            (day,),
        ).fetchall()

    imported = 0
    for market_day, watermark in days:
        with closing(store.connect()) as db:
            done = db.execute(
                'SELECT watermark, profile FROM analytics_backfills WHERE market_day=?',
                (market_day,),
            ).fetchone()
            if done == (watermark, config.profile):
                continue
            rows = db.execute(
                'SELECT id, received_at, raw_zlib FROM captures WHERE market_date=? ORDER BY id',
                (market_day,),
            ).fetchall()

        states = {}
        profiles = store.analytics.prepare(market_day, config.history_days)
        for capture_id, stamp, raw in rows:
            received = datetime.fromisoformat(stamp)
            with closing(store.connect()) as db, db:
                for row in stock_rows(read_snapshot(store.path, raw, db)):
                    key = str(row['id'])
                    metric, state, _ = update(
                        row,
                        states.get(key),
                        received,
                        config,
                        history=profiles.get(key),
                    )
                    quality = metric['scan']['quality']
                    if quality in ('invalid_limits', 'price_outside_limits', 'reference_change'):
                        db.execute(
                            'INSERT OR IGNORE INTO analytics_quality VALUES (?, ?, ?)',
                            (key, market_day, quality),
                        )
                    if state is not None:
                        states[key] = state
                        persist_minutes(db, key, market_day, state, capture_id)
            imported += 1

        with closing(store.connect()) as db, db:
            db.execute(
                'INSERT OR REPLACE INTO analytics_backfills VALUES (?, ?, ?)',
                (market_day, watermark, config.profile),
            )
        store.analytics.archive_day(market_day)

    return {
        'captures_processed': imported,
        'status': store.analytics.status(now.date().isoformat(), config.history_days),
    }


def replay(source, output):
    """Reprocess raw captures into a new database with the current scanner defaults."""
    source, output = Path(source).resolve(), Path(output).resolve()
    if source == output or output.exists():
        raise ValueError('Replay output must be a new, separate database.')

    store = CaptureStore(output)
    config = ScanConfig()
    states = {}
    count = 0
    with closing(sqlite3.connect(source)) as db:
        rows = db.execute(
            'SELECT started_at, received_at, request_seconds, raw_zlib FROM captures ORDER BY id',
        )
        for start, received, duration, raw in rows:
            _, states = store.record(
                read_snapshot(source, raw, db),
                datetime.fromisoformat(start),
                datetime.fromisoformat(received),
                duration,
                states,
                scan_config=config,
            )
            count += 1

    return {'captures': count, 'output': str(output), 'api_requests': 0}
