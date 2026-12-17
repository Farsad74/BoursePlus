"""Persist arrivals into BourseYar filters alongside the market captures."""

from contextlib import closing
from datetime import datetime, timedelta

import orjson

from app.repositories.storage_policy import compact_json, expand_json


LIVE_SECONDS = 10
ALERT_SECONDS = 60


class FilterActivityStore:
    def __init__(self, connect):
        self.connect = connect
        with closing(connect()) as db, db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS bourseyar_filter_state (
                    id INTEGER PRIMARY KEY CHECK(id=1), market_day TEXT NOT NULL,
                    capture_id INTEGER NOT NULL, revision INTEGER NOT NULL, active BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS bourseyar_filter_batches (
                    id INTEGER PRIMARY KEY, market_day TEXT NOT NULL, matched_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS bourseyar_filter_batches_day
                    ON bourseyar_filter_batches(market_day, id);
                CREATE TABLE IF NOT EXISTS bourseyar_filter_events (
                    batch_id INTEGER NOT NULL, market_day TEXT NOT NULL,
                    symbol_id TEXT NOT NULL, payload BLOB NOT NULL,
                    PRIMARY KEY(batch_id, symbol_id)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS bourseyar_filter_events_day
                    ON bourseyar_filter_events(market_day, symbol_id, batch_id);
            ''')

    @staticmethod
    def previous(db, day, capture_id, revision):
        """Return the previous matches, or None when this evaluation already ran."""
        row = db.execute('SELECT market_day,capture_id,revision,active FROM bourseyar_filter_state').fetchone()
        if not row or row[0] != day:
            return {}
        if (capture_id, revision) <= (row[1], row[2]):
            return None
        return orjson.loads(expand_json(row[3]))

    @staticmethod
    def record(db, day, capture_id, revision, matched_at, active, arrivals):
        if arrivals:
            batch_id = db.execute(
                'INSERT INTO bourseyar_filter_batches(market_day,matched_at) VALUES (?,?)',
                (day, matched_at.isoformat()),
            ).lastrowid
            db.executemany(
                'INSERT INTO bourseyar_filter_events VALUES (?,?,?,?)',
                [(batch_id, day, row['id'], compact_json(orjson.dumps(row))) for row in arrivals],
            )
        db.execute(
            'INSERT OR REPLACE INTO bourseyar_filter_state VALUES (1,?,?,?,?)',
            (day, capture_id, revision, compact_json(orjson.dumps(active))),
        )

    @staticmethod
    def _preview(rows):
        entries = []
        count = 0
        for payload, count in rows:
            row = orjson.loads(expand_json(payload))
            row.pop('match_values', None)
            row.pop('source_time', None)
            row.pop('owned_declining_filter', None)
            entries.append({**row, 'filters': [rule['filter_name'] for rule in row['filters']]})
        return entries, count

    def alert_batches(self, now):
        """Keep every recent arrival available through slow or throttled requests."""
        day = now.date().isoformat()
        batches = {}
        with closing(self.connect()) as db:
            rows = db.execute('''
                SELECT batches.id,events.payload FROM bourseyar_filter_batches AS batches
                JOIN bourseyar_filter_events AS events ON events.batch_id=batches.id
                WHERE batches.market_day=? AND batches.matched_at BETWEEN ? AND ?
                ORDER BY batches.id,events.symbol_id
            ''', (day, (now - timedelta(seconds=ALERT_SECONDS)).isoformat(), now.isoformat()))
            for batch, payload in rows:
                row = orjson.loads(expand_json(payload))
                names = [rule['filter_name'] for rule in row['filters']
                         if rule['filter_name'] != row.get('owned_declining_filter')]
                matches = batches.setdefault(f'{day}:{batch}', [])
                if names:
                    matches.append({'id': row['id'], 'symbol': row['symbol'], 'filters': names})
        return [{'id': key, 'matches': matches} for key, matches in batches.items()]

    def owned_declines(self, day, capture_id, revision):
        with closing(self.connect()) as db:
            row = db.execute('''
                SELECT active FROM bourseyar_filter_state
                WHERE market_day=? AND capture_id=? AND revision=?
            ''', (day, capture_id, revision)).fetchone()
        if not row:
            return {}
        return {key: matches['owned_decline'] for key, matches in orjson.loads(expand_json(row[0])).items()
                if 'owned_decline' in matches}

    def preview(self, now):
        day = now.date().isoformat()
        live, live_count, live_id, remaining = [], 0, None, 0
        history_version = day
        with closing(self.connect()) as db:
            batch = db.execute('''
                SELECT id,matched_at FROM bourseyar_filter_batches
                WHERE market_day=? ORDER BY id DESC LIMIT 1
            ''', (day,)).fetchone()
            if batch:
                batch_id, stamp = batch
                history_version = f'{day}:{batch_id}'
                age = (now - datetime.fromisoformat(stamp)).total_seconds()
                if 0 <= age < LIVE_SECONDS:
                    live_id = f'{day}:{batch_id}'
                    remaining = round((LIVE_SECONDS - age) * 1000)
                    live, live_count = self._preview(db.execute('''
                        SELECT payload,COUNT(*) OVER () FROM bourseyar_filter_events
                        WHERE batch_id=? ORDER BY symbol_id
                    ''', (batch_id,)))
            recent, recent_count = self._preview(db.execute('''
                WITH latest AS (
                    SELECT symbol_id,MAX(batch_id) AS batch_id,COUNT(*) OVER () AS total
                    FROM bourseyar_filter_events WHERE market_day=? GROUP BY symbol_id
                    ORDER BY batch_id DESC,symbol_id LIMIT 10
                )
                SELECT events.payload,latest.total FROM latest
                JOIN bourseyar_filter_events AS events USING (batch_id,symbol_id)
                ORDER BY latest.batch_id DESC,latest.symbol_id
            ''', (day,)))
        return {
            'live': live, 'live_count': live_count, 'live_id': live_id,
            'live_remaining_ms': remaining, 'recent': recent, 'recent_count': recent_count,
            'history_version': history_version,
        }

    def _events(self, day):
        with closing(self.connect()) as db:
            rows = db.execute('''
                SELECT events.payload FROM bourseyar_filter_batches AS batches
                JOIN bourseyar_filter_events AS events ON events.batch_id=batches.id
                WHERE batches.market_day=? ORDER BY batches.id DESC,events.symbol_id
            ''', (day,))
            for (payload,) in rows:
                yield orjson.loads(expand_json(payload))

    def history(self, day):
        entries = []
        for row in self._events(day):
            filters = row.pop('filters')
            row.pop('match_values', None)
            row.pop('source_time', None)
            row.pop('owned_declining_filter', None)
            entries.extend({**row, **{key: value for key, value in rule.items() if key != 'log_fields'}}
                           for rule in filters)
        return entries

    def match_log(self, day, filter_id, *, include_parameters):
        entries = []
        for row in self._events(day):
            rule = next((rule for rule in row['filters'] if rule.get('filter_id') == filter_id), None)
            if rule is None:
                continue
            raw = row.get('match_values', {})
            parameters = rule.get('parameters', {})
            names = rule.get('log_fields', (*raw, *parameters))
            entries.append({
                'symbol': row['symbol'], 'name': row['name'], 'matched_at': row['matched_at'],
                'source_time': row.get('source_time'),
                'values': {name: raw[name] if name in raw else parameters[name]
                           for name in names if name in raw or (include_parameters and name in parameters)},
            })
        return entries
