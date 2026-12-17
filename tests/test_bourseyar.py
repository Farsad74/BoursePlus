"""BourseYar settings, directional views and scoped fresh drop alerts."""

import csv
import json
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta
from io import StringIO
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.api.routes.bourseyar import build_router
from app.domain.market_monitor import TEHRAN
from app.schemas.bourseyar import BourseYarSettings
from app.services.collector import Collector
from app.services.bourseyar import BourseYarWorkspace
NOW = datetime(2026, 11, 23, 10, tzinfo=TEHRAN)


def equity(key, volume):
    """A self-contained stock fixture with consistent cumulative participant data."""
    row = {
        'id': key, 'isin': f'IRO1TEST{key:04}', 'cs': 'فلزات اساسی', 'z': 100_000_000,
        'tvol': volume, 'tval': volume * 1000, 'tno': volume // 100,
        'Buy_CountI': volume // 200, 'Buy_CountN': volume // 1000,
        'Sell_CountI': volume // 200, 'Sell_CountN': volume // 1000,
        'Buy_I_Volume': volume * 7 // 10, 'Buy_N_Volume': volume * 3 // 10,
        'Sell_I_Volume': volume // 2, 'Sell_N_Volume': volume // 2,
    }
    row.update({f'{side}{level}': 100 for side in ('qd', 'qo') for level in range(1, 6)})
    return row


class BourseYarTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.now = NOW
        self.upstream = Mock()
        self.collector = Collector(self.root, lambda: self.upstream, clock=lambda: self.now)
        application = FastAPI()
        application.include_router(build_router(self.collector))
        self.client = TestClient(application)
        self.addCleanup(self.client.close)

    def record(self, seconds=0, prices=None, **changes):
        self.now = NOW + timedelta(seconds=seconds)
        prices = prices or {123: 1000, 124: 1000, 125: 1000, 126: 1000}
        rows = []
        volume_base = changes.pop('_volume', 10000)
        symbols = {123: 'فولاد', 124: 'کیان', 125: 'فملی', 126: 'وبملت'}
        for key, price in prices.items():
            row = equity(key, volume_base + seconds * 100)
            row.update(
                l18=symbols[key],
                l30=f'شرکت {symbols[key]}',
                pl=price,
                pc=1000,
                pf=1000,
                py=1000,
                tmin=900,
                tmax=1100,
                pmin=900,
                pmax=1100,
                plp=(price / 1000 - 1) * 100,
                time=self.now.strftime('%H:%M:%S'),
            )
            row.update(changes)
            rows.append(row)
        self.collector.report, self.collector.states = self.collector.store.record(
            rows,
            self.now,
            self.now,
            0.1,
            self.collector.states,
        )

    def state(self):
        result = self.client.get('/api/bourseyar')
        self.assertEqual(result.status_code, 200)
        return result.json()

    def save(self, settings):
        return self.client.post('/api/bourseyar/settings', json=settings)

    def enable_growth(self):
        settings = self.state()['settings']
        settings['filters'] = [{
            'id': 'custom-growth', 'name': 'فیلتر رشد', 'expressions': ['interval_pct > 0.2'],
        }]
        self.assertEqual(self.save(settings).status_code, 200)

    def test_initial_state_has_only_the_classic_filter_and_its_template(self):
        result = self.state()
        self.assertEqual(result['settings']['revision'], 0)
        self.assertEqual(result['settings']['drop_pct'], 2)
        rules = result['settings']['filters']
        self.assertEqual([rule['enabled'] for rule in rules], [True])
        self.assertEqual([rule['id'] for rule in rules], ['classic-four'])
        self.assertEqual(rules[0]['disabled_conditions'], [])
        self.assertEqual(rules[0]['expressions'], [
            '(plp - pcp) > price_gap',
            'tvol > min_volume',
            '(pl >= (1 + rebound_pct / 100) * pmin) or (pmin == tmin)',
            '(pf)!=(py)',
        ])
        self.assertEqual(result['new_filter_template'], rules[0])
        preset, = result['filter_presets']
        self.assertEqual(preset['name'], 'فیلتر سهام نزولی')
        self.assertTrue(preset['description'])
        self.assertEqual(preset['mode'], 'all')
        self.assertEqual(preset['parameters'], {'min_volume': 50_000_000})
        self.assertEqual(result['settings']['holdings'], [])
        self.assertIsNone(result['poll_id'])
        self.assertFalse(result['fresh'])
        for field in ('growth', 'falling', 'recommendations', 'alerts', 'holdings'):
            self.assertEqual(result[field], [])
        self.upstream.fetch.assert_not_called()

    def test_direction_is_observed_interval_and_recommendations_need_enabled_formula(self):
        self.record(plp=9)
        self.enable_growth()
        self.assertEqual(self.state()['growth'], [])
        self.record(15, {123: 1010, 124: 990, 125: 1000, 126: 995}, plp=9)
        result = self.state()
        self.assertEqual([row['id'] for row in result['growth']], ['123'])
        self.assertEqual([row['id'] for row in result['falling']], ['124', '126'])
        self.assertEqual([row['id'] for row in result['recommendations']], ['123'])
        self.assertLess(result['falling'][0]['change_pct'], 0)
        self.assertEqual(result['falling'][0]['daily_pct'], 9)
        self.assertEqual(result['recommendations'][0]['window_seconds'], 15)
        settings = result['settings']
        settings['filters'][0]['enabled'] = False
        saved = self.save(settings).json()
        self.assertEqual(saved['recommendations'], [])
        self.assertEqual(len(saved['growth']), 1)
        self.upstream.fetch.assert_not_called()

    def test_drop_alerts_include_watch_and_owned_and_exclude_untracked_symbols(self):
        self.record()
        settings = self.state()['settings']
        settings['holdings'] = [{'id': '124', 'kind': 'watch'}, {'id': '125', 'kind': 'owned'}]
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {123: 1010, 124: 970, 125: 980, 126: 960})
        result = self.state()
        alerts = {row['id']: row for row in result['alerts']}
        self.assertEqual(set(alerts), {'124', '125'})
        self.assertEqual({row['kind'] for row in alerts.values()}, {'watch', 'owned'})
        for row in alerts.values():
            self.assertLessEqual(row['change_pct'], -2)
            self.assertEqual(row['direction'], 'down')
            self.assertEqual(row['fall_at'], '10:00:15')
            self.assertEqual(row['source_time'], '10:00:15')
            self.assertEqual(row['window_seconds'], 15)
            self.assertEqual(row['received_at'], self.now.isoformat(timespec='microseconds'))
            self.assertIn('bourseyar-drop:', row['event_id'])
        self.assertEqual(len(result['holdings']), 2)
        self.assertEqual({row['fall_at'] for row in result['holdings']}, {'10:00:15'})
        owned_response = self.client.get('/api/bourseyar/owned')
        self.assertEqual(owned_response.status_code, 200)
        self.assertEqual(owned_response.json()['alerts'], [{
            'id': '125', 'symbol': alerts['125']['symbol'], 'change_pct': alerts['125']['change_pct'],
        }])
        history_alerts = self.client.get('/api/bourseyar/filter-history').json()['alerts']
        self.assertCountEqual([row['id'] for row in history_alerts], ['124', '125'])
        self.now += timedelta(minutes=2)
        self.assertEqual(self.client.get('/api/bourseyar/owned').json()['alerts'], [])
        self.assertEqual(self.client.get('/api/bourseyar/filter-history').json()['alerts'], [])

    def test_settings_are_isolated_persisted_and_revision_checked(self):
        legacy = self.root / 'formula_filters.json'
        legacy.write_text('{"legacy":true}', encoding='utf-8')
        self.record()
        original = self.state()['settings']
        selected = {**original, 'drop_pct': 3, 'holdings': [{'id': 'كيان', 'kind': 'owned'}]}
        saved = self.save(selected)
        self.assertEqual(saved.status_code, 200)
        config = saved.json()['settings']
        self.assertEqual(config['revision'], 1)
        self.assertEqual(config['holdings'], [
            {'id': '124', 'kind': 'owned', 'symbol': 'کیان', 'name': 'شرکت کیان', 'note': ''},
        ])
        self.assertEqual(BourseYarWorkspace(self.collector).result()['settings'], config)
        self.assertEqual(self.save(original).status_code, 409)
        self.assertEqual(legacy.read_text(encoding='utf-8'), '{"legacy":true}')
        self.assertTrue((self.root / 'bourseyar.json').is_file())

    def test_symbol_search_normalizes_ticker_company_and_identifier(self):
        self.record()
        for query in ('كيان', 'ک ی ا ن', 'شرکت کیان', '۱۲۴'):
            with self.subTest(query=query):
                items = self.client.get('/api/bourseyar/symbols', params={'q': query}).json()['items']
                self.assertEqual(items[0]['id'], '124')
        self.assertEqual(self.client.get('/api/bourseyar/symbols?q=').json()['items'], [])
        self.assertEqual(
            self.client.get('/api/bourseyar/symbols', params={'q': 'x' * 121}).status_code, 422
        )

    def test_typed_formulas_validate_before_save_and_honor_parameters(self):
        self.record()
        self.record(15, {123: 1010, 124: 1020})
        settings = self.state()['settings']
        settings['filters'] = [
            {
                'id': 'my-growth',
                'name': 'فیلتر من',
                'enabled': True,
                'mode': 'all',
                'expressions': ['symbol == ticker', 'interval_pct >= minimum'],
                'parameters': {'ticker': 'فولاد', 'minimum': 0.5},
            }
        ]
        saved = self.save(settings)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual([row['id'] for row in saved.json()['recommendations']], ['123'])
        settings = saved.json()['settings']
        settings['filters'][0]['expressions'] = ['__import__("os") == 1']
        self.assertEqual(self.save(settings).status_code, 422)
        self.assertEqual(self.state()['settings']['revision'], 1)
        for change in ({'drop_pct': True}, {'drop_pct': 0}, {'drop_pct': float('inf')}):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                BourseYarSettings.model_validate(change)

    def test_unknown_or_duplicate_resolved_holdings_are_rejected(self):
        self.record()
        settings = self.state()['settings']
        settings['holdings'] = [{'id': 'ناشناخته', 'kind': 'watch'}]
        self.assertEqual(self.save(settings).status_code, 422)
        settings['holdings'] = [{'id': '124', 'kind': 'watch'}, {'id': 'كيان', 'kind': 'owned'}]
        self.assertEqual(self.save(settings).status_code, 422)
        self.assertEqual(self.state()['settings']['revision'], 0)

    def test_stale_closed_old_future_or_invalid_source_never_produces_actions(self):
        self.record()
        self.enable_growth()
        settings = self.state()['settings']
        settings['holdings'] = [{'id': '124', 'kind': 'watch'}]
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {123: 1010, 124: 970})
        captured = self.now
        for clock in (
            captured + timedelta(seconds=61),
            captured.replace(hour=13),
            captured + timedelta(days=1),
        ):
            self.now = clock
            result = self.state()
            self.assertFalse(result['fresh'])
            self.assertEqual(result['recommendations'], [])
            self.assertEqual(result['alerts'], [])
            self.assertEqual(result['holdings'][0]['direction'], 'unknown')
        self.now = captured
        for changes in ({'time': '09:58:00'}, {'time': '10:00:35'}, {'tmin': 1020, 'tmax': 1010}):
            with self.subTest(changes=changes):
                self.record(30, {123: 1020, 124: 940}, **changes)
                result = self.state()
                self.assertEqual(result['recommendations'], [])
                self.assertEqual(result['alerts'], [])

    def test_rolling_drop_keeps_its_actual_negative_change_and_span_after_rebound(self):
        self.record()
        settings = self.state()['settings']
        settings['holdings'] = [{'id': '124', 'kind': 'owned'}]
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(60, {123: 1000, 124: 970})
        self.record(75, {123: 1000, 124: 971})
        result = self.state()
        self.assertEqual(result['holdings'][0]['direction'], 'up')
        alert = result['alerts'][0]
        self.assertEqual(alert['basis'], 'window')
        self.assertLessEqual(alert['change_pct'], -2)
        self.assertEqual(alert['window_seconds'], 75)
        self.assertEqual(alert['direction'], 'down')

    def test_cache_never_freezes_freshness_and_missing_prices_do_not_match(self):
        self.record()
        self.enable_growth()
        self.record(15, {123: 1010, 124: 970})
        with patch.object(
            self.collector.store, 'formula_snapshot', wraps=self.collector.store.formula_snapshot
        ) as read:
            workspace = BourseYarWorkspace(self.collector)
            self.assertEqual(len(workspace.result()['recommendations']), 1)
            self.assertEqual(len(workspace.result()['recommendations']), 1)
            self.now += timedelta(seconds=61)
            self.assertEqual(workspace.result()['recommendations'], [])
            self.assertEqual(read.call_count, 1)
        self.record(90, {123: 1010}, pl=None)
        self.assertEqual(self.state()['growth'], [])

    def test_classic_template_creates_independent_filters_and_respects_disabled_conditions(self):
        self.record(_volume=3_000_000, plp=4, pcp=.5, pmin=950)
        self.record(15, {123: 1020}, _volume=3_000_000, plp=4, pcp=.5, pmin=950)
        result = self.state()
        # The opening prices are equal, so the enabled four-condition group fails.
        self.assertEqual(result['recommendations'], [])
        settings = result['settings']
        second = result['new_filter_template']
        second.update(id='custom-second', name='فیلتر دوم', disabled_conditions=[3])
        settings['filters'].append(second)
        saved = self.save(settings).json()
        self.assertEqual(saved['recommendations'][0]['filters'], ['فیلتر دوم'])
        settings = saved['settings']
        settings['filters'][1]['parameters']['price_gap'] = 10
        saved = self.save(settings).json()
        self.assertEqual(saved['recommendations'], [])
        self.assertEqual(saved['settings']['filters'][0]['parameters']['price_gap'], 2)
        settings = saved['settings']
        settings['filters'][1]['mode'] = 'any'
        saved = self.save(settings).json()
        self.assertEqual(len(saved['recommendations']), 1)
        settings = saved['settings']
        settings['filters'][1]['disabled_conditions'] = [0, 1, 2, 3]
        saved = self.save(settings).json()
        self.assertEqual(saved['recommendations'], [])
        for indices in ([4], [1, 1], [True]):
            settings = saved['settings']
            settings['filters'][1]['disabled_conditions'] = indices
            self.assertEqual(self.save(settings).status_code, 422)

    def test_classic_opening_condition_matches_in_both_directions_without_growth(self):
        for stamp, (opening, expected) in enumerate(((1010, True), (990, True), (1000, False))):
            with self.subTest(opening=opening):
                self.record(stamp, prices={123: 1000}, pf=opening, py=1000,
                            _volume=3_000_000, plp=4, pcp=.5, pmin=950)
                state = self.state()
                self.assertEqual(state['settings']['filters'][0]['expressions'][3], '(pf)!=(py)')
                self.assertEqual(bool(state['filter_matches']), expected)
                self.assertEqual(state['recommendations'], [])

    def test_classic_match_stays_active_when_only_the_symbol_timestamp_ages(self):
        settings = self.state()['settings']
        settings['filters'].append({'id': 'other-filter', 'name': 'فیلتر دیگر', 'expressions': ['pl > 900']})
        self.assertEqual(self.save(settings).status_code, 200)
        classic, other = (rule['name'] for rule in settings['filters'])
        fields = dict(plp=4, pcp=0.5, pf=1010, py=1000, pmin=900, tvol=11_000_000)
        self.record(15, {123: 1040}, **fields)
        self.assertEqual(self.state()['filter_matches'][0]['filters'], [classic, other])

        self.record(75, {123: 1040}, time='10:00:15', **fields)
        before = self.state()
        self.assertEqual(before['filter_matches'][0]['filters'], [classic, other])
        self.now += timedelta(seconds=1)
        after = self.state()
        self.assertEqual(after['poll_id'], before['poll_id'])
        self.assertTrue(after['fresh'])
        self.assertEqual(after['filter_matches'][0]['filters'], [classic])
        self.assertFalse(after['filter_matches'][0]['fresh'])
        self.assertEqual(after['recommendations'], [])

        self.record(90, {123: 1040}, time='10:00:15', **fields)
        self.assertEqual(self.state()['filter_matches'][0]['filters'], [classic])
        self.record(105, {123: 1040}, **fields)
        self.assertEqual(self.state()['filter_matches'][0]['filters'], [classic, other])
        log = self.client.get('/api/bourseyar/filter-log').json()['items']
        self.assertEqual([row['source_time'] for row in log], ['10:00:15'])

        self.now += timedelta(seconds=61)
        self.assertEqual(self.state()['filter_matches'], [])

    def test_declining_stocks_requires_all_conditions_and_saves_the_volume_threshold(self):
        initial = self.state()
        settings = initial['settings']
        preset, = initial['filter_presets']
        settings['filters'].append(preset)
        self.assertEqual(self.save(settings).status_code, 200)
        fields = {'pl': 900, 'pf': 1000, 'py': 1000, 'pc': 980, 'tvol': 50_000_000}
        for seconds, changes in enumerate((
            {'pf': 999}, {'pl': 901}, {'pc': 1000}, {'tvol': 49_999_999}, {'pc': None}, {},
        )):
            with self.subTest(changes=changes):
                self.record(seconds * 15, {123: 900}, **{**fields, **changes})
                matches = self.state()['filter_matches']
                self.assertEqual([row['filters'] for row in matches], [] if changes else [[preset['name']]])

        settings = self.state()['settings']
        settings['filters'][1]['parameters']['min_volume'] = 50_000_001
        response = self.save(settings)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['filter_matches'], [])
        reopened = Collector(self.root, lambda: self.upstream, clock=lambda: self.now)
        self.assertEqual(reopened.workspace.settings.filters[1].parameters['min_volume'], 50_000_001)

    def test_session_presets_match_as_a_union_and_alert_only_on_entry(self):
        initial = self.state()
        settings = initial['settings']
        # Allow a stock at its lower limit to match both filters in the same capture.
        settings['filters'][0]['parameters']['price_gap'] = -10
        settings['filters'].extend(initial['filter_presets'])
        self.assertEqual(self.save(settings).status_code, 200)
        classic, declining = (rule['name'] for rule in settings['filters'])

        def capture(seconds, *, left_floor=False, new_time=False):
            self.now = NOW + timedelta(seconds=seconds)
            source_time = self.now.strftime('%H:%M:%S') if new_time else '10:00:15'
            rows = []
            for key, pl, pc, pf, volume in (
                (123, 1040, 1005, 1010, 3_000_000),
                (124, 910 if left_floor else 900, 980, 1000, 50_000_000),
                (125, 900, 980, 1010, 50_000_000),
                (126, 1000, 1000, 1000, 100_000),
            ):
                rows.append({**equity(key, volume), 'l18': f'نماد {key}', 'l30': f'شرکت {key}',
                             'pl': pl, 'pc': pc, 'pf': pf, 'py': 1000, 'tmin': 900, 'tmax': 1100,
                             'pmin': 900, 'pmax': 1100, 'plp': (pl - 1000) / 10, 'pcp': (pc - 1000) / 10,
                             'time': source_time})
            self.upstream.fetch.return_value = json.dumps(rows).encode()
            self.collector.fetch()

        notifications = '/api/bourseyar/notifications'
        capture(15)
        expected = {'123': [classic], '124': [declining], '125': [classic, declining]}
        initial_activity = self.client.get(notifications).json()['filter_activity']
        self.assertEqual({row['id']: row['filters'] for row in initial_activity['live']}, expected)
        self.assertEqual(initial_activity['live_count'], 3)
        self.assertEqual(self.state()['filter_activity']['live_id'], initial_activity['live_id'])
        for seconds in range(30, 106, 15):
            capture(seconds)
            state = self.state()
            self.assertEqual({row['id']: row['filters'] for row in state['filter_matches']}, expected)
            self.assertIsNone(self.client.get(notifications).json()['filter_activity']['live_id'])
        self.assertTrue(state['fresh'])
        self.assertTrue(all(not row['fresh'] for row in state['filter_matches']))
        self.assertEqual(len(self.client.get('/api/bourseyar/filter-history').json()['items']), 4)

        capture(120, left_floor=True, new_time=True)
        self.assertNotIn('124', [row['id'] for row in self.state()['filter_matches']])
        capture(135, new_time=True)
        reentry = self.client.get(notifications).json()['filter_activity']
        self.assertEqual([(row['id'], row['filters']) for row in reentry['live']], [('124', [declining])])
        self.assertNotEqual(reentry['live_id'], initial_activity['live_id'])
        self.now += timedelta(seconds=61)
        self.assertEqual(self.state()['filter_matches'], [])
        self.assertIsNone(self.client.get(notifications).json()['filter_activity'])

    def test_notifications_return_live_filter_arrivals_and_tracked_drops(self):
        self.record(0, {123: 1040, 124: 1040}, pf=1010, _volume=11_000_000)
        settings = self.state()['settings']
        settings['holdings'] = [{'id': '123', 'kind': 'watch'}]
        settings['filters'].extend([
            {'id': 'custom-price', 'name': 'قیمت زیر ۱۰۲۰', 'expressions': ['pl < 1020']},
            {'id': 'custom-symbol', 'name': 'فقط فولاد', 'expressions': ['pl < 1020 and symbol == "فولاد"']},
        ])
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {123: 1000, 124: 1000}, pcp=0.5, plp=4, pf=1010, _volume=11_000_000)

        route = '/api/bourseyar/notifications'
        response = self.client.get(route)
        self.assertEqual(response.status_code, 200)
        result = response.json()
        self.assertEqual([row['id'] for row in result['filter_activity']['live']], ['123', '124'])
        classic = settings['filters'][0]['name']
        self.assertEqual([row['filters'] for row in result['filter_activity']['live']], [
            [classic, 'قیمت زیر ۱۰۲۰', 'فقط فولاد'], [classic, 'قیمت زیر ۱۰۲۰'],
        ])
        self.assertEqual(result['filter_activity']['live_count'], 2)
        self.assertEqual([row['id'] for row in result['alerts']], ['123'])
        self.assertEqual(result['alerts'][0]['event_id'], self.state()['alerts'][0]['event_id'])
        self.assertEqual(self.client.get(route).json(), result)

        self.now += timedelta(seconds=61)
        self.assertEqual(self.client.get(route).json(), {'filter_activity': None, 'alerts': []})

    def test_owned_declining_match_routes_to_one_stable_drop_alert(self):
        self.record(0, {123: 910, 124: 910, 125: 910}, pc=980, tvol=50_000_000)
        initial = self.state()
        settings = initial['settings']
        settings['holdings'] = [{'id': '123', 'kind': 'owned'}, {'id': '124', 'kind': 'watch'}]
        settings['filters'].extend(initial['filter_presets'])
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {123: 900, 124: 900, 125: 900}, pc=980, tvol=50_001_500)
        route = '/api/bourseyar/notifications'
        live = self.state()
        alert, = live['alerts']
        self.assertEqual((alert['id'], alert['basis'], alert['change_pct']), ('123', 'filter', None))
        self.assertEqual(alert['filter_name'], 'فیلتر سهام نزولی')
        self.assertEqual(alert['filter_event_id'], alert['event_id'])
        delivered = self.client.get(route).json()
        self.assertEqual([row['event_id'] for row in delivered['alerts']], [alert['event_id']])
        batch, = delivered['filter_activity']['alert_batches']
        self.assertEqual([row['id'] for row in batch['matches']], ['124', '125'])
        self.assertEqual({row['id'] for row in live['filter_matches']}, {'123', '124', '125'})

        self.record(90, {123: 900, 124: 900, 125: 900}, pc=980, tvol=50_001_500, time='10:00:15')
        self.assertEqual(self.client.get(route).json()['alerts'], delivered['alerts'])
        owned_alert, = self.client.get('/api/bourseyar/owned').json()['alerts']
        self.assertEqual(owned_alert['filter_event_id'], alert['event_id'])
        settings = self.state()['settings']
        settings['holdings'][1]['kind'] = 'owned'
        promoted = self.save(settings).json()
        self.assertEqual({row['id'] for row in promoted['alerts']}, {'123', '124'})

        self.record(105, {123: 905, 124: 900}, pc=980, tvol=50_010_500)
        self.assertEqual([row['id'] for row in self.state()['alerts']], ['124'])
        self.record(120, {123: 900, 124: 900}, pc=980, tvol=50_012_000)
        reentry = next(row for row in self.state()['alerts'] if row['id'] == '123')
        self.assertNotEqual(reentry['filter_event_id'], alert['filter_event_id'])

    def test_notification_delivery_keeps_multiple_batches_after_live_window(self):
        self.activity_filter()
        self.record(15, {123: 1020, 124: 1000})
        self.state()
        self.record(30, {123: 1020, 124: 1025})
        self.state()
        self.now = NOW + timedelta(seconds=42)
        source = self.client.get('/api/bourseyar/notifications').json()['filter_activity']
        self.assertIsNone(source['live_id'])
        self.assertEqual([[row['id'] for row in batch['matches']] for batch in source['alert_batches']],
                         [['123'], ['124']])
        self.assertEqual(self.state()['filter_activity']['alert_batches'], source['alert_batches'])
        self.now = NOW + timedelta(seconds=76)
        remaining = self.client.get('/api/bourseyar/notifications').json()['filter_activity']['alert_batches']
        self.assertEqual(remaining, source['alert_batches'][1:])

    def test_recent_match_can_be_delivered_after_its_capture_expires(self):
        self.record(0, {123: 1020})
        self.now += timedelta(seconds=59)
        self.activity_filter()
        self.now += timedelta(seconds=6)
        state = self.state()
        self.assertFalse(state['fresh'])
        self.assertEqual(state['filter_matches'], [])
        source = self.client.get('/api/bourseyar/notifications').json()['filter_activity']['alert_batches']
        self.assertEqual([row['id'] for row in source[0]['matches']], ['123'])
        self.assertEqual(state['filter_activity']['alert_batches'], source)

    def test_observed_fall_time_survives_duplicate_and_same_time_polls(self):
        self.record()
        settings = self.state()['settings']
        settings['holdings'] = [{'id': '124', 'kind': 'watch'}]
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {124: 970})
        self.record(30, {124: 970})
        self.record(45, {124: 970}, time='10:00:30')
        self.assertEqual(self.state()['holdings'][0]['fall_at'], '10:00:15')

    def test_compatibility_settings_stay_in_the_selected_data_root(self):
        self.record()
        old = BourseYarSettings().model_dump()
        old.update(revision=4, drop_pct=3)
        old['filters'] = [{'id': 'custom-legacy', 'name': 'فیلتر قدیمی', 'expressions': ['pl > 0']}]
        path = self.root / 'hamrah_bourse.json'
        path.write_text(json.dumps(old, ensure_ascii=False), encoding='utf-8')
        workspace = BourseYarWorkspace(self.collector)
        settings = workspace.result()['settings']
        self.assertEqual(settings['revision'], 4)
        self.assertEqual(settings['drop_pct'], 3)
        self.assertEqual(
            {rule['id'] for rule in settings['filters']},
            {'custom-legacy', 'classic-four'},
        )
        workspace.save(BourseYarSettings.model_validate(settings))
        self.assertTrue((self.root / 'bourseyar.json').exists())
        self.assertEqual(json.loads(path.read_text(encoding='utf-8')), old)

    def test_custom_order_formulas_match_on_largest_observed_single_order(self):
        self.record()
        settings = self.state()['settings']
        settings['filters'] = [{
            'id': 'custom-buy', 'name': 'فرمول خرید',
            'expressions': ['buy_value > min_buy_value'], 'parameters': {'min_buy_value': 2_000_000_000},
        }]
        self.assertEqual(self.save(settings).status_code, 200)
        # Without real order-book prices the largest order is unknown, so no match.
        self.record(15, {123: 1010, 124: 990})
        self.assertEqual(self.state()['recommendations'], [])
        # A single buy quote worth 990 x 3,000,000 rials passes the 2-billion threshold.
        self.record(30, {123: 1015, 124: 988}, pd1=990, qd1=3_000_000)
        result = self.state()
        self.assertEqual([row['id'] for row in result['recommendations']], ['123'])
        self.assertEqual(result['recommendations'][0]['filters'], ['فرمول خرید'])
        settings = result['settings']
        settings['filters'] = [
            {**settings['filters'][0], 'id': 'custom-sell', 'name': 'فرمول فروش',
             'expressions': ['sell_value > min_sell_value'], 'parameters': {'min_sell_value': 2_000_000_000}}
        ]
        saved = self.save(settings)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json()['recommendations'], [])
        self.record(45, {123: 1018, 124: 985}, po1=995, qo1=3_000_000)
        result = self.state()
        self.assertEqual([row['id'] for row in result['recommendations']], ['123'])
        self.assertEqual(result['recommendations'][0]['filters'], ['فرمول فروش'])

    def test_retired_presets_are_removed_from_saved_settings(self):
        legacy = BourseYarSettings().model_dump()
        for rule_id in ('growth-volume-three', 'growth', 'big-buy-order', 'big-sell-order', 'custom-one'):
            legacy['filters'].append({'id': rule_id, 'name': rule_id, 'expressions': ['pl > 0']})
        path = self.root / 'bourseyar.json'
        path.write_text(json.dumps(legacy), encoding='utf-8')
        workspace = BourseYarWorkspace(self.collector)
        reloaded = workspace.result()['settings']
        self.assertEqual(
            [rule['id'] for rule in reloaded['filters']],
            ['classic-four', 'custom-one'],
        )
        workspace.save(BourseYarSettings.model_validate(legacy))
        self.assertEqual([rule['id'] for rule in json.loads(path.read_text(encoding='utf-8'))['filters']],
                         ['classic-four', 'custom-one'])

    def test_quota_returns_only_session_numbers(self):
        usage = self.state()['usage']
        status = self.collector.budget.status()
        self.assertEqual(set(usage), {'used_this_session', 'session_target', 'remaining'})
        self.assertEqual(usage['used_this_session'], status['used_this_session'])
        self.assertEqual(usage['session_target'], 2900)
        self.assertEqual(usage['session_target'], status['session_target'])
        self.assertEqual(usage['remaining'], status['session_remaining'])

    def test_collection_interval_defaults_to_15_and_reloads_the_saved_value(self):
        self.assertEqual(self.state()['collection_interval_seconds'], 15)
        route = '/api/bourseyar/collection-interval'
        response = self.client.post(route, json={'interval_seconds': 5})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'interval_seconds': 5})
        self.assertEqual(self.state()['collection_interval_seconds'], 5)
        self.assertTrue(self.collector.wake.is_set())

        response = self.client.post(route, json={'interval_seconds': 1})
        self.assertEqual(response.status_code, 422)
        reopened = Collector(self.root, lambda: self.upstream, clock=lambda: self.now)
        self.assertEqual(reopened.collection_status()['target_interval_seconds'], 5)

    def activity_filter(self):
        settings = self.state()['settings']
        settings['filters'] = [{
            'id': 'activity-test', 'name': 'آزمون تطابق', 'enabled': True,
            'mode': 'all', 'expressions': ['pl > floor', 'pl < 5'],
            'disabled_conditions': [1], 'parameters': {'floor': 1000},
        }]
        self.assertEqual(self.save(settings).status_code, 200)

    def test_filter_activity_includes_full_live_batch_and_limits_recent_preview(self):
        self.activity_filter()
        self.now = NOW + timedelta(seconds=15)
        quotes = []
        for key in range(101, 113):
            quotes.append({
                **equity(key, 15000), 'l18': f'نماد {key}', 'l30': f'شرکت {key}',
                'pl': 1025, 'pc': 1000, 'pf': 1000, 'py': 1000, 'tmin': 900, 'tmax': 1100,
                'pmin': 950, 'pmax': 1050, 'time': '10:00:15',
            })
        self.upstream.fetch.return_value = json.dumps(quotes).encode()
        self.collector.fetch()
        # An expired capture cannot be evaluated for the first time on the history read.
        self.now += timedelta(minutes=2)
        restarted = Collector(self.root, lambda: self.upstream, clock=lambda: self.now)
        self.assertEqual(len(restarted.workspace.filter_history()['items']), 12)

        self.now = NOW + timedelta(seconds=15)
        activity = self.state()['filter_activity']
        self.assertEqual(activity['live_count'], 12)
        self.assertEqual(len(activity['live']), 12)
        self.assertEqual(activity['recent_count'], 12)
        self.assertEqual(len(activity['recent']), 10)

        self.now += timedelta(seconds=10)
        activity = self.state()['filter_activity']
        self.assertEqual(activity['live'], [])
        self.assertEqual(activity['recent_count'], 12)
        history = self.client.get('/api/bourseyar/filter-history').json()
        self.assertEqual(history['date'], NOW.date().isoformat())
        self.assertEqual(len(history['items']), 12)
        first = history['items'][0]
        self.assertEqual(first['price'], 1025)
        self.assertEqual(first['matched_at'], '2026-11-23T10:00:15+03:30')
        self.assertEqual(first['filter_name'], 'آزمون تطابق')
        self.assertEqual(first['filter_id'], 'activity-test')
        self.assertEqual(first['conditions'], ['pl > floor'])
        self.assertEqual(first['parameters'], {'floor': 1000})

    def test_filter_history_records_reentry_and_resets_on_tehran_date_change(self):
        self.activity_filter()
        for seconds, price in [(0, 1020), (15, 1030), (30, 1000), (45, 1010)]:
            self.record(seconds, {123: price})
            self.state()
        activity = self.state()['filter_activity']
        self.assertEqual(activity['live_count'], 1)
        self.assertEqual(activity['recent_count'], 1)
        history = self.client.get('/api/bourseyar/filter-history').json()['items']
        self.assertEqual([item['price'] for item in history], [1010, 1020])

        self.now += timedelta(days=1)
        self.assertEqual(self.state()['filter_activity']['recent'], [])
        self.assertEqual(self.client.get('/api/bourseyar/filter-history').json()['items'], [])

    def test_classic_match_log_snapshots_arrivals_and_exports_todays_values(self):
        settings = self.state()['settings']
        settings['filters'].append({'id': 'other-filter', 'name': 'فیلتر دیگر', 'expressions': ['pl > 900']})
        self.assertEqual(self.save(settings).status_code, 200)

        # Record all four captures before opening any output page.
        for seconds, plp, pcp in [(15, 4.125, 1.5), (30, 5.25, 1.5), (45, 5.25, 4), (60, 5.25, 1.25)]:
            self.now = NOW + timedelta(seconds=seconds)
            quote = {
                **equity(123, 2_500_000 + seconds * 100), 'l18': 'فولاد', 'l30': 'فولاد مبارکه',
                'plp': plp, 'pcp': pcp, 'pl': 1041, 'pc': 1015,
                'pmin': 990, 'pmax': 1070, 'tmin': 900, 'tmax': 1100, 'pf': 1005, 'py': 1000,
                'time': (self.now - timedelta(seconds=4)).strftime('%H:%M:%S'),
            }
            quotes = [quote]
            if seconds == 15:
                quotes.append({
                    **quote, 'id': 124, 'isin': 'IRO1TEST0124', 'l18': 'فملی', 'l30': 'ملی مس',
                    'time': '10:00:08',
                })
            self.upstream.fetch.return_value = json.dumps(quotes).encode()
            self.collector.fetch()

        path = '/api/bourseyar/filter-log'
        log = self.client.get(path).json()
        self.assertEqual(log['date'], '2026-11-23')
        self.assertEqual([row['matched_at'] for row in log['items']], [
            '2026-11-23T10:01:00+03:30', '2026-11-23T10:00:15+03:30', '2026-11-23T10:00:15+03:30',
        ])
        self.assertEqual([row['source_time'] for row in log['items']], ['10:00:56', '10:00:11', '10:00:08'])
        self.assertEqual(log['items'][1], {
            'symbol': 'فولاد', 'name': 'فولاد مبارکه', 'matched_at': '2026-11-23T10:00:15+03:30',
            'source_time': '10:00:11',
            'values': {
                'plp': 4.125, 'pcp': 1.5, 'tvol': 2_501_500, 'pl': 1041,
                'pmin': 990, 'tmin': 900, 'pf': 1005, 'py': 1000,
            },
        })
        self.assertEqual(log['items'][0]['values']['pcp'], 1.25)
        history = self.client.get('/api/bourseyar/filter-history').json()['items']
        self.assertIn('other-filter', {row['filter_id'] for row in history})
        self.assertNotIn('match_values', history[0])
        self.assertNotIn('source_time', history[0])

        response = self.client.get(path + '.csv')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['content-type'], 'text/csv; charset=utf-8')
        self.assertIn('bourseyar-filter-log-2026-11-23.csv', response.headers['content-disposition'])
        self.assertTrue(response.content.startswith(b'\xef\xbb\xbf'))
        rows = list(csv.reader(StringIO(response.content.decode('utf-8-sig'))))
        self.assertEqual(rows[0], [
            'نام سهم', 'ساعت دادهٔ نماد (تهران)', 'درصد تغییر آخرین قیمت (plp)',
            'درصد تغییر قیمت پایانی (pcp)', 'حجم معاملات روز (tvol)', 'قیمت آخرین معامله (pl)',
            'کمترین قیمت معاملهٔ روز (pmin)', 'کف مجاز قیمت (tmin)', 'قیمت اولین معامله (pf)',
            'قیمت پایانی دیروز (py)',
        ])
        self.assertEqual(rows[2], [
            'فولاد — فولاد مبارکه', '10:00:11', '4.125', '1.5', '2501500', '1041', '990', '900', '1005', '1000',
        ])
        self.assertEqual(rows[3][:2], ['فملی — ملی مس', '10:00:08'])

        self.now = self.now.replace(hour=23)
        self.assertEqual(self.client.get(path).json()['items'], [])
        with closing(self.collector.store.connect()) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM bourseyar_filter_events').fetchone()[0], 0)
        empty_csv = self.client.get(path + '.csv').content.decode('utf-8-sig')
        self.assertEqual(list(csv.reader(StringIO(empty_csv))), rows[:1])

    def test_filter_log_reads_older_today_rows_without_inventing_values(self):
        activity = self.collector.workspace.activity
        day = self.now.date().isoformat()
        with closing(self.collector.store.connect()) as db, db:
            activity.record(db, day, 1, 0, self.now, {}, [{
                'id': '123', 'symbol': 'فولاد', 'name': 'فولاد مبارکه', 'price': 1041,
                'matched_at': self.now.isoformat(), 'filters': [{'filter_id': 'classic-four'}],
            }])
        log = self.client.get('/api/bourseyar/filter-log').json()
        self.assertEqual(log['items'][0]['values'], {})
        self.assertIsNone(log['items'][0]['source_time'])
        response = self.client.get('/api/bourseyar/filter-log.csv')
        rows = list(csv.reader(StringIO(response.content.decode('utf-8-sig'))))
        self.assertEqual(rows[1], ['فولاد — فولاد مبارکه', *([''] * 9)])

    def test_match_log_selects_filter_columns_and_exports_values_observed_at_match(self):
        initial = self.state()
        settings = initial['settings']
        settings['filters'].extend(initial['filter_presets'])
        settings['filters'].append({'id': 'custom-log', 'name': 'آزمون متن', 'expressions': ['symbol != excluded'],
                                    'parameters': {'excluded': '=EXAMPLE()'}})
        self.assertEqual(self.save(settings).status_code, 200)
        self.record(15, {123: 900}, time='10:00:11', pc=980, tvol=50_000_000)
        settings = self.state()['settings']
        settings['filters'][1]['parameters']['min_volume'] = 40_000_000
        self.assertEqual(self.save(settings).status_code, 200)

        path = '/api/bourseyar/filter-log'
        selected = self.client.get(path, params={'filter_id': 'declining-stocks'}).json()
        self.assertEqual([item['id'] for item in selected['filters']], ['classic-four', 'declining-stocks', 'custom-log'])
        self.assertEqual(selected['filter']['id'], 'declining-stocks')
        self.assertEqual({column['field'] for column in selected['columns']},
                         {'pf', 'py', 'pl', 'tmin', 'pc', 'tvol', 'min_volume'})
        self.assertEqual([item['values']['min_volume'] for item in selected['items']], [40_000_000, 50_000_000])
        self.assertEqual({item['source_time'] for item in selected['items']}, {'10:00:11'})
        self.assertEqual(selected['items'][0]['values']['pc'], 980)
        self.assertEqual(self.client.get(path, params={'filter_id': 'classic-four'}).json()['items'], [])

        custom = self.client.get(path, params={'filter_id': 'custom-log'}).json()
        self.assertEqual(custom['items'][0]['values'], {'symbol': 'فولاد', 'excluded': '=EXAMPLE()'})
        csv_export = self.client.get(path + '.csv', params={'filter_id': 'custom-log'})
        self.assertIn('filter-log-custom-log-', csv_export.headers['Content-Disposition'])
        rows = list(csv.reader(StringIO(csv_export.content.decode('utf-8-sig'))))
        self.assertEqual(rows[1][-2:], ['فولاد', "'=EXAMPLE()"])


if __name__ == '__main__':
    unittest.main()
