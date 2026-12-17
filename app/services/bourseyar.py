"""Simple directional market views and fresh alerts over recorded market data."""

import ast
import re
import threading
from contextlib import closing
from datetime import datetime, timedelta
from hashlib import sha256
from math import isfinite

import orjson
from fastapi import HTTPException

from app.domain.filter_expression import (
    METRIC_FIELDS,
    RAW_FIELDS,
    combine_conditions,
    evaluate,
    expression_value,
    parse_condition,
)
from app.domain.instruments import normalize
from app.domain.market_monitor import TEHRAN, quote_anchor, source_seconds, write_json
from app.domain.numbers import number
from app.repositories.filter_activity import FilterActivityStore
from app.schemas.bourseyar import (
    BourseYarSettings,
    CLASSIC_FILTER_ID,
    CLASSIC_MATCH_LABELS,
    DECLINING_STOCKS_FILTER_ID,
    MATCH_LOG_LABELS,
    OPENING_PRICE_CONDITION,
    RETIRED_PRESET_IDS,
    classic_filter,
    declining_stocks_filter,
)
from app.services.market_session import CLOSE, OPEN, PURGE
from app.services.owned_stocks import HISTORY_DAYS, daily_bar, percentage, quote_details

FRESH_SECONDS = 60
MAX_MOVE_SECONDS = 180
OPEN_SECONDS = OPEN.hour * 3600 + OPEN.minute * 60
CLOSE_SECONDS = CLOSE.hour * 3600 + CLOSE.minute * 60
SESSION_FILTER_IDS = frozenset({CLASSIC_FILTER_ID, DECLINING_STOCKS_FILTER_ID})


class BourseYarRevisionConflict(ValueError):
    """Reject a settings save based on an outdated revision."""


def _timestamp(value):
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(TEHRAN) if stamp.tzinfo else None
    except (TypeError, ValueError):
        return None


def _compile(settings):
    compiled = {}
    for rule in settings.filters:
        nodes = [
            parse_condition(source, rule.parameters)
            for index, source in enumerate(rule.expressions)
            if index not in rule.disabled_conditions
        ]
        names = tuple(dict.fromkeys(part.id for node in nodes for part in ast.walk(node)
                                   if isinstance(part, ast.Name) and part.id != 'abs'))
        # Presets based on session values still apply to unchanged quotes in a fresh capture.
        requires_fresh_quote = rule.id not in SESSION_FILTER_IDS or any(name in METRIC_FIELDS for name in names)
        compiled[rule.id] = (
            nodes,
            {key: expression_value(value) for key, value in rule.parameters.items()},
            requires_fresh_quote,
            names,
        )
    return compiled


def _move(scan, value_name, span):
    """Use accepted, short, observed price changes without inferring missing values."""
    value = number(scan, value_name)
    if scan.get('quality') != 'accepted' or value is None:
        return None
    if type(span) not in (int, float) or not isfinite(span) or not 0 < span <= MAX_MOVE_SECONDS:
        return None
    return round(value, 8), span


def _largest_order(raw, side):
    largest = None
    price_prefix, volume_prefix = ('pd', 'qd') if side == 'buy' else ('po', 'qo')
    for level in range(1, 6):
        price, volume = number(raw, f'{price_prefix}{level}'), number(raw, f'{volume_prefix}{level}')
        if price is None or volume is None or price <= 0 or volume <= 0:
            continue
        value = price * volume
        if isfinite(value):
            largest = max(largest or 0, value)
    return largest


def _market_entry(raw, metric):
    scan = metric.get('scan') or {}
    interval = _move(scan, 'incremental_return_pct', metric.get('interval_seconds'))
    window = _move(scan, 'rolling_return_pct', scan.get('rolling_return_span_seconds'))
    if number(scan, 'watermark') != source_seconds(raw.get('time')):
        interval, window = None, None
    move = interval if interval is not None else window
    fields = {key: number(raw, key) for key in RAW_FIELDS}
    for key in ('pl', 'pc', 'pf', 'py', 'pmin', 'pmax', 'tmin', 'tmax'):
        if fields[key] is not None and fields[key] <= 0:
            fields[key] = None
    delta = metric.get('delta') or {}
    fields.update(
        symbol=metric.get('symbol') or raw.get('l18'),
        name=metric.get('name') or raw.get('l30') or '',
        industry=raw['cs'] if isinstance(raw.get('cs'), str) else None,
        interval_pct=interval[0] if interval else None,
        window_pct=window[0] if window else None,
        interval_volume=number(delta, 'tvol'),
        interval_value=number(delta, 'tval'),
        interval_trades=number(delta, 'tno'),
        buy_value=_largest_order(raw, 'buy'),
        sell_value=_largest_order(raw, 'sell'),
    )
    row = {
        'id': str(metric['id']),
        'symbol': fields['symbol'],
        'name': fields['name'],
        'industry': fields['industry'],
        'last_price': fields['pl'],
        'daily_pct': fields['plp'],
        'close_price': fields['pc'],
        'yesterday_price': fields['py'],
        'open_price': fields['pf'],
        'low': fields['tmin'],
        'high': fields['tmax'],
        'volume': fields['interval_volume'],
        'value': fields['interval_value'],
        'trades': fields['interval_trades'],
        'buy_value': fields['buy_value'],
        'sell_value': fields['sell_value'],
        'change_pct': move[0] if move else None,
        'source_time': raw['time'] if isinstance(raw.get('time'), str) else None,
        'direction': 'unknown',
        'filters': [],
        'window_seconds': move[1] if move else None,
    }
    return row, fields, interval, window


def _market_entries(raw_rows, observations):
    lookup = {str(row['id']): row for row in raw_rows}
    return {
        str(metric['id']): _market_entry(lookup.get(str(metric['id']), {}), metric)
        for metric in observations
    }


def _capture_is_fresh(captured, now):
    return bool(
        OPEN <= now.time() < CLOSE
        and captured
        and captured.date() == now.date()
        and OPEN <= captured.time() < CLOSE
        and -2 <= (now - captured).total_seconds() <= FRESH_SECONDS
    )


def _quote_age(row, fields, wall):
    """Return the age of a valid session quote in seconds."""
    seconds = source_seconds(row['source_time'])
    price, low, high = (fields[name] for name in ('pl', 'tmin', 'tmax'))
    if (
        seconds is not None
        and OPEN_SECONDS <= seconds < CLOSE_SECONDS
        and seconds <= wall + 2
        and all(value is not None for value in (price, low, high))
        and 0 < low < high
        and low <= price <= high
    ):
        return wall - seconds
    return None


def _wall_seconds(stamp):
    return stamp.hour * 3600 + stamp.minute * 60 + stamp.second


def _drop_move(interval, window, threshold):
    # A short rolling fall can remain relevant after a small interval rebound.
    return next((move for move in (interval, window) if move and move[0] <= -threshold), None)


def _drop_event_id(row, day, basis):
    return f'bourseyar-drop:{row["id"]}:{day}:{row["source_time"]}:{basis}'


def _last_moves(quotes):
    """Find real source-time rises and falls without comparing across scanner resets."""
    moves = {'rise_at': None, 'fall_at': None}
    newer = None
    for stamp, price, payload in quotes:
        quality = orjson.loads(payload).get('quality') if payload else None
        anchor = quote_anchor(stamp, price, quality)
        if anchor is None:
            continue
        seconds, _, _ = anchor
        if newer and newer[0] > seconds and newer[2] != price:
            direction = 'rise_at' if newer[2] > price else 'fall_at'
            if moves[direction] is None:
                moves[direction] = newer[1]
            if all(moves.values()):
                break
        newer = anchor if quality == 'accepted' else None
    return moves


class BourseYarWorkspace:
    """Own isolated settings and one raw-capture cache; never request upstream data."""

    def __init__(self, collector):
        self.collector = collector
        self.path = collector.root / 'bourseyar.json'
        self.lock = threading.RLock()
        self.activity = FilterActivityStore(collector.store.connect)
        self.warning = None
        self.clear_capture()
        if collector.managed:
            self.settings = BourseYarSettings()
            self.compiled = _compile(self.settings)
            return
        compatibility = collector.root / 'hamrah_bourse.json'
        source = compatibility if not self.path.exists() and compatibility.is_file() else self.path
        self._settings_token = None
        try:
            self._settings_token = self.path.stat().st_mtime_ns if source == self.path else None
            self.settings = BourseYarSettings.model_validate_json(source.read_text(encoding='utf-8'))
            self.settings = self._with_presets(self.settings)
        except (OSError, ValueError) as exc:
            self.settings = BourseYarSettings()
            if not isinstance(exc, FileNotFoundError):
                self.warning = 'تنظیمات بورس پلاس خوانده نشد؛ پیش‌فرض‌ها نمایش داده می‌شوند.'
        self.compiled = _compile(self.settings)

    def _settings_write(self):
        return self.collector.settings_write()

    def _persist(self, settings):
        write_json(self.path, settings.model_dump())

    def clear_capture(self):
        self.capture_id = None
        self.capture_stamp = None
        self.market = {}
        self.matches = {}
        self.history_key = None
        self.history = {}
        self.owned_snapshot_key = None
        self.owned_snapshot = {}

    def _refresh_settings(self):
        if not self.collector.shared_settings:
            return
        try:
            token = self.path.stat().st_mtime_ns
            if token == self._settings_token:
                return
            settings = BourseYarSettings.model_validate_json(self.path.read_bytes())
            settings = self._with_presets(settings, restore_missing=False)
        except (OSError, ValueError):
            return
        self.settings, self.compiled, self.warning = settings, _compile(settings), None
        self._settings_token = token
        self.matches.clear()

    @staticmethod
    def _with_presets(settings, *, restore_missing=True):
        """Migrate the classic preset and remove presets retired from the product."""
        preset = classic_filter()
        old_opening_condition = 'abs(pf - py) > opening_gap'
        updated = []
        for rule in settings.filters:
            if rule.id in RETIRED_PRESET_IDS:
                continue
            if rule.id != preset.id:
                updated.append(rule)
                continue
            fourth = re.sub(r'\s+', '', rule.expressions[3]) if len(rule.expressions) > 3 else ''
            if fourth == 'abs(pf-py)>opening_gap' or re.fullmatch(r'\(?pf\)?!=\(?py\)?', fourth):
                expressions = list(rule.expressions)
                expressions[3] = OPENING_PRICE_CONDITION
                parameters = dict(rule.parameters)
                if not any(re.search(r'\bopening_gap\b', source) for source in expressions):
                    parameters.pop('opening_gap', None)
                description = rule.description.replace(old_opening_condition, expressions[3])
                description = description.replace(
                    'بازشدگی مثبت اول قیمت نسبت به دیروز',
                    'تفاوت اولین قیمت معامله با قیمت پایانی دیروز',
                ).replace(
                    'بازشدگی اول قیمت', 'تفاوت اولین قیمت معامله با قیمت پایانی دیروز',
                )
                rule = rule.model_copy(update={
                    'expressions': expressions, 'parameters': parameters, 'description': description,
                })
            if restore_missing and not rule.description:
                rule = rule.model_copy(update={'description': preset.description})
            updated.append(rule)
        if restore_missing and len(updated) < 20 and not any(
            rule.id == preset.id or normalize(rule.name) == normalize(preset.name) for rule in updated
        ):
            updated.insert(0, preset)
        if updated == settings.filters:
            return settings
        return settings.model_copy(update={'filters': updated})

    def _directory(self):
        directory = self.collector.store.instruments()
        for metric in (self.collector.report or {}).get('observations', []):
            key = str(metric['id'])
            directory[key] = {
                'id': key,
                'symbol': metric['symbol'],
                'name': metric.get('name') or '',
            }
        return directory

    def symbols(self, query):
        query = normalize(query)
        if not query:
            return []
        with self.lock:
            self.collector.refresh_published()
            if not self.collector.report:
                return []
            entries = self._directory().values()
        found = []
        for item in entries:
            symbol, name = normalize(item['symbol']), normalize(item['name'])
            if query in symbol or query in name or query == normalize(item['id']):
                rank = (
                    0
                    if query in (symbol, normalize(item['id']))
                    else 1
                    if symbol.startswith(query)
                    else 2
                )
                found.append((rank, symbol, item['id'], item))
        return [item for _, _, _, item in sorted(found)[:15]]

    def remember_holding_names(self):
        """Recover display names for older watchlists before rotating market data."""
        self._refresh_settings()
        if all(item.symbol and item.name for item in self.settings.holdings):
            return
        with self._settings_write():
            self._refresh_settings()
            directory = self._directory()
            holdings = []
            for item in self.settings.holdings:
                entry = directory.get(item.id, {})
                holdings.append(item.model_copy(update={
                    'symbol': item.symbol or entry.get('symbol', ''),
                    'name': item.name or entry.get('name', ''),
                }))
            if holdings != self.settings.holdings:
                settings = self.settings.model_copy(update={'holdings': holdings})
                self._persist(settings)
                self.settings = settings

    def save(self, settings):
        """Resolve selected symbols, then atomically persist the next settings revision."""
        settings = self._with_presets(settings, restore_missing=False)
        compiled = _compile(settings)
        with self.lock:
            self.collector.refresh_published()
            self._save_locked(settings, compiled)

    def _save_locked(self, settings, compiled):
        with self._settings_write():
            self._refresh_settings()
            if settings.revision != self.settings.revision:
                raise BourseYarRevisionConflict(
                    'تنظیمات تغییر کرده است؛ صفحه را تازه کنید و دوباره ذخیره کنید.'
                )
            directory = self._directory()
            previous = {item.id: item for item in self.settings.holdings}
            holdings = []
            seen = set()
            for item in settings.holdings:
                key = normalize(item.id)
                hits = [
                    entry['id']
                    for entry in directory.values()
                    if key in (normalize(entry['id']), normalize(entry['symbol']))
                ]
                if item.id in previous and not hits:
                    hits = [item.id]
                if len(hits) != 1:
                    raise ValueError('نماد را از فهرست سهام ثبت‌شده انتخاب کنید.')
                symbol_id = hits[0]
                if symbol_id in seen:
                    raise ValueError('هر نماد را فقط یک بار به فهرست اضافه کنید.')
                seen.add(symbol_id)
                entry = directory.get(symbol_id, {})
                existing = previous.get(symbol_id)
                holdings.append(item.model_copy(update={
                    'id': symbol_id,
                    'symbol': entry.get('symbol') or (existing.symbol if existing else ''),
                    'name': entry.get('name') or (existing.name if existing else ''),
                    'note': existing.note if existing else '',
                }))
            groups = {h.id:settings.groups[h.id] for h in holdings if h.id in settings.groups}
            saved = settings.model_copy(update={'holdings': holdings, 'groups':groups,
                                                'revision': settings.revision + 1})
            self._persist(saved)
            self.settings, self.compiled, self.warning = saved, compiled, None
            self.matches.clear()

    def _capture(self, report):
        poll_id = report.get('poll_id')
        stamp = report.get('received_at')
        if (poll_id, stamp) != (self.capture_id, self.capture_stamp):
            raw = self.collector.store.formula_snapshot(poll_id) if poll_id is not None else []
            self.market = _market_entries(raw, report.get('observations', []))
            self.capture_id = poll_id
            self.capture_stamp = stamp
            self.matches.clear()

    def _matching_rules(self, fields, *, quote_fresh):
        if self.settings.min_scan_volume and (fields.get('interval_volume') or 0) < self.settings.min_scan_volume:
            return
        values = {name: expression_value(value) for name, value in fields.items()}
        for rule in self.settings.filters:
            if not rule.enabled:
                continue
            nodes, parameters, requires_fresh_quote, _ = self.compiled[rule.id]
            if nodes and (quote_fresh or not requires_fresh_quote):
                rule_values = {**values, **parameters}
                outcomes = (evaluate(node, rule_values) for node in nodes)
                if combine_conditions(outcomes, rule.mode == 'all') is True:
                    yield rule

    def _matched_filters(self, key, fields, *, quote_fresh):
        """Cache formula matches for each freshness state of the capture."""
        cache_key = (key, quote_fresh)
        if cache_key not in self.matches:
            self.matches[cache_key] = [
                rule.name for rule in self._matching_rules(fields, quote_fresh=quote_fresh)
            ]
        return self.matches[cache_key]

    def _record_activity(self, db, report, raw_rows, now):
        captured = _timestamp(report.get('received_at'))
        if not _capture_is_fresh(captured, now):
            return
        day = now.date().isoformat()
        capture_id, revision = report['poll_id'], self.settings.revision
        previous = self.activity.previous(db, day, capture_id, revision)
        if previous is None:
            return
        market = self.market if raw_rows is None else _market_entries(raw_rows, report['observations'])
        definitions = {}
        for rule in self.settings.filters:
            if rule.enabled:
                snapshot = {
                    'filter_name': rule.name,
                    'mode': rule.mode,
                    'conditions': [source for index, source in enumerate(rule.expressions)
                                   if index not in rule.disabled_conditions],
                    'parameters': rule.parameters,
                }
                signature = sha256(orjson.dumps(snapshot, option=orjson.OPT_SORT_KEYS)).hexdigest()
                names = self.compiled[rule.id][3]
                if rule.id == CLASSIC_FILTER_ID:
                    names = tuple(dict.fromkeys((*CLASSIC_MATCH_LABELS, *names)))
                definitions[rule.id] = (signature, {**snapshot, 'filter_id': rule.id, 'log_fields': names})
        active, arrivals = {}, []
        owned = {holding.id for holding in self.settings.holdings if holding.kind == 'owned'}
        wall = _wall_seconds(now)
        for key, (row, fields, _, _) in market.items():
            age = _quote_age(row, fields, wall)
            if age is None:
                continue
            arrived = []
            for rule in self._matching_rules(fields, quote_fresh=age <= FRESH_SECONDS):
                signature, snapshot = definitions[rule.id]
                symbol_state = active.setdefault(key, {})
                symbol_state[rule.id] = signature
                if key in owned and rule.id == DECLINING_STOCKS_FILTER_ID:
                    # Remember an owned match until it exits the rule or the position ends.
                    symbol_state['owned_decline'] = previous.get(key, {}).get('owned_decline') or (
                        f'declining:{day}:{key}:{capture_id}:{revision}'
                    )
                if previous.get(key, {}).get(rule.id) != signature:
                    arrived.append(snapshot)
            if arrived:
                entry = {
                    'id': key, 'symbol': row['symbol'], 'name': row['name'],
                    'price': row['last_price'], 'matched_at': now.isoformat(), 'filters': arrived,
                    'source_time': ':'.join(part.zfill(2) for part in row['source_time'].split(':')),
                    'match_values': {name: fields[name] for rule in arrived for name in rule['log_fields']
                                     if name in fields},
                }
                if key in owned:
                    decline = next((rule['filter_name'] for rule in arrived
                                    if rule['filter_id'] == DECLINING_STOCKS_FILTER_ID), None)
                    if decline:
                        entry['owned_declining_filter'] = decline
                arrivals.append(entry)
        self.activity.record(db, day, capture_id, revision, now, active, arrivals)

    def record_capture(self, rows, started_at, received_at, request_seconds, settings, scan_config):
        """Commit quotes and filter activity together using one settings revision."""
        with self.lock:
            def capture_activity(db, report, raw_rows, stamp):
                if not self.collector.managed:
                    self._refresh_settings()
                    self._record_activity(db, report, raw_rows, stamp)
                owned_ids = {holding.id for holding in self.settings.holdings if holding.kind == 'owned'}
                bars = []
                for raw in raw_rows:
                    symbol_id = str(raw['id'])
                    if self.collector.managed or symbol_id in owned_ids:
                        bar = daily_bar(raw, stamp)
                        if bar:
                            bars.append({'id': symbol_id, **bar})
                self.collector.store.save_owned_bars(db, bars)
                now = self.collector.now().astimezone(TEHRAN)
                if now.date() != stamp.date() or not OPEN <= now.time() < CLOSE:
                    raise HTTPException(409, 'جلسهٔ دریافت داده پایان یافته است.')

            self.collector.report, self.collector.states = self.collector.store.record(
                rows, started_at, received_at, request_seconds, self.collector.states,
                settings, scan_config, on_capture=capture_activity,
            )

    def _sync_activity(self, report, now):
        """Apply a new settings revision to the still-fresh published capture."""
        if _capture_is_fresh(_timestamp(report.get('received_at')), now):
            self._capture(report)
            with closing(self.collector.store.connect()) as db, db:
                if self.collector.shared_settings:
                    if self.activity.previous(db, now.date().isoformat(), report['poll_id'],
                                              self.settings.revision) is None:
                        return
                    db.execute('BEGIN IMMEDIATE')
                self._record_activity(db, report, None, now)

    def _drop_alerts(self, report, now, holdings, *, include_event_id=False, include_details=False):
        if not holdings or not _capture_is_fresh(_timestamp(report.get('received_at')), now):
            return []
        self._capture(report)
        wall = _wall_seconds(now)
        day = now.date()
        declining = next((rule.name for rule in self.settings.filters
                          if rule.enabled and rule.id == DECLINING_STOCKS_FILTER_ID), None)
        owned_declines = {}
        if declining and any(item.kind == 'owned' and item.id in holdings for item in self.settings.holdings):
            owned_declines = self.activity.owned_declines(day.isoformat(), report['poll_id'], self.settings.revision)
        alerts = []
        for key in holdings:
            if key not in self.market:
                continue
            row, fields, interval, window = self.market[key]
            drop = _drop_move(interval, window, self.settings.drop_pct)
            age = _quote_age(row, fields, wall) if drop else None
            if age is None or age > FRESH_SECONDS:
                drop = None
            decline_id = owned_declines.get(key)
            if not (drop or decline_id):
                continue
            alert = {'id': key, 'symbol': row['symbol'], 'change_pct': drop[0] if drop else None}
            basis = ('interval' if drop is interval else 'window') if drop else 'filter'
            if include_event_id:
                alert['event_id'] = _drop_event_id(row, day, basis) if drop else decline_id
            if decline_id:
                alert.update(filter_name=declining, filter_event_id=decline_id)
            if include_details:
                alert.update(basis=basis, direction='down', window_seconds=drop[1] if drop else None,
                             fall_at=row['source_time'], received_at=report.get('received_at'))
            alerts.append(alert)
        return alerts

    def _refresh_filter_activity(self):
        self.collector.refresh_published()
        self._refresh_settings()
        now = self.collector.now().astimezone(TEHRAN)
        report = self.collector.report or {}
        self._sync_activity(report, now)
        return now, report

    def notifications(self):
        with self.lock:
            now, report = self._refresh_filter_activity()
            batches = self.activity.alert_batches(now) if OPEN <= now.time() < CLOSE else []
            fresh = _capture_is_fresh(_timestamp(report.get('received_at')), now)
            if not (fresh or batches):
                return {'filter_activity': None, 'alerts': []}
            activity = self.activity.preview(now)
            return {
                'filter_activity': {**{key: activity[key] for key in ('live', 'live_count', 'live_id')},
                                    'alert_batches': batches},
                'alerts': self._drop_alerts(
                    report, now, [item.id for item in self.settings.holdings], include_event_id=True,
                ),
            }

    def filter_history(self):
        with self.lock:
            now, report = self._refresh_filter_activity()
            day = now.date().isoformat()
            return {
                'date': day,
                'items': self.activity.history(day) if OPEN <= now.time() < PURGE else [],
                'alerts': self._drop_alerts(report, now, [item.id for item in self.settings.holdings]),
            }

    def filter_match_log(self, filter_id=None):
        with self.lock:
            now, report = self._refresh_filter_activity()
            day = now.date().isoformat()
            filters = {rule.id: rule for rule in self.settings.filters}
            rule = filters.get(filter_id or CLASSIC_FILTER_ID) or next(iter(filters.values()), None)
            selection = {'id': rule.id, 'name': rule.name} if rule else None
            items, fields = [], ()
            if rule:
                include_parameters = filter_id is not None
                if OPEN <= now.time() < PURGE:
                    items = self.activity.match_log(day, rule.id, include_parameters=include_parameters)
                names = (name for name in self.compiled[rule.id][3]
                         if include_parameters or name not in rule.parameters)
                prefix = tuple(CLASSIC_MATCH_LABELS) if rule.id == CLASSIC_FILTER_ID else ()
                fields = dict.fromkeys((*prefix, *names,
                                        *(name for item in items for name in item['values'])))
            return {
                'date': day,
                'filters': [{'id': rule.id, 'name': rule.name} for rule in filters.values()],
                'filter': selection,
                'columns': [{'field': field, 'label': MATCH_LOG_LABELS.get(field, 'پارامتر')} for field in fields],
                'items': items,
                'alerts': self._drop_alerts(report, now, [item.id for item in self.settings.holdings]),
            }

    def owned_stocks(self):
        with self.lock:
            now, report = self._refresh_filter_activity()
            owned = {holding.id: holding for holding in self.settings.holdings if holding.kind == 'owned'}
            prices = {str(row['id']): row for row in report.get('observations', []) if str(row['id']) in owned}
            items = []
            for key, holding in owned.items():
                price = prices.get(key, {})
                last_price = number(price, 'last_price')
                change_pct = number(price, 'daily_change_pct')
                if change_pct is None:
                    change_pct = percentage(last_price, number(price, 'previous_close'))
                items.append({
                    'id': key, 'symbol': price.get('symbol') or holding.symbol or key,
                    'name': price.get('name') or holding.name,
                    'last_price': last_price, 'change_pct': change_pct,
                })
            return {
                'received_at': report.get('received_at'), 'revision': self.settings.revision,
                'items': items,
                'alerts': self._drop_alerts(report, now, owned),
            }

    def owned_stock(self, symbol_id):
        with self.lock:
            self.collector.refresh_published()
            self._refresh_settings()
            holding = next((item for item in self.settings.holdings
                            if item.id == symbol_id and item.kind == 'owned'), None)
            if holding is None:
                raise HTTPException(404, 'این نماد در فهرست سهم‌های خریداری‌شده نیست.')
            report = self.collector.report or {}
            poll_id, stamp = report.get('poll_id'), report.get('received_at')
            owned_ids = frozenset(item.id for item in self.settings.holdings if item.kind == 'owned')
            snapshot_key = (poll_id, stamp, owned_ids)
            if snapshot_key != self.owned_snapshot_key:
                rows = self.collector.store.formula_snapshot(poll_id) if poll_id is not None else []
                self.owned_snapshot = {str(row['id']): row for row in rows if str(row['id']) in owned_ids}
                self.owned_snapshot_key = snapshot_key
            raw = self.owned_snapshot.get(symbol_id, {})
            today = self.collector.now().astimezone(TEHRAN).date()
            cutoff = today - timedelta(days=HISTORY_DAYS - 1)
            history = self.collector.store.owned_history(symbol_id, cutoff.isoformat())
            intraday = []
            captured = _timestamp(stamp)
            if raw and captured and captured.date() == today and poll_id is not None:
                day = today.isoformat()
                intraday = self.collector.store.owned_intraday(symbol_id, day, poll_id)
                current = daily_bar(raw, captured)
                if current and (not history or history[-1]['day'] != day):
                    current.pop('source_second')
                    history.append(current)
            return {
                'id': symbol_id, 'symbol': raw.get('l18') or holding.symbol or symbol_id,
                'name': raw.get('l30') or holding.name, 'note': holding.note, 'received_at': stamp if raw else None,
                'quote': quote_details(raw) if raw else None, 'intraday': intraday, 'history': history,
                'date': today.isoformat(),
            }

    def save_owned_note(self, symbol_id, note):
        with self.lock, self._settings_write():
            self._refresh_settings()
            holdings = list(self.settings.holdings)
            for index, item in enumerate(holdings):
                if item.id == symbol_id and item.kind == 'owned':
                    holdings[index] = item.model_copy(update={'note': note})
                    settings = self.settings.model_copy(update={
                        'holdings': holdings, 'revision': self.settings.revision + 1,
                    })
                    self._persist(settings)
                    self.settings = settings
                    return {'note': note}
        raise HTTPException(404, 'این نماد در فهرست سهم‌های خریداری‌شده نیست.')

    def _history(self, captured, report):
        ids = tuple(item.id for item in self.settings.holdings)
        key = (self.capture_id, self.capture_stamp, ids)
        if key != self.history_key:
            self.history = {}
            moves = report.get('watch_moves')
            if moves is not None:
                self.history = {symbol: moves[symbol] for symbol in ids if symbol in moves}
            elif captured and self.capture_id is not None and ids:
                self.history = {
                    symbol: _last_moves(quotes)
                    for symbol, quotes in self.collector.store.watch_quotes(
                        ids,
                        captured.date().isoformat(),
                        self.capture_id,
                    )
                }
            self.history_key = key

    def result(self):
        """Recheck wall-clock freshness before producing any directional or alert card."""
        with self.lock:
            self.collector.refresh_published()
            self.collector.refresh_collection_interval()
            self._refresh_settings()
            report = self.collector.report or {}
            self._capture(report)
            captured = _timestamp(report.get('received_at'))
            self._history(captured, report)
            now = self.collector.now().astimezone(TEHRAN)
            market_open = OPEN <= now.time() < CLOSE
            fresh = _capture_is_fresh(captured, now)
            self._sync_activity(report, now)
            wall = _wall_seconds(now)
            growth, falling, recommendations, filter_matches = [], [], [], []
            current = {}
            tracked = {item.id: item.kind for item in self.settings.holdings}
            for key, (base, fields, interval, window) in self.market.items():
                row = {**base, 'filters': []}
                age = _quote_age(row, fields, wall) if fresh else None
                usable = age is not None and age <= FRESH_SECONDS
                row['fresh'] = usable
                matches = self._matched_filters(key, fields, quote_fresh=usable) if age is not None else []
                row['filters'] = matches
                if key in tracked:
                    row.update(
                        kind=tracked[key], **self.history.get(key, {'rise_at': None, 'fall_at': None})
                    )
                if usable:
                    change = row['change_pct']
                    if change is not None:
                        row['direction'] = 'up' if change > 0 else 'down' if change < 0 else 'flat'
                        if change > 0:
                            growth.append(row)
                            if row['filters']:
                                recommendations.append(row)
                        elif change < 0:
                            falling.append(row)
                if matches:
                    filter_matches.append(row if usable else {
                        **row, 'filters': matches, 'change_pct': None, 'window_seconds': None,
                    })
                current[key] = row
            directory = self._directory() if any(key not in current for key in tracked) else {}
            holdings = []
            for item in self.settings.holdings:
                entry = directory.get(item.id, {})
                holdings.append(
                    current.get(item.id)
                    or {
                        'id': item.id,
                        'symbol': entry.get('symbol') or item.symbol or item.id,
                        'name': entry.get('name') or item.name,
                        'kind': item.kind,
                        'last_price': None,
                        'daily_pct': None,
                        'change_pct': None,
                        'source_time': None,
                        'direction': 'unknown',
                        'filters': [],
                        'fresh': False,
                        'window_seconds': None,
                        **self.history.get(item.id, {'rise_at': None, 'fall_at': None}),
                    }
                )
            growth.sort(key=lambda row: (-row['change_pct'], row['symbol'], row['id']))
            falling.sort(key=lambda row: (row['change_pct'], row['symbol'], row['id']))
            recommendations.sort(key=lambda row: (-row['change_pct'], row['symbol'], row['id']))
            filter_matches.sort(key=lambda row: (row['symbol'], row['id']))
            alerts = [{**current[item['id']], **item} for item in self._drop_alerts(
                report, now, tracked, include_event_id=True, include_details=True,
            )]
            alerts.sort(key=lambda row: (row['change_pct'] is None, row['change_pct'] or 0, row['symbol'], row['id']))
            usage = self.collector.budget.status()
            return {
                'settings': self.settings.model_dump(),
                'new_filter_template': classic_filter().model_dump(),
                'filter_presets': [declining_stocks_filter().model_dump()],
                'collection_interval_seconds': self.collector.collection_interval.interval_seconds,
                'settings_warning': self.warning,
                'poll_id': report.get('poll_id'),
                'received_at': report.get('received_at'),
                'market_open': market_open,
                'fresh': fresh,
                'growth': growth,
                'falling': falling,
                'recommendations': recommendations,
                'filter_matches': filter_matches,
                'alerts': alerts,
                'holdings': holdings,
                'filter_activity': {**self.activity.preview(now),
                                    'alert_batches': self.activity.alert_batches(now) if market_open else []},
                'usage': {
                    'used_this_session': usage.get('used_this_session', 0),
                    'session_target': usage.get('session_target', 0),
                    'remaining': usage.get('session_remaining', 0),
                },
            }
