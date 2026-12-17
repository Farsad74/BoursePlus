"""One SQLite WAL transaction per market capture, with lossless raw snapshots.

Market snapshots are retained for the current collection session.
Connections are short-lived and thread-local; a single collector owns writes.
"""
import gzip
import lzma
import re
import shutil
import sqlite3
import struct
import zlib
from contextlib import closing
from datetime import datetime
from pathlib import Path
from dataclasses import asdict
import orjson

from app.domain.instruments import metadata
from app.domain.market_monitor import Settings, TEHRAN, validate_payload, number,source_seconds
from app.domain.trading_metrics import add_trading_metrics
from app.domain.event_scanner import update as scan_event,ScanConfig,TOD_BUCKET,robust_stats
from app.repositories.analytics_store import AnalyticsStore, initialize as initialize_analytics, persist_minutes
from app.repositories.market_history import initialize_history, record_history, seed_history
from app.repositories.storage_policy import alert_facts, compact_json, expand_json, quote_scan_facts
from app.services.owned_stocks import intraday_bars


SNAPSHOT_PREFIX = b'json.gz:'
STAGED_SNAPSHOT_PREFIX = b'zlib:'
BLOCK_SNAPSHOT_PREFIX = b'xz:'
SNAPSHOT_BLOCK_SIZE = 8
SNAPSHOT_BLOCK_HEADER = struct.Struct(f'>{SNAPSHOT_BLOCK_SIZE}I')
MIB = 1024 * 1024
CAPTURE_RESERVE = 2 * MIB
LIVE_CAPTURE_LIMIT = 48
WAL_LIMIT = 8 * MIB


class CaptureStorageFull(OSError):
    """The market data has reached its disk allowance."""


def snapshot_directory(database):
    path = Path(database)
    return path.with_name(f'{path.stem}-snapshots')


def read_snapshot(database, payload, db):
    if payload.startswith(BLOCK_SNAPSHOT_PREFIX):
        block_id, slot = map(int, payload[len(BLOCK_SNAPSHOT_PREFIX):].split(b':'))
        row = db.execute('SELECT payload FROM capture_snapshot_blocks WHERE id=?', (block_id,)).fetchone()
        if row is None:
            raise ValueError('Missing market snapshot block.')
        raw = lzma.decompress(row[0])
        lengths = SNAPSHOT_BLOCK_HEADER.unpack_from(raw)
        start = SNAPSHOT_BLOCK_HEADER.size + sum(lengths[:slot])
        return orjson.loads(raw[start:start + lengths[slot]])
    if payload.startswith(STAGED_SNAPSHOT_PREFIX):
        return orjson.loads(zlib.decompress(payload[len(STAGED_SNAPSHOT_PREFIX):]))
    if not payload.startswith(SNAPSHOT_PREFIX):
        return orjson.loads(zlib.decompress(payload))
    name = payload[len(SNAPSHOT_PREFIX):].decode('ascii')
    if not re.fullmatch(r'[a-f0-9]{32}[.]json[.]gz', name):
        raise ValueError('Invalid market snapshot name.')
    with gzip.open(snapshot_directory(database) / name, 'rb') as snapshot:
        return orjson.loads(snapshot.read())


def pack_snapshot_block(db, day, last_capture_id):
    """Combine a full group in the same transaction as its final capture."""
    captures = db.execute('''
        SELECT id, raw_zlib FROM captures WHERE market_date=? ORDER BY id DESC LIMIT ?
    ''', (day, SNAPSHOT_BLOCK_SIZE)).fetchall()
    if len(captures) != SNAPSHOT_BLOCK_SIZE or any(
        not payload.startswith(STAGED_SNAPSHOT_PREFIX) for _, payload in captures
    ):
        return
    captures.reverse()
    parts = [zlib.decompress(payload[len(STAGED_SNAPSHOT_PREFIX):]) for _, payload in captures]
    header = SNAPSHOT_BLOCK_HEADER.pack(*(len(part) for part in parts))
    packed = lzma.compress(header + b''.join(parts), preset=1)
    references = [
        (BLOCK_SNAPSHOT_PREFIX + f'{last_capture_id}:{index}'.encode('ascii'), capture_id)
        for index, (capture_id, _) in enumerate(captures)
    ]
    if len(packed) + sum(len(ref) for ref, _ in references) >= sum(len(raw) for _, raw in captures):
        return
    db.execute('INSERT INTO capture_snapshot_blocks VALUES (?,?,?)', (last_capture_id, day, packed))
    db.executemany('UPDATE captures SET raw_zlib=? WHERE id=?', references)


def stock_rows(rows):
    """Select equity instruments before analysis and persistence."""
    return [r for r in rows if metadata(r)['instrument_type']=='stock']


def prices(metric,row):
    """Add archive reference prices without replacing actual source limits."""
    opened=number(row,'pf')
    previous=number(row,'py')
    reference=opened if opened and opened>0 else previous if previous and previous>0 else None
    metric.update(open_price=reference,open_price_basis='first_trade' if opened and opened>0 else 'previous_close',
                  calculated_min=round(reference*.97,2) if reference else None,
                  calculated_max=round(reference*1.03,2) if reference else None)
    price=metric.get('last_price')
    metric['overall_trend']=('unknown' if not price or not reference else
                             'rising' if price>reference else 'falling' if price<reference else 'flat')
    return metric


class CaptureStore:
    """Persist complete captures and expose bounded dashboard read queries."""
    def __init__(self,path, *, max_bytes=None):
        self.path=Path(path)
        self.path.parent.mkdir(parents=True,exist_ok=True)
        self.snapshots = snapshot_directory(self.path)
        self.max_bytes = max_bytes
        self._tod_day=None
        self._tod_cache={}
        with closing(self.connect()) as db,db:
            if self.max_bytes is not None and db.execute('PRAGMA page_count').fetchone()[0] == 0:
                db.execute('PRAGMA auto_vacuum=INCREMENTAL')
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS captures (
                    id INTEGER PRIMARY KEY, market_date TEXT NOT NULL, started_at TEXT NOT NULL,
                    received_at TEXT NOT NULL, request_seconds REAL NOT NULL, symbols INTEGER NOT NULL,
                    raw_zlib BLOB NOT NULL
                );
                CREATE INDEX IF NOT EXISTS captures_day ON captures(market_date,id);
                CREATE TABLE IF NOT EXISTS capture_snapshot_blocks (
                    id INTEGER PRIMARY KEY, market_date TEXT NOT NULL, payload BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS instruments (
                    symbol_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, name TEXT, isin TEXT,
                    industry TEXT, initial_rank INTEGER UNIQUE NOT NULL
                );
                CREATE TABLE IF NOT EXISTS quotes (
                    capture_id INTEGER NOT NULL, symbol_id TEXT NOT NULL, source_time TEXT,
                    last_price REAL, open_price REAL, previous_close REAL,
                    volume INTEGER, buy_count INTEGER, sell_count INTEGER,
                    delta_volume INTEGER, delta_buy INTEGER, delta_sell INTEGER,
                    turnover REAL, trade_count INTEGER, daily_change_pct REAL,
                    calculated_min REAL, calculated_max REAL, allowed_min REAL, allowed_max REAL,
                    trend TEXT, open_basis TEXT,
                    PRIMARY KEY(capture_id,symbol_id)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS quotes_symbol ON quotes(symbol_id,capture_id);
                CREATE TABLE IF NOT EXISTS quote_scan_payloads (
                    id INTEGER PRIMARY KEY, payload BLOB NOT NULL UNIQUE
                );
                CREATE TABLE IF NOT EXISTS compact_quotes (
                    capture_id INTEGER NOT NULL, instrument_rank INTEGER NOT NULL, source_time TEXT,
                    last_price REAL, open_price REAL, previous_close REAL,
                    volume INTEGER, buy_count INTEGER, sell_count INTEGER,
                    delta_volume INTEGER, delta_buy INTEGER, delta_sell INTEGER,
                    turnover REAL, trade_count INTEGER, daily_change_pct REAL,
                    calculated_min REAL, calculated_max REAL, allowed_min REAL, allowed_max REAL,
                    trend TEXT, open_basis TEXT, scan_id INTEGER NOT NULL,
                    PRIMARY KEY(capture_id,instrument_rank)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS compact_quotes_symbol ON compact_quotes(instrument_rank,capture_id);
                CREATE TABLE IF NOT EXISTS owned_daily (
                    symbol_id TEXT NOT NULL, day TEXT NOT NULL, source_second INTEGER NOT NULL,
                    open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
                    settlement REAL, volume INTEGER, value REAL, trades INTEGER,
                    net INTEGER, power REAL, per_capita INTEGER,
                    PRIMARY KEY(symbol_id,day)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS current_state (
                    symbol_id TEXT PRIMARY KEY, payload BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS latest_report (
                    id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS tod_daily (
                    symbol_id TEXT NOT NULL, market_day TEXT NOT NULL, bucket INTEGER NOT NULL,
                    volume REAL NOT NULL, exposure REAL NOT NULL,
                    buys REAL NOT NULL, buy_exposure REAL NOT NULL,
                    sells REAL NOT NULL, sell_exposure REAL NOT NULL,
                    PRIMARY KEY(symbol_id,market_day,bucket)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS tod_day ON tod_daily(market_day);
                CREATE TABLE IF NOT EXISTS scanner_alerts (
                    event_id TEXT PRIMARY KEY, capture_id INTEGER NOT NULL, symbol_id TEXT NOT NULL,
                    market_day TEXT NOT NULL, received_at TEXT NOT NULL, payload BLOB NOT NULL
                );
                CREATE INDEX IF NOT EXISTS alerts_day ON scanner_alerts(market_day,received_at);
            ''')
            columns={r[1] for r in db.execute('PRAGMA table_info(quotes)')}
            if 'scan_json' not in columns:
                db.execute('ALTER TABLE quotes ADD COLUMN scan_json BLOB')
            db.execute('''
                CREATE VIEW IF NOT EXISTS quote_history AS
                SELECT capture_id, symbol_id, source_time, last_price, scan_json FROM quotes
                UNION ALL
                SELECT q.capture_id, i.symbol_id, q.source_time, q.last_price, p.payload
                FROM compact_quotes q
                JOIN instruments i ON i.initial_rank=q.instrument_rank
                JOIN quote_scan_payloads p ON p.id=q.scan_id
            ''')
            capture_columns={r[1] for r in db.execute('PRAGMA table_info(captures)')}
            if 'scanner_config' not in capture_columns:
                db.execute('ALTER TABLE captures ADD COLUMN scanner_config BLOB')
            initialize_analytics(db)
            initialize_history(db)
        self.analytics=AnalyticsStore(self.path)

    def connect(self):
        """Create a short-lived connection with shared durability and timeout policy."""
        db = sqlite3.connect(self.path, timeout=5 if self.max_bytes is not None else 15)
        try:
            db.execute('PRAGMA synchronous=NORMAL')
            db.execute('PRAGMA cache_size=-4096')
            if self.max_bytes is not None:
                page_size = db.execute('PRAGMA page_size').fetchone()[0]
                db.execute(f'PRAGMA max_page_count={self.max_bytes // page_size}')
                db.execute(f'PRAGMA journal_size_limit={MIB}')
                db.execute('PRAGMA wal_autocheckpoint=128')
        except sqlite3.Error:
            db.close()
            raise
        return db

    def has_capture_space(self, required=CAPTURE_RESERVE):
        if self.max_bytes is None:
            return True
        with closing(self.connect()) as db:
            db.execute('BEGIN')
            pages = db.execute('PRAGMA page_count').fetchone()[0]
            free_pages = db.execute('PRAGMA freelist_count').fetchone()[0]
            page_size = db.execute('PRAGMA page_size').fetchone()[0]
            return (pages - free_pages) * page_size + required <= self.max_bytes

    def check_write_space(self):
        if self.max_bytes is None:
            return
        if shutil.disk_usage(self.path.parent).free < 4 * MIB:
            raise CaptureStorageFull
        wal = self.path.with_name(f'{self.path.name}-wal')
        try:
            size = wal.stat().st_size
        except FileNotFoundError:
            return
        if size >= WAL_LIMIT:
            with closing(self.connect()) as db:
                busy, _, _ = db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
                if busy:
                    raise sqlite3.OperationalError('Market WAL checkpoint is busy.')

    def load_states(self):
        """Restore per-symbol scanner state for the next live event."""
        with closing(self.connect()) as db:
            return {key:orjson.loads(expand_json(payload)) for key,payload in db.execute('SELECT symbol_id,payload FROM current_state')}

    def latest(self, day=None):
        """Restore the last published report without replaying the archive."""
        with closing(self.connect()) as db:
            row = db.execute('''
                SELECT payload FROM latest_report WHERE id=1 AND
                    (? IS NULL OR ?=(SELECT market_date FROM captures ORDER BY id DESC LIMIT 1))
            ''', (day, day)).fetchone()
            return orjson.loads(zlib.decompress(row[0])) if row else None

    def latest_identity(self, day=None):
        """Check whether another process published a new capture."""
        with closing(self.connect()) as db:
            return db.execute('''
                SELECT id,received_at FROM captures WHERE ? IS NULL OR market_date=?
                ORDER BY id DESC LIMIT 1
            ''', (day, day)).fetchone()

    def has_expired_captures(self, day):
        with closing(self.connect()) as db:
            return db.execute('SELECT 1 FROM captures WHERE ? IS NULL OR market_date<>? LIMIT 1',
                              (day, day)).fetchone() is not None

    @staticmethod
    def _trim_captures(db, keep):
        cutoff = db.execute('SELECT id FROM captures ORDER BY id DESC LIMIT 1 OFFSET ?', (keep,)).fetchone()
        if cutoff is None:
            return False
        for table in ('quotes', 'compact_quotes'):
            db.execute(f'DELETE FROM {table} WHERE capture_id<=?', cutoff)
        db.execute('DELETE FROM capture_snapshot_blocks WHERE id<=?', cutoff)
        db.execute('DELETE FROM captures WHERE id<=?', cutoff)
        return True

    @staticmethod
    def _trim_quote_payloads(db):
        db.execute('DELETE FROM quote_scan_payloads WHERE id NOT IN (SELECT DISTINCT scan_id FROM compact_quotes)')

    def _reclaim_pages(self, db, *, expired):
        page_size = db.execute('PRAGMA page_size').fetchone()[0]
        if db.execute('PRAGMA freelist_count').fetchone()[0] * page_size < MIB:
            return
        mode = db.execute('PRAGMA auto_vacuum').fetchone()[0]
        if mode == 2:
            db.execute('PRAGMA incremental_vacuum').fetchall()
        elif self.max_bytes is None or expired or self.path.stat().st_size > self.max_bytes:
            db.execute('PRAGMA auto_vacuum=INCREMENTAL')
            db.execute('VACUUM')

    def retain_session(self, day, *, owned_cutoff=None):
        """Erase expired market data without changing the settings or quota databases."""
        with closing(self.connect()) as db:
            db.execute('PRAGMA secure_delete=' + ('ON' if self.max_bytes is None else 'OFF'))
            if day is None and self.max_bytes is None:
                self._erase_capture_batches(db)
            with db:
                db.execute('BEGIN IMMEDIATE')
                dated_tables = (
                    'tod_daily', 'scanner_alerts', 'analytics_minutes', 'analytics_quality',
                    'bourseyar_filter_events', 'bourseyar_filter_batches', 'bourseyar_filter_state',
                    'watch_moves', 'chart_minutes',
                )
                if day is None:
                    for table in (*dated_tables, 'quotes', 'compact_quotes', 'captures', 'capture_snapshot_blocks',
                                  'quote_scan_payloads', 'latest_report', 'current_state', 'instruments'):
                        db.execute(f'DELETE FROM {table}')
                else:
                    latest_day = db.execute('SELECT market_date FROM captures ORDER BY id DESC LIMIT 1').fetchone()
                    db.execute('DELETE FROM quotes WHERE capture_id IN (SELECT id FROM captures WHERE market_date<>?)', (day,))
                    db.execute('DELETE FROM compact_quotes WHERE capture_id IN (SELECT id FROM captures WHERE market_date<>?)', (day,))
                    expired = db.execute('DELETE FROM captures WHERE market_date<>?', (day,)).rowcount
                    if expired:
                        db.execute('DELETE FROM capture_snapshot_blocks WHERE market_date<>?', (day,))
                        self._trim_quote_payloads(db)
                    for table in dated_tables:
                        db.execute(f'DELETE FROM {table} WHERE market_day<>?', (day,))
                    if latest_day != (day,):
                        db.execute('DELETE FROM latest_report')
                        db.execute('DELETE FROM current_state')
                    db.execute('''
                        DELETE FROM instruments
                        WHERE NOT EXISTS (SELECT 1 FROM quotes WHERE symbol_id=instruments.symbol_id)
                          AND NOT EXISTS (SELECT 1 FROM compact_quotes WHERE instrument_rank=instruments.initial_rank)
                    ''')
                    if self.max_bytes is not None and latest_day == (day,):
                        moves = seed_history(db, day)
                        if moves is not None:
                            row = db.execute('SELECT payload FROM latest_report WHERE id=1').fetchone()
                            if row:
                                report = orjson.loads(zlib.decompress(row[0]))
                                report['watch_moves'] = moves
                                db.execute('UPDATE latest_report SET payload=? WHERE id=1',
                                           (zlib.compress(orjson.dumps(report), 6),))
                        if self._trim_captures(db, LIVE_CAPTURE_LIMIT):
                            self._trim_quote_payloads(db)
                db.execute('DELETE FROM analytics_archives')
                if owned_cutoff is not None:
                    db.execute('DELETE FROM owned_daily WHERE day<?', (owned_cutoff,))
            if db.total_changes or day is None:
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
            if self.snapshots.is_dir():
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    self._erase_unreferenced_snapshots(db)
            if day is None or self.max_bytes is not None:
                self._reclaim_pages(db, expired=day is None)
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
        self._tod_day, self._tod_cache = None, {}
        self.analytics.invalidate()
        self._erase_legacy_archives()

    @staticmethod
    def _erase_capture_batches(db):
        # Secure deletion dirties the pages it overwrites. Checkpoint small batches
        # to avoid requiring a second copy of the market database in the WAL.
        capture_ids = 'SELECT id FROM captures ORDER BY id LIMIT 8'
        while True:
            with db:
                db.execute('BEGIN IMMEDIATE')
                db.execute(f'DELETE FROM quotes WHERE capture_id IN ({capture_ids})')
                db.execute(f'DELETE FROM compact_quotes WHERE capture_id IN ({capture_ids})')
                db.execute(f'DELETE FROM capture_snapshot_blocks WHERE id IN ({capture_ids})')
                removed = db.execute(f'DELETE FROM captures WHERE id IN ({capture_ids})').rowcount
            if not removed:
                return
            db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()

    def _erase_unreferenced_snapshots(self, db):
        referenced = {
            raw[len(SNAPSHOT_PREFIX):].decode('ascii')
            for (raw,) in db.execute(
                'SELECT raw_zlib FROM captures WHERE substr(raw_zlib,1,?)=?',
                (len(SNAPSHOT_PREFIX), SNAPSHOT_PREFIX),
            )
        }
        for path in self.snapshots.iterdir():
            if re.fullmatch(r'[a-f0-9]{32}[.]json[.]gz', path.name) and path.name not in referenced:
                path.unlink(missing_ok=True)

    def _erase_legacy_archives(self):
        archive_root = self.path.parent / 'analytics'
        if archive_root.is_symlink() or not archive_root.is_dir():
            return
        for folder in archive_root.iterdir():
            if not re.fullmatch(r'date=\d{4}-\d{2}-\d{2}', folder.name) or folder.is_symlink() or not folder.is_dir():
                continue
            try:
                for name in ('minutes.parquet', 'daily_profiles.parquet', 'minutes.parquet.tmp', 'daily_profiles.parquet.tmp'):
                    (folder / name).unlink(missing_ok=True)
                if not any(folder.iterdir()):
                    folder.rmdir()
            except FileNotFoundError:
                continue

    def tod_baselines(self,day):
        """Cache past-day rate distributions for the active observation day."""
        if self._tod_day==day:
            return self._tod_cache
        groups={}
        with closing(self.connect()) as db:
            for key,bucket,vol,exposure,buy,buy_exp,sell,sell_exp in db.execute('''
                SELECT symbol_id,bucket,volume,exposure,buys,buy_exposure,sells,sell_exposure
                FROM tod_daily WHERE market_day IN (
                    SELECT DISTINCT market_day FROM tod_daily WHERE market_day<? ORDER BY market_day DESC LIMIT 20)
                    AND exposure>=60''',(day,)):
                group=groups.setdefault((key,bucket),{'volume':[],'buy':[],'sell':[]})
                group['volume'].append(vol/exposure)
                if buy_exp>=60:group['buy'].append(buy/buy_exp)
                if sell_exp>=60:group['sell'].append(sell/sell_exp)
        result={}
        for key,group in groups.items():
            result[key]={'days':len(group['volume']),'volume':robust_stats(group['volume'])}
            for name in ('buy','sell'):
                result[key][name+'_days']=len(group[name])
                if group[name]:result[key][name]=robust_stats(group[name])
        self._tod_day,self._tod_cache=day,result
        return result

    def record(self,rows,started_at,received_at,request_seconds,states,settings=None,scan_config=None,*,on_capture=None):
        """Analyze eligible rows and commit the complete capture atomically."""
        validate_payload(rows)
        rows=stock_rows(rows)
        if not rows:
            raise ValueError('No eligible equities in the Type 1 response.')
        self.check_write_space()
        settings=settings or Settings()
        scan_config=scan_config or ScanConfig()
        day=received_at.astimezone(TEHRAN).date().isoformat()
        anchors=self.tod_baselines(day)
        profiles=self.analytics.prepare(day,scan_config.history_days)
        metrics=[]
        next_states={key:state for key,state in states.items() if state.get('day')==day}
        samples=[]
        for row in rows:
            key=str(row['id'])
            seconds=source_seconds(row.get('time'))
            anchor=anchors.get((key,(seconds//TOD_BUCKET)*TOD_BUCKET)) if seconds is not None else None
            metric,state,sample=scan_event(row,states.get(key),received_at,scan_config,settings,anchor,profiles.get(key))
            add_trading_metrics(metric,row)
            prices(metric,row)
            metrics.append(metric)
            if state is not None:
                next_states[key]=state
            else:
                next_states.pop(key,None)
            if sample is not None:
                cursor=sample['start']
                length=sample['end']-cursor
                while cursor<sample['end']:
                    bucket=(cursor//TOD_BUCKET)*TOD_BUCKET
                    end=min(sample['end'],bucket+TOD_BUCKET)
                    exposure=end-cursor
                    fraction=exposure/length
                    samples.append((key,day,bucket,sample['volume']*fraction,exposure,
                                    sample['buy']*fraction if sample['buy'] is not None else 0,
                                    exposure if sample['buy'] is not None else 0,
                                    sample['sell']*fraction if sample['sell'] is not None else 0,
                                    exposure if sample['sell'] is not None else 0))
                    cursor=end
        raw = STAGED_SNAPSHOT_PREFIX + zlib.compress(orjson.dumps(rows), 6)
        with closing(self.connect()) as db, db:
            db.execute('BEGIN IMMEDIATE')
            if self.max_bytes is not None:
                seed_history(db, day)
                trimmed = self._trim_captures(db, LIVE_CAPTURE_LIMIT - 1)
            ranks=dict(db.execute('SELECT symbol_id,initial_rank FROM instruments'))
            rank=max(ranks.values(),default=-1)+1
            # Existing ranks never change, even when later volumes do.
            for m in sorted(metrics,key=lambda m:(-(m.get('traded_volume') or 0),m['id'])):
                if m['id'] not in ranks:
                    db.execute('INSERT INTO instruments VALUES (?,?,?,?,?,?)',
                               (m['id'],m['symbol'],m['name'],m['isin'],m['industry'],rank))
                    ranks[m['id']]=rank
                    rank+=1
            metrics.sort(key=lambda m:ranks[m['id']])
            for m in metrics:
                m['initial_rank']=ranks[m['id']]
            stamp=received_at.astimezone(TEHRAN).isoformat(timespec='microseconds')
            cursor=db.execute('INSERT INTO captures(market_date,started_at,received_at,request_seconds,symbols,raw_zlib,scanner_config) VALUES (?,?,?,?,?,?,?)',
                              (day,started_at.astimezone(TEHRAN).isoformat(timespec='microseconds'),stamp,request_seconds,len(rows),
                               raw,
                               orjson.dumps({'version':2,'scanner':asdict(scan_config),'thresholds':vars(settings)})))
            capture_id=cursor.lastrowid
            if self.max_bytes is None:
                pack_snapshot_block(db, day, capture_id)
            for m in metrics:
                if m['scan']['quality'] in ('invalid_limits','price_outside_limits','reference_change'):
                    db.execute('INSERT OR IGNORE INTO analytics_quality VALUES (?,?,?)',(m['id'],day,m['scan']['quality']))
            if self.max_bytes is None:
                for key, state in next_states.items():
                    persist_minutes(db, key, day, state, capture_id)
            scans = [orjson.dumps(quote_scan_facts(m['scan'])) for m in metrics]
            payloads = list(dict.fromkeys(scans))
            db.executemany('INSERT OR IGNORE INTO quote_scan_payloads(payload) VALUES (?)', ((p,) for p in payloads))
            scan_ids = {}
            for offset in range(0, len(payloads), 500):
                group = payloads[offset:offset + 500]
                placeholders = ','.join('?' for _ in group)
                scan_ids.update(db.execute(f'SELECT payload,id FROM quote_scan_payloads WHERE payload IN ({placeholders})', group))
            values=[]
            for m, scan in zip(metrics, scans):
                c=m.get('cumulative') or {}
                d=m.get('delta') or {}
                values.append((capture_id,m['initial_rank'],m['source_time'],m['last_price'],m['open_price'],m['previous_close'],
                    m['traded_volume'],m['buy_count_today'],m['sell_count_today'],d.get('tvol'),m['buy_count_interval'],
                    m['sell_count_interval'],c.get('tval'),c.get('tno'),m['daily_change_pct'],m['calculated_min'],
                    m['calculated_max'],m['allowed_min'],m['allowed_max'],m['overall_trend'],m['open_price_basis'],scan_ids[scan]))
            db.executemany('INSERT INTO compact_quotes VALUES ('+','.join('?' for _ in range(22))+')',values)
            report={'poll_id':capture_id,'received_at':stamp,'started_at':started_at.isoformat(timespec='microseconds'),
                    'symbols':len(metrics),'request_seconds':round(request_seconds,4),'observations':metrics,
                    'alerts':[m for m in metrics if m.get('alert')],'settings':vars(settings)}
            report['scan_config']=asdict(scan_config)
            report['research_version']=2
            if self.max_bytes is not None:
                captured = received_at.astimezone(TEHRAN)
                report['watch_moves'] = record_history(db, day, (
                    (m['id'], m['source_time'], m['last_price'], m['scan']['quality'], captured, capture_id)
                    for m in metrics
                ))
                if trimmed and capture_id % SNAPSHOT_BLOCK_SIZE == 0:
                    self._trim_quote_payloads(db)
            report['ranked_candidates']=sorted([m for m in metrics if m.get('candidate')],
                key=lambda m:m.get('anomaly_score') or 0,reverse=True)[:20]
            for m in report['alerts']:
                alert={**m,'alert_received_at':stamp,'capture_id':capture_id}
                event_id=f"{day}:{m['id']}:{m['scan']['watermark']}:{capture_id}"
                if self.max_bytes is not None:
                    db.execute('DELETE FROM scanner_alerts WHERE market_day=? AND symbol_id=?', (day, m['id']))
                db.execute('INSERT OR IGNORE INTO scanner_alerts VALUES (?,?,?,?,?,?)',
                           (event_id,capture_id,m['id'],day,stamp,compact_json(orjson.dumps(alert_facts(alert)))))
            report['recent_alerts']=[orjson.loads(expand_json(r[0])) for r in db.execute('''SELECT payload FROM (SELECT payload,received_at,capture_id,ROW_NUMBER() OVER(PARTITION BY symbol_id ORDER BY capture_id DESC,received_at DESC) AS rank FROM scanner_alerts WHERE market_day=?) WHERE rank=1 ORDER BY received_at DESC,capture_id DESC LIMIT 100''',(day,))]
            counts={}
            for m in metrics:
                quality=m['scan']['quality']
                counts[quality]=counts.get(quality,0)+1
            report['scan_summary']={'qualities':counts,'processed':sum(m['scan']['event_processed'] for m in metrics),
                                    'momentum_ready':sum(m['scan'].get('momentum_ready',False) for m in metrics),
                                    'volume_ready':sum(m['scan'].get('volume_ready',False) for m in metrics),
                                    'confirmed_candidates':sum(m.get('candidate',False) for m in metrics),
                                    'history_ready':sum(m['scan'].get('history_days',0)>=scan_config.history_days for m in metrics)}
            db.executemany('DELETE FROM current_state WHERE symbol_id=?',[(key,) for key in states if key not in next_states])
            db.executemany('INSERT OR REPLACE INTO current_state VALUES (?,?)',[(key,compact_json(orjson.dumps(state))) for key,state in next_states.items() if state is not states.get(key)])
            db.executemany('''INSERT INTO tod_daily VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(symbol_id,market_day,bucket) DO UPDATE SET
                volume=volume+excluded.volume,exposure=exposure+excluded.exposure,
                buys=buys+excluded.buys,buy_exposure=buy_exposure+excluded.buy_exposure,
                sells=sells+excluded.sells,sell_exposure=sell_exposure+excluded.sell_exposure''',samples)
            db.execute('INSERT OR REPLACE INTO latest_report VALUES (1,?)',(zlib.compress(orjson.dumps(report),6),))
            if on_capture is not None:
                on_capture(db, report, rows, received_at.astimezone(TEHRAN))
        return report,next_states

    def formula_snapshot(self, poll_id):
        """Return exact provider fields for this capture, without a network request."""
        with closing(self.connect()) as db:
            db.execute('BEGIN')
            row = db.execute('SELECT raw_zlib FROM captures WHERE id=?', (poll_id,)).fetchone()
            return read_snapshot(self.path, row[0], db) if row else []

    def instruments(self):
        """Read the small symbol directory, including symbols absent from the latest poll."""
        with closing(self.connect()) as db:
            return {
                key: {'id': key, 'symbol': symbol, 'name': name or ''}
                for key, symbol, name in db.execute('SELECT symbol_id,symbol,name FROM instruments')
            }

    def watch_quotes(self, symbol_ids, day, poll_id):
        """Yield each watched symbol's newest-first quotes from one session only."""
        with closing(self.connect()) as db:
            first = db.execute(
                'SELECT id FROM captures WHERE market_date=? ORDER BY id LIMIT 1', (day,),
            ).fetchone()
            if not first:
                return
            for key in symbol_ids:
                quotes = db.execute('''
                    SELECT q.source_time,q.last_price,q.scan_json
                    FROM quote_history q JOIN captures c ON c.id=q.capture_id
                    WHERE q.symbol_id=? AND q.capture_id BETWEEN ? AND ? AND c.market_date=?
                    ORDER BY q.capture_id DESC
                ''', (key, first[0], poll_id, day))
                yield key, quotes

    def owned_observations(self, symbol_id, day, poll_id):
        """Read regular-session source prices in chronological order for one symbol."""
        with closing(self.connect()) as db:
            return db.execute('''
                SELECT q.source_time,q.last_price,c.received_at FROM quote_history q JOIN captures c ON c.id=q.capture_id
                WHERE q.symbol_id=? AND c.market_date=? AND q.capture_id<=? AND q.last_price>0
                ORDER BY q.source_time,q.capture_id
            ''', (symbol_id, day, poll_id)).fetchall()

    def owned_intraday(self, symbol_id, day, poll_id):
        with closing(self.connect()) as db:
            rows = db.execute('''
                SELECT minute,open,high,low,close FROM chart_minutes
                WHERE market_day=? AND symbol_id=? AND capture_id<=? ORDER BY minute
            ''', (day, symbol_id, poll_id))
            bars = {f'{minute//60:02}:{minute%60:02}':
                    {'time': f'{minute//60:02}:{minute%60:02}', 'open': o, 'high': h, 'low': low, 'close': c}
                    for minute, o, h, low, c in rows}
        # A newer poll can update a minute after the web worker read its report.
        for bar in intraday_bars(self.owned_observations(symbol_id, day, poll_id)):
            bars.setdefault(bar['time'], bar)
        return [bars[key] for key in sorted(bars)]

    @staticmethod
    def save_owned_bars(db, bars):
        db.executemany('''
            INSERT INTO owned_daily VALUES (:id,:day,:source_second,:open,:high,:low,:close,
                :settlement,:volume,:value,:trades,:net,:power,:per_capita)
            ON CONFLICT(symbol_id,day) DO UPDATE SET
                source_second=excluded.source_second, open=excluded.open, high=excluded.high,
                low=excluded.low, close=excluded.close, settlement=excluded.settlement,
                volume=excluded.volume, value=excluded.value, trades=excluded.trades,
                net=excluded.net, power=excluded.power, per_capita=excluded.per_capita
            WHERE excluded.source_second>=owned_daily.source_second
        ''', bars)

    def owned_history(self, symbol_id, cutoff):
        with closing(self.connect()) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute('''
                SELECT day,open,high,low,close,settlement,volume,value,trades,net,power,per_capita
                FROM owned_daily WHERE symbol_id=? AND day>=? ORDER BY day
            ''', (symbol_id, cutoff))]

    def sessions(self):
        """Summarize archived sessions without requesting upstream data."""
        with closing(self.connect()) as db:
            return [dict(zip(('date','captures','rows','first_received','last_received'),r)) for r in db.execute('''
                SELECT market_date,COUNT(*),SUM(symbols),MIN(received_at),MAX(received_at)
                FROM captures GROUP BY market_date ORDER BY market_date DESC''')]

    def recent(self,symbol_id):
        """Return the latest 21 observed prices in chronological order."""
        with closing(self.connect()) as db:
            return [{'received_at':stamp,'metrics':{'last_price':price}} for stamp,price in reversed(db.execute('''
                SELECT c.received_at,q.last_price FROM quote_history q JOIN captures c ON c.id=q.capture_id
                WHERE q.symbol_id=? ORDER BY q.capture_id DESC LIMIT 21''',(symbol_id,)).fetchall())]
