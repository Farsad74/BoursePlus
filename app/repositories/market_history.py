"""Keep session charts and watchlist moves after discarding old full snapshots."""

from datetime import datetime

import orjson

from app.domain.market_monitor import quote_anchor, source_seconds
from app.services.owned_stocks import observed_second


def initialize_history(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS watch_moves (
            market_day TEXT NOT NULL, symbol_id TEXT NOT NULL, source_time TEXT NOT NULL,
            last_price REAL NOT NULL, rise_at TEXT, fall_at TEXT,
            PRIMARY KEY(market_day,symbol_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS chart_minutes (
            market_day TEXT NOT NULL, symbol_id TEXT NOT NULL, minute INTEGER NOT NULL,
            first_second INTEGER NOT NULL, last_second INTEGER NOT NULL,
            open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
            capture_id INTEGER NOT NULL,
            PRIMARY KEY(market_day,symbol_id,minute)
        ) WITHOUT ROWID;
    ''')


def record_history(db, day, observations):
    """Summarize observations in capture order, including older archived quotes."""
    previous = {
        key: (stamp, price, rise, fall)
        for key, stamp, price, rise, fall in db.execute('''
            SELECT symbol_id,source_time,last_price,rise_at,fall_at FROM watch_moves WHERE market_day=?
        ''', (day,))
    }
    moves = previous.copy()

    def chart_points():
        for key, stamp, price, quality, captured, capture_id in observations:
            anchor = quote_anchor(stamp, price, quality)
            if anchor is not None:
                last_stamp, last_price, rise, fall = moves.get(key, (None, None, None, None))
                if quality == 'accepted' and last_stamp and anchor[0] > source_seconds(last_stamp):
                    if price > last_price:
                        rise = stamp
                    elif price < last_price:
                        fall = stamp
                moves[key] = stamp, price, rise, fall
            second = observed_second(stamp, captured)
            if second is not None and price is not None and price > 0:
                yield day, key, second // 60, second, second, price, price, price, price, capture_id

    db.executemany('''
        INSERT INTO chart_minutes VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(market_day,symbol_id,minute) DO UPDATE SET
        open=CASE WHEN excluded.first_second<chart_minutes.first_second THEN excluded.open ELSE chart_minutes.open END,
        close=CASE WHEN excluded.last_second>=chart_minutes.last_second THEN excluded.close ELSE chart_minutes.close END,
        high=MAX(chart_minutes.high,excluded.high), low=MIN(chart_minutes.low,excluded.low),
        first_second=MIN(chart_minutes.first_second,excluded.first_second),
        last_second=MAX(chart_minutes.last_second,excluded.last_second),
        capture_id=excluded.capture_id
    ''', chart_points())
    db.executemany('INSERT OR REPLACE INTO watch_moves VALUES (?,?,?,?,?,?)',
                   ((day, key, *moves[key]) for key in moves if previous.get(key) != moves[key]))
    return {key: {'rise_at': rise, 'fall_at': fall} for key, (_, _, rise, fall) in moves.items() if rise or fall}


def archived_observations(db, day):
    captures = db.execute('SELECT id,received_at FROM captures WHERE market_date=? ORDER BY id', (day,))
    for capture_id, stamp in captures:
        captured = datetime.fromisoformat(stamp)
        quotes = db.execute('''
            SELECT symbol_id,source_time,last_price,scan_json FROM quote_history WHERE capture_id=?
        ''', (capture_id,))
        for symbol, source, price, payload in quotes:
            quality = orjson.loads(payload).get('quality') if payload else None
            yield symbol, source, price, quality, captured, capture_id


def seed_history(db, day):
    """Summarize existing session quotes before their full-resolution archive is trimmed."""
    if db.execute('SELECT 1 FROM chart_minutes WHERE market_day=? LIMIT 1', (day,)).fetchone():
        return None
    return record_history(db, day, archived_observations(db, day))
