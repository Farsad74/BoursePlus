import gzip
import json
import tempfile
import unittest
import zlib
from contextlib import closing
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

from fastapi import HTTPException

from app.domain.market_monitor import TEHRAN, write_json
from app.integrations.brsapi import BrsApiClient
from app.repositories.capture_store import CAPTURE_RESERVE, LIVE_CAPTURE_LIMIT, SNAPSHOT_BLOCK_SIZE, SNAPSHOT_PREFIX, CaptureStore
from app.repositories.key_budget_pool import KeyBudgetPool
from app.repositories.request_budget import BudgetBlocked, RequestBudget
from app.schemas.bourseyar import BourseYarFilter, BourseYarHolding
from app.schemas.settings import CollectionInterval
from app.services.bourseyar import BourseYarRevisionConflict
from app.services.collector import Collector
from app.services.market_session import session_status
from app.services.research import replay
from tests.test_bourseyar import equity


class DailyCollectionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.now = datetime(2026, 11, 25, 9, tzinfo=TEHRAN)
        self.client = Mock()
        self.collector = Collector(self.root, lambda: self.client, lambda: self.now, shared_settings=True)

    def quote(self, source_time):
        return json.dumps([{
            **equity(101, 15000), 'l18': 'فولاد', 'l30': 'فولاد مبارکه', 'pl': 1025, 'pc': 1000,
            'pf': 1000, 'py': 1000, 'tmin': 900, 'tmax': 1100, 'time': source_time,
        }]).encode('utf-8')

    def test_tehran_session_bounds(self):
        self.assertFalse(session_status(self.now - timedelta(seconds=1))['active'])
        self.assertTrue(session_status(self.now)['active'])
        self.assertTrue(session_status(self.now.replace(hour=12, minute=29, second=59))['active'])
        self.assertFalse(session_status(self.now.replace(hour=12, minute=30))['active'])

    def test_temporary_snapshots_share_a_disk_limit_and_expire(self):
        rows = self.quote('09:00:00')
        self.client.fetch.return_value = rows
        self.collector.fetch()
        store = self.collector.store
        self.assertEqual(store.formula_snapshot(1), json.loads(rows))

        store.max_bytes = CAPTURE_RESERVE
        with self.assertRaises(HTTPException) as error:
            self.collector.fetch()
        self.assertEqual(error.exception.status_code, 507)
        self.client.fetch.assert_called_once()
        self.assertEqual(self.collector.report['poll_id'], 1)
        self.assertEqual(self.collector.collection_status()['run_state'], 'storage_limit')

        store.snapshots.mkdir()
        snapshot = store.snapshots / ('a' * 32 + '.json.gz')
        snapshot.write_bytes(gzip.compress(rows))
        with closing(store.connect()) as db, db:
            db.execute('UPDATE captures SET raw_zlib=? WHERE id=1', (SNAPSHOT_PREFIX + snapshot.name.encode('ascii'),))
        self.assertEqual(store.formula_snapshot(1), json.loads(rows))
        with closing(store.connect()) as db, db:
            db.execute('UPDATE captures SET raw_zlib=? WHERE id=1', (zlib.compress(rows),))
        self.assertEqual(store.formula_snapshot(1), json.loads(rows))
        self.now = self.now.replace(hour=23)
        self.collector.purge_expired()
        self.assertFalse(snapshot.exists())
        self.assertEqual(store.formula_snapshot(1), [])

    def test_snapshot_blocks_keep_each_capture_and_legacy_quotes_readable(self):
        store = self.collector.store
        store.max_bytes = None
        captures = []
        states = {}
        for index in range(SNAPSHOT_BLOCK_SIZE + 1):
            stamp = self.now + timedelta(seconds=5 * index)
            rows = json.loads(self.quote(stamp.strftime('%H:%M:%S')))
            _, states = store.record(rows, stamp, stamp, 0.1, states)
            captures.append(rows)

        with closing(store.connect()) as db, db:
            self.assertEqual(db.execute('SELECT id FROM capture_snapshot_blocks').fetchall(), [(SNAPSHOT_BLOCK_SIZE,)])
            db.execute('''
                INSERT INTO quotes(capture_id,symbol_id,source_time,last_price,scan_json)
                SELECT capture_id,symbol_id,source_time,last_price,scan_json FROM quote_history WHERE capture_id=1
            ''')
            db.execute('DELETE FROM compact_quotes WHERE capture_id=1')

        reopened = CaptureStore(store.path)
        for capture_id, rows in enumerate(captures, 1):
            self.assertEqual(reopened.formula_snapshot(capture_id), rows)
        day = self.now.date().isoformat()
        quotes = {key: list(rows) for key, rows in reopened.watch_quotes(['101'], day, len(captures))}['101']
        self.assertEqual([stamp for stamp, _, _ in quotes], [snapshot[0]['time'] for snapshot in reversed(captures)])
        self.assertEqual([price for _, price, _ in quotes], [1025] * len(captures))
        self.assertEqual(len(reopened.recent('101')), len(captures))

        replayed = self.root / 'replayed.sqlite3'
        self.assertEqual(replay(store.path, replayed)['captures'], len(captures))
        self.assertEqual(CaptureStore(replayed).formula_snapshot(2), captures[1])
        self.now = self.now.replace(hour=23)
        self.collector.purge_expired()
        with closing(store.connect()) as db:
            for table in ('capture_snapshot_blocks', 'compact_quotes', 'quotes', 'quote_scan_payloads'):
                self.assertEqual(db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0], 0)

    def test_rolling_capture_limit_preserves_intraday_bars_and_last_moves(self):
        store = self.collector.store
        states = {}
        for index in range(LIVE_CAPTURE_LIMIT + 5):
            stamp = self.now + timedelta(seconds=15 * index)
            row = json.loads(self.quote(stamp.strftime('%H:%M:%S')))[0]
            row.update(equity(101, 15_000 + 1_000 * index), pl=1025 if index == 0 else 1030)
            report, states = store.record([row], stamp, stamp, 0.1, states)

        day = self.now.date().isoformat()
        self.assertEqual(store.sessions()[0]['captures'], LIVE_CAPTURE_LIMIT)
        self.assertFalse(store.formula_snapshot(1))
        self.assertEqual(report['watch_moves']['101']['rise_at'], '09:00:15')
        bars = store.owned_intraday('101', day, report['poll_id'])
        self.assertEqual(bars[0], {'time': '09:00', 'open': 1025, 'high': 1030, 'low': 1025, 'close': 1030})
        self.assertEqual(store.latest(day)['poll_id'], report['poll_id'])

    def test_session_quota_and_pool_upgrade_preserve_attempts(self):
        path = self.root / 'pool.sqlite3'
        keys = {'primary': 'fixture-primary', 'secondary': 'fixture-secondary',
                **{f'backup_{index}': f'fixture-{index}' for index in range(1, 9)}}
        clock = lambda: self.now.timestamp()
        legacy = RequestBudget(path, clock=clock)
        legacy.configure(1000)
        legacy.reserve()
        with closing(legacy._connect()) as db, db:
            db.execute('''CREATE TABLE credential_limits(
                key_hash TEXT PRIMARY KEY, daily_budget INTEGER NOT NULL,
                blocked_until REAL NOT NULL DEFAULT 0
            )''')
            db.executemany('INSERT INTO credential_limits(key_hash,daily_budget) VALUES (?,100)',
                           [(sha256(secret.encode()).hexdigest(),) for secret in keys.values()])
        pool = KeyBudgetPool(path, keys, clock=clock)
        pool.session_policy = lambda: session_status(self.now)
        status = pool.status()
        self.assertEqual(status['total_capacity'], 2900)
        self.assertEqual([key['daily_budget'] for key in status['keys']], [2000] + [100] * 9)
        self.assertEqual(status['keys'][0]['used_last_24h'], 1)
        self.assertEqual(status['remaining'], 2899)
        self.assertEqual(status['session_target'], 2900)
        self.assertEqual(status['session_remaining'], 2899)
        with closing(pool._connect()) as db, db:
            db.executemany('INSERT INTO request_attempts(started_at, key_hash) VALUES (?, ?)',
                           [(self.now.timestamp(), next(iter(pool.keys.values())))] * 2899)
        with self.assertRaisesRegex(BudgetBlocked, '2900'):
            pool.reserve()

    def test_keys_switch_in_order_when_their_local_allowances_are_used(self):
        keys = {'backup_1': 'fixture-backup', 'secondary': 'fixture-secondary', 'primary': 'fixture-primary'}
        clock = lambda: self.now.timestamp()
        pool = KeyBudgetPool(self.root / 'pool.sqlite3', keys, clock=clock)
        for label, limit, successor in (('primary', 2000, 'secondary'), ('secondary', 100, 'backup_1')):
            with closing(pool._connect()) as db, db:
                db.executemany('INSERT INTO request_attempts(started_at,key_hash) VALUES (?,?)',
                               [(clock() - 5 * index, pool.keys[label]) for index in range(1, limit)])
            self.assertEqual(pool.reserve_key(), label)
            self.now += timedelta(seconds=1)
            self.assertEqual(pool.status()['next_key'], successor)
        self.assertEqual(pool.reserve_key(), 'backup_1')

    def test_provider_key_quota_switches_but_shared_rate_limit_stops(self):
        keys = {'primary': 'fixture-primary', 'secondary': 'fixture-secondary'}
        pool = KeyBudgetPool(self.root / 'pool.sqlite3', keys, clock=lambda: self.now.timestamp())

        def reply(status, payload):
            response = Mock(status_code=status, content=payload, headers={}, ok=status == 200)
            context = MagicMock()
            context.__enter__.return_value = response
            return context

        with BrsApiClient(budget=pool, credentials=keys) as upstream:
            with patch.object(upstream._session, 'get') as get, patch('app.integrations.brsapi.sleep') as wait:
                get.side_effect = [reply(429, b'{"code":"quota_exceeded"}'), reply(200, b'[]'),
                                   reply(429, b'{"message":"Slow down"}')]
                wait.side_effect = lambda seconds: setattr(self, 'now', self.now + timedelta(seconds=seconds))
                self.assertEqual(upstream.fetch(), b'[]')
                self.now += timedelta(seconds=1)
                with self.assertRaises(BudgetBlocked):
                    upstream.fetch()
                self.assertEqual([call.kwargs['params']['key'] for call in get.call_args_list],
                                 [keys['primary'], keys['secondary'], keys['secondary']])
                self.assertTrue(pool.status()['blocked_by_provider'])

    def test_shared_workers_migrate_saved_opening_condition(self):
        settings = self.collector.workspace.settings
        classic = settings.filters[0]
        classic.expressions[3] = 'abs(pf - py) > opening_gap'
        classic.parameters['opening_gap'] = 0
        write_json(self.root / 'bourseyar.json', settings.model_dump())
        web = Collector(self.root, lambda: self.client, lambda: self.now, read_only=True)
        for workspace in (self.collector.workspace, web.workspace):
            rule = workspace.result()['settings']['filters'][0]
            self.assertEqual(rule['expressions'][3], '(pf)!=(py)')
            self.assertNotIn('opening_gap', rule['parameters'])

    def test_watchlist_metadata_survives_purge_and_can_be_removed(self):
        self.client.fetch.return_value = self.quote('09:00:00')
        self.collector.fetch()
        workspace = self.collector.workspace
        workspace.save(workspace.settings.model_copy(update={
            'holdings': [BourseYarHolding(id='فولاد')],
        }))
        path = self.root / 'bourseyar.json'
        saved = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(saved['holdings'], [
            {'id': '101', 'kind': 'watch', 'symbol': 'فولاد', 'name': 'فولاد مبارکه', 'note': ''},
        ])
        saved['holdings'] = [{'id': '101', 'kind': 'watch'}]
        write_json(path, saved)

        self.now = self.now.replace(hour=23)
        web = Collector(self.root, lambda: self.client, lambda: self.now, read_only=True)
        self.assertIsNone(web.workspace.result()['poll_id'])
        self.assertIn('101', web.store.instruments())
        self.collector.purge_expired()
        self.assertEqual(web.store.instruments(), {})
        holding = web.workspace.result()['holdings'][0]
        self.assertEqual((holding['symbol'], holding['name'], holding['last_price']),
                         ('فولاد', 'فولاد مبارکه', None))
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['holdings'][0]['symbol'], 'فولاد')

        web.workspace.save(web.workspace.settings.model_copy(update={
            'holdings': [BourseYarHolding(id='101', kind='owned')],
        }))
        self.assertEqual(web.workspace.result()['holdings'][0]['symbol'], 'فولاد')
        web.workspace.save(web.workspace.settings.model_copy(update={'holdings': []}))
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['holdings'], [])

    def test_owned_panel_reads_quotes_and_keeps_daily_summaries_after_purge(self):
        raw = json.loads(self.quote('09:00:00'))[0]
        raw.update(pmin=990, pmax=1050, pd1=1010, qd1=400, zd1=2, po1=1030, qo1=500, zo1=3)
        watched = {**raw, 'id': 102, 'l18': 'نماد دوم'}
        self.client.fetch.return_value = json.dumps([raw, watched]).encode()
        workspace = self.collector.workspace
        self.collector.fetch()
        workspace.save(workspace.settings.model_copy(update={'holdings': [
            BourseYarHolding(id='101', kind='owned'), BourseYarHolding(id='102'),
        ]}))
        self.now += timedelta(seconds=20)
        raw.update(time='09:00:20', pl=1040)
        self.client.fetch.return_value = json.dumps([raw, watched]).encode()
        self.collector.fetch()
        self.assertEqual([item['id'] for item in workspace.owned_stocks()['items']], ['101'])
        with self.assertRaises(HTTPException) as error:
            workspace.owned_stock('102')
        self.assertEqual(error.exception.status_code, 404)
        workspace.save_owned_note('101', 'یادداشت نمونه')
        state = workspace.owned_stock('101')
        self.assertEqual(state['note'], 'یادداشت نمونه')
        self.assertEqual(state['quote']['book']['bid']['levels'], [{'price': 1010, 'volume': 400, 'count': 2}])
        self.assertEqual(state['intraday'], [{'time': '09:00', 'open': 1025, 'high': 1040, 'low': 1025, 'close': 1040}])
        self.assertEqual(state['history'][0]['close'], 1040)
        self.assertEqual(len(state['history']), 1)
        self.assertEqual(self.client.fetch.call_count, 2)

        self.now = self.now.replace(hour=23)
        web = Collector(self.root, lambda: self.client, lambda: self.now, read_only=True)
        state = web.workspace.owned_stock('101')
        self.assertIsNone(state['quote'])
        self.assertEqual(state['intraday'], [])
        self.assertEqual(len(state['history']), 1)
        self.assertEqual(state['history'][0]['close'], 1040)
        self.assertEqual(state['note'], 'یادداشت نمونه')
        self.now += timedelta(days=365)
        self.assertEqual(web.workspace.owned_stock('101')['history'], [])

    def test_close_discards_in_flight_capture_and_purge_at_23_erases_only_market_data(self):
        workspace = self.collector.workspace
        rule = BourseYarFilter(id='test', name='تطابق', expressions=['pl > 900'])
        workspace.save(workspace.settings.model_copy(update={'filters': [rule]}))
        self.collector.set_collection_interval(CollectionInterval(interval_seconds=5))
        self.client.fetch.return_value = self.quote('09:00:00')
        self.collector.fetch()
        self.assertEqual(workspace.filter_history()['items'][0]['symbol'], 'فولاد')
        archive = self.root / 'analytics' / 'date=2026-11-24' / 'minutes.parquet'
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b'legacy market data')

        def finish_after_close(**_):
            self.now = self.now.replace(hour=12, minute=30, second=0)
            return self.quote('12:29:59')

        self.now = self.now.replace(hour=12, minute=29, second=59)
        self.client.fetch.side_effect = finish_after_close
        with self.assertRaises(HTTPException) as error:
            self.collector.fetch()
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.collector.report['poll_id'], 1)

        self.now = self.now.replace(hour=22, minute=59, second=59)
        result = workspace.result()
        self.assertEqual(result['poll_id'], 1)
        self.assertFalse(result['fresh'])
        self.assertEqual(workspace.symbols('فولاد')[0]['symbol'], 'فولاد')
        self.assertEqual(workspace.filter_history()['items'][0]['symbol'], 'فولاد')

        self.now += timedelta(seconds=1)
        self.collector.purge_expired()
        self.assertFalse(archive.exists())
        self.assertIsNone(self.collector.report)
        self.assertFalse(self.collector.states)
        self.assertFalse(workspace.filter_history()['items'])
        with closing(self.collector.store.connect()) as db:
            for table, in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                self.assertEqual(db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0], 0, table)
        self.assertTrue((self.root / 'request_usage.sqlite3').is_file())
        self.assertEqual(workspace.result()['settings']['revision'], 1)
        self.assertEqual(self.collector.collection_interval.interval_seconds, 5)

        self.now = self.now.replace(hour=9) + timedelta(days=1)
        self.client.fetch.side_effect = None
        self.collector.fetch()
        self.assertEqual(workspace.filter_history()['date'], self.now.date().isoformat())
        self.assertEqual(len(workspace.filter_history()['items']), 1)

    def test_separate_web_instances_follow_collector_and_settings_files(self):
        def open_web():
            return Collector(self.root, lambda: self.client, lambda: self.now, read_only=True)

        web, other_web = open_web(), open_web()
        self.assertIsNone(web.workspace.result()['poll_id'])
        old = other_web.workspace.settings
        web.workspace.save(web.workspace.settings.model_copy(update={'filters': [BourseYarFilter(
            id='test', name='تطابق', expressions=['pl > 900'],
        )]}))
        web.set_collection_interval(CollectionInterval(interval_seconds=5))
        with self.assertRaises(BourseYarRevisionConflict):
            other_web.workspace.save(old)
        self.collector.refresh_collection_interval()
        self.assertEqual(self.collector.collection_interval.interval_seconds, 5)

        self.client.fetch.return_value = self.quote('09:00:00')
        self.collector.fetch()
        self.assertEqual(web.workspace.result()['poll_id'], 1)
        self.assertEqual(len(other_web.workspace.filter_history()['items']), 1)
        self.now = self.now.replace(hour=12, minute=30)
        self.assertEqual(open_web().workspace.result()['poll_id'], 1)
        self.assertEqual(len(other_web.workspace.filter_history()['items']), 1)

        self.now = self.now.replace(hour=9, minute=0) + timedelta(days=1)
        self.assertIsNone(web.workspace.result()['poll_id'])
        self.assertIsNotNone(web.store.latest())

        self.now = self.now.replace(hour=23, minute=0)
        self.collector.purge_expired()
        self.assertIsNone(web.workspace.result()['poll_id'])
        self.assertEqual(other_web.workspace.symbols('فولاد'), [])

    def test_capture_transaction_rolls_back_if_processing_reaches_close(self):
        self.now = self.now.replace(hour=12, minute=29, second=59)
        self.client.fetch.return_value = self.quote('12:29:59')
        workspace = self.collector.workspace
        record_activity = workspace._record_activity

        def process_past_close(*args):
            record_activity(*args)
            self.now += timedelta(seconds=1)

        with patch.object(workspace, '_record_activity', side_effect=process_past_close):
            with self.assertRaises(HTTPException) as error:
                self.collector.fetch()
        self.assertEqual(error.exception.status_code, 409)
        self.assertIsNone(self.collector.store.latest())
        self.assertEqual(self.collector.store.sessions(), [])
