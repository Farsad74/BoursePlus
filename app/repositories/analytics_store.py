"""Indexed hot minute bars, causal daily profiles and atomic Parquet partitions."""
from collections import defaultdict
from contextlib import closing
from datetime import datetime,timedelta
from pathlib import Path
from statistics import median
from math import fsum
import sqlite3
import threading
import orjson

from app.domain.market_monitor import TEHRAN
from app.domain.hybrid_scanner import VOLUME,VALUE


def initialize(db):
    """Create minute, quality and archive tables on the capture connection."""
    db.executescript('''
        CREATE TABLE IF NOT EXISTS analytics_minutes (
            symbol_id TEXT NOT NULL,market_day TEXT NOT NULL,minute INTEGER NOT NULL,
            coverage REAL NOT NULL,estimated INTEGER NOT NULL,invalid INTEGER NOT NULL,
            volume REAL,notional REAL,trades REAL,price REAL,payload BLOB NOT NULL,
            capture_id INTEGER NOT NULL,PRIMARY KEY(symbol_id,market_day,minute)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS analytics_day ON analytics_minutes(market_day,symbol_id,minute);
        CREATE TABLE IF NOT EXISTS analytics_archives (
            market_day TEXT PRIMARY KEY,path TEXT NOT NULL,rows INTEGER NOT NULL,
            watermark INTEGER NOT NULL,created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_quality (
            symbol_id TEXT NOT NULL,market_day TEXT NOT NULL,reason TEXT NOT NULL,
            PRIMARY KEY(symbol_id,market_day,reason)
        ) WITHOUT ROWID;
    ''')


def persist_minutes(db,symbol_id,day,state,capture_id):
    """Write changed or invalidated bars within the capture transaction."""
    hybrid=state.get('hybrid',{})
    changed=set(hybrid.get('changed_minutes',[]))|set(hybrid.get('invalid_minutes',[]))
    rows=[]
    for b in hybrid.get('bars',[]):
        if b[0] in changed:
            rows.append((symbol_id,day,b[0],b[1],bool(b[2]),bool(b[3]),b[4],b[5],b[6],b[13],orjson.dumps(b),capture_id))
    db.executemany('''INSERT INTO analytics_minutes VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(symbol_id,market_day,minute) DO UPDATE SET coverage=excluded.coverage,
        estimated=excluded.estimated,invalid=excluded.invalid,volume=excluded.volume,
        notional=excluded.notional,trades=excluded.trades,price=excluded.price,
        payload=excluded.payload,capture_id=excluded.capture_id''',rows)


class AnalyticsStore:
    """Build causal historical profiles and maintain Parquet partitions."""
    def __init__(self,path):
        self.path=Path(path)
        self._lock=threading.RLock()
        self._cache_key=None
        self._profiles={}
        self._maintenance_day=None

    def connect(self):
        return sqlite3.connect(self.path,timeout=15)

    def invalidate(self):
        """Discard prepared in-memory profiles after their source changes."""
        with self._lock:
            self._cache_key = None
            self._profiles = {}

    def prepare(self,day,lookback=20):
        """Serialize profile preparation so concurrent readers share one result."""
        with self._lock:return self._prepare(day,lookback)

    def _prepare(self,day,lookback=20):
        key=(day,lookback)
        if self._cache_key==key:
            return self._profiles
        grouped=defaultdict(lambda:defaultdict(list))
        daily=defaultdict(list)
        archived_days=set()
        with closing(self.connect()) as db:
            excluded_pairs=set(db.execute('SELECT symbol_id,market_day FROM analytics_quality WHERE market_day<?',(day,)))
            archives=list(db.execute('SELECT market_day,path,rows,watermark FROM analytics_archives WHERE market_day<? ORDER BY market_day DESC',(day,)))
            for archived_day,path,count,watermark in archives:
                profile_path=Path(path).with_name('daily_profiles.parquet')
                if not profile_path.is_file():continue
                try:
                    import pyarrow.parquet as pq
                    with pq.ParquetFile(profile_path) as file:
                        if not {'symbol_id','market_date','healthy','volumes','valid','exact','total_notional'}.issubset(file.schema_arrow.names):continue
                        meta=file.schema_arrow.metadata or {}
                        if meta.get(b'source_watermark')!=str(watermark).encode() or meta.get(b'source_rows')!=str(count).encode():
                            continue
                        cold_rows=[]
                        for batch in file.iter_batches(batch_size=1000):
                            cold_rows.extend(row for row in batch.to_pylist() if row['healthy'])
                    for row in cold_rows:
                        if (row['symbol_id'],row['market_date']) not in excluded_pairs and len(daily[row['symbol_id']])<lookback:
                            daily[row['symbol_id']].append(row)
                except (ImportError,OSError,ValueError,RuntimeError):
                    continue  # Corrupt/unavailable cold data falls back to indexed hot bars.
                archived_days.add(archived_day)
            # Day quality is per symbol. A closed-market snapshot is not a healthy
            # full session. Missing/stopped/invalid coverage is never zero-filled.
            exclusion=(' AND market_day NOT IN ('+','.join('?' for _ in archived_days)+')') if archived_days else ''
            rows=db.execute('''WITH healthy AS (
                SELECT symbol_id,market_day FROM analytics_minutes b WHERE market_day<?
                '''+exclusion+'''
                AND NOT EXISTS (SELECT 1 FROM analytics_quality q WHERE q.symbol_id=b.symbol_id AND q.market_day=b.market_day)
                GROUP BY symbol_id,market_day
                HAVING SUM(CASE WHEN coverage>=59.999 AND invalid=0 THEN 1 ELSE 0 END)>=168
                   AND MIN(minute)<=5 AND MAX(minute)>=208 AND SUM(volume)>0 AND SUM(invalid)=0
            ), ranked AS (
                SELECT symbol_id,market_day,ROW_NUMBER() OVER (
                    PARTITION BY symbol_id ORDER BY market_day DESC) AS rank FROM healthy
            ) SELECT b.symbol_id,b.market_day,b.payload FROM analytics_minutes b
                JOIN ranked r USING(symbol_id,market_day) WHERE r.rank<=?
                ORDER BY b.symbol_id,b.market_day,b.minute''',(day,*sorted(archived_days),lookback))
            for symbol,session,payload in rows:
                grouped[symbol][session].append(orjson.loads(payload))
        result={}
        for symbol,days in grouped.items():
            for session,bars in days.items():
                valid={int(b[0]):b for b in bars if b[1]>=59.999 and not b[3]}
                daily[symbol].append({'market_date':session,'volumes':[valid[i][VOLUME] if i in valid else 0 for i in range(210)],
                                      'valid':[i in valid for i in range(210)],
                                      'exact':[i in valid and not valid[i][2] for i in range(210)],
                                      'total_notional':fsum(b[VALUE] or 0 for b in valid.values())})
        for symbol,days in daily.items():
            sessions=[];daily_volumes=[];daily_values=[];shares=[]
            for row in sorted(days,key=lambda r:r['market_date'],reverse=True)[:lookback]:
                session=row['market_date'];volumes=row['volumes'];valid=row['valid']
                total=fsum(volumes)
                if total<=0:continue
                coverage=[0];exact=[0];prefix=[0.]
                for minute in range(210):
                    coverage.append(coverage[-1]+int(valid[minute]))
                    exact.append(exact[-1]+int(row['exact'][minute]))
                    prefix.append(prefix[-1]+volumes[minute])
                sessions.append({'day':session,'volume_prefix':prefix,'coverage_prefix':coverage,'exact_prefix':exact})
                daily_volumes.append(total)
                daily_values.append(row['total_notional'])
                shares.append([volumes[i]/total if valid[i] else None for i in range(210)])
            profile=[median([row[i] for row in shares if row[i] is not None])
                     if any(row[i] is not None for row in shares) else 0 for i in range(210)]
            normalizer=fsum(profile)
            result[symbol]={'sessions':sessions,'healthy_days':len(sessions),
                            'median_daily_volume':median(daily_volumes) if daily_volumes else None,
                            'median_daily_notional':median(daily_values) if daily_values else None,
                            'minute_shares':[p/normalizer for p in profile] if normalizer else [0]*210,
                            'as_of':day,'lookback':lookback}
        # Partial sessions can inform an exactly covered historical window,
        # but never stand in for a complete daily seasonality profile.
        observed=defaultdict(lambda:defaultdict(list))
        with closing(self.connect()) as db:
            rows=db.execute("""WITH days AS (
                SELECT symbol_id,market_day FROM analytics_minutes b WHERE market_day<?
                AND coverage>=59.999 AND invalid=0 AND NOT EXISTS (
                    SELECT 1 FROM analytics_quality q WHERE q.symbol_id=b.symbol_id AND q.market_day=b.market_day)
                GROUP BY symbol_id,market_day
            ), ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY symbol_id ORDER BY market_day DESC) AS rank FROM days)
            SELECT b.symbol_id,b.market_day,b.payload FROM analytics_minutes b JOIN ranked r USING(symbol_id,market_day)
            WHERE rank<=? ORDER BY b.symbol_id,b.market_day,b.minute""",(day,lookback))
            for symbol,session,payload in rows:observed[symbol][session].append(orjson.loads(payload))
        for symbol,days in observed.items():
            profile=result.setdefault(symbol,{'sessions':[],'healthy_days':0,'median_daily_volume':None,
                    'median_daily_notional':None,'minute_shares':[],'as_of':day,'lookback':lookback})
            windows={session['day']:session for session in profile['sessions']}
            for session,bars in days.items():
                valid={int(b[0]):b for b in bars if b[1]>=59.999 and not b[3]}
                prefix=[0.];covered=[0];exact=[0]
                for i in range(210):
                    b=valid.get(i)
                    prefix.append(prefix[-1]+(b[VOLUME] if b is not None else 0))
                    covered.append(covered[-1]+int(b is not None))
                    exact.append(exact[-1]+int(b is not None and not b[2]))
                windows[session]={'day':session,'volume_prefix':prefix,'coverage_prefix':covered,'exact_prefix':exact}
            profile['window_sessions']=sorted(windows.values(),key=lambda r:r['day'],reverse=True)[:lookback]
            profile['observed_days']=len(profile['window_sessions'])
        self._cache_key,self._profiles=key,result
        return result

    def status(self,day,lookback=20):
        """Describe available history and archive coverage for the requested day."""
        profiles=self.prepare(day,lookback)
        with closing(self.connect()) as db:
            counts=db.execute('SELECT COUNT(*),COUNT(DISTINCT market_day),COUNT(DISTINCT symbol_id) FROM analytics_minutes').fetchone()
            archives=[dict(zip(('day','rows','watermark','created_at'),row)) for row in db.execute(
                'SELECT market_day,rows,watermark,created_at FROM analytics_archives ORDER BY market_day DESC LIMIT 30')]
        return {'version':2,'minute_rows':counts[0],'sessions':counts[1],'symbols':counts[2],
                'symbols_with_healthy_history':sum(p['healthy_days']>0 for p in profiles.values()),'symbols_with_window_history':sum(bool(p.get('window_sessions') or p['sessions']) for p in profiles.values()),'target_history_days':lookback,
                'fully_warmed_symbols':sum(p['healthy_days']>=lookback for p in profiles.values()),
                'archives':archives,'profile_as_of':day,'archive_time':'12:45 Asia/Tehran',
                'history_policy':'complete_prior_windows_and_healthy_daily_profiles','source_date_confirmed':False}

    def archive_day(self,day,root=None):
        """Publish a complete daily partition by atomic file replacement."""
        import pyarrow as pa
        import pyarrow.parquet as pq
        # A transaction pins the source snapshot; a watermark makes retries idempotent.
        with closing(self.connect()) as db:
            db.execute('BEGIN')
            count,watermark=db.execute('SELECT COUNT(*),COALESCE(MAX(capture_id),0) FROM analytics_minutes WHERE market_day=?',(day,)).fetchone()
            if not count:return None
            existing=db.execute('SELECT path,rows,watermark FROM analytics_archives WHERE market_day=?',(day,)).fetchone()
            if existing and existing[1:]==(count,watermark) and Path(existing[0]).is_file() and Path(existing[0]).with_name('daily_profiles.parquet').is_file():
                try:
                    with pq.ParquetFile(Path(existing[0]).with_name('daily_profiles.parquet')) as cached:
                        if 'exact' in cached.schema_arrow.names:return Path(existing[0])
                except (OSError,ValueError,RuntimeError):pass
            folder=Path(root or self.path.parent/'analytics')/f'date={day}'
            folder.mkdir(parents=True,exist_ok=True)
            target=folder/'minutes.parquet'
            temporary=folder/'minutes.parquet.tmp'
            schema=pa.schema([('symbol_id',pa.string()),('market_date',pa.string()),('minute',pa.int16()),
                              ('observed_seconds',pa.float64()),('interpolated',pa.bool_()),('invalid',pa.bool_()),
                              *[(name,pa.float64()) for name in ('volume','notional_rial','trade_count','retail_buy',
                                'retail_sell','institutional_buy','institutional_sell','retail_buy_count','retail_sell_count','last_price')]])
            names=schema.names
            cursor=db.execute('SELECT symbol_id,payload FROM analytics_minutes WHERE market_day=? ORDER BY symbol_id,minute',(day,))
            excluded={r[0] for r in db.execute('SELECT symbol_id FROM analytics_quality WHERE market_day=?',(day,))}
            daily={}
            try:
                with pq.ParquetWriter(temporary,schema,compression='zstd') as writer:
                    while batch:=cursor.fetchmany(5000):
                        records=[]
                        for symbol,payload in batch:
                            b=orjson.loads(payload)
                            profile=daily.setdefault(symbol,{'symbol_id':symbol,'market_date':day,'volumes':[0.]*210,
                                                            'valid':[False]*210,'exact':[False]*210,'total_notional':0.,'invalid':False})
                            minute=int(b[0]);valid=b[1]>=59.999 and not b[3]
                            profile['invalid']=profile['invalid'] or bool(b[3])
                            if valid and 0<=minute<210:
                                profile['volumes'][minute]=b[VOLUME]
                                profile['valid'][minute]=True
                                profile['exact'][minute]=not b[2]
                                profile['total_notional']+=b[VALUE] or 0
                            values=[symbol,day,int(b[0]),b[1],bool(b[2]),bool(b[3]),*b[4:]]
                            records.append(dict(zip(names,values)))
                        writer.write_table(pa.Table.from_pylist(records,schema=schema))
                with pq.ParquetFile(temporary) as check:
                    if check.metadata.num_rows!=count:
                        raise RuntimeError('Incomplete analytical archive.')
                profile_rows=[]
                for symbol,row in daily.items():
                    valid=row['valid']
                    row['healthy']=sum(valid)>=168 and any(valid[:6]) and any(valid[208:]) and fsum(row['volumes'])>0 and not row.pop('invalid') and symbol not in excluded
                    profile_rows.append(row)
                profile_schema=pa.schema([('symbol_id',pa.string()),('market_date',pa.string()),
                                          ('volumes',pa.list_(pa.float64())),('valid',pa.list_(pa.bool_())),
                                          ('exact',pa.list_(pa.bool_())),
                                          ('total_notional',pa.float64()),('healthy',pa.bool_())],
                                         metadata={b'source_watermark':str(watermark).encode(),b'source_rows':str(count).encode()})
                profile_tmp=folder/'daily_profiles.parquet.tmp'
                pq.write_table(pa.Table.from_pylist(profile_rows,schema=profile_schema),profile_tmp,compression='zstd')
                profile_tmp.replace(folder/'daily_profiles.parquet')
                temporary.replace(target)
            finally:
                temporary.unlink(missing_ok=True)
                (folder/'daily_profiles.parquet.tmp').unlink(missing_ok=True)
            db.commit()
            with db:
                db.execute('INSERT OR REPLACE INTO analytics_archives VALUES (?,?,?,?,?)',
                           (day,str(target.resolve()),count,watermark,datetime.now(TEHRAN).isoformat()))
        return target

    def maintain(self,now,lookback=20):
        """Refresh closed-day archives without including the current session."""
        now=now.astimezone(TEHRAN)
        day=now.date().isoformat()
        after_close=(now.hour,now.minute)>=(12,45)
        active=(9,0)<=(now.hour,now.minute)<(12,30)
        phase=(day,after_close)
        if not active and self._maintenance_day!=phase:
            cutoff=day if after_close else (now.date()-timedelta(days=1)).isoformat()
            with closing(self.connect()) as db:
                days=[r[0] for r in db.execute('SELECT DISTINCT market_day FROM analytics_minutes WHERE market_day<=? ORDER BY market_day',(cutoff,))]
            for selected in days:self.archive_day(selected)
            self._maintenance_day=phase
            self.invalidate()
        self.prepare(day,lookback)
