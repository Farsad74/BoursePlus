"""Session collector, worker lifecycle and capture coordination.

The collector owns mutable session state. Routes only validate and delegate.
"""

import json
import logging
import queue
import sqlite3
import threading
from contextlib import asynccontextmanager, closing, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from time import perf_counter
from fastapi import HTTPException
from app.core.config import capture_storage_limit
from app.core.responses import FastJSONResponse
from app.schemas.settings import CollectionInterval, FetchSettings, ScanSettings
from app.repositories.collection_control import CollectionControl
from app.repositories.capture_store import CaptureStorageFull, CaptureStore
from app.repositories.request_budget import RequestBudget, BudgetBlocked
from app.repositories.key_budget_pool import KeyBudgetPool
from app.services.bourseyar import BourseYarWorkspace
from app.services.owned_stocks import HISTORY_DAYS
from app.services.market_session import REQUEST_INTERVAL, session_status, pacing_seconds
from app.domain.market_monitor import TEHRAN, Settings, decode_json, validate_payload, write_json
from app.domain.event_scanner import ScanConfig
from app.integrations.brsapi import BrsApiClient, ApiAccessError, load_credentials


STORAGE_LIMIT_MESSAGE = 'فضای تعیین‌شده برای دادهٔ بازار پر شده است؛ آخرین دریافت موفق حفظ شد.'


class Collector:
    def __init__(self, root, client_factory=None, clock=None, *, read_only=False, shared_settings=False, managed=False):
        self.managed = managed
        self.jobs = queue.Queue(maxsize=3)
        self.client_factory = client_factory
        self.read_only = read_only
        self.shared_settings = shared_settings or read_only or managed
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.now = clock or (lambda: datetime.now(TEHRAN))
        self.credentials = load_credentials() if self.client_factory is None else {}
        self.budget = self._create_budget(self.credentials)
        self.store = CaptureStore(self.root / 'captures.sqlite3', max_bytes=capture_storage_limit())
        self.report = None
        self.states = {}
        self.workspace = BourseYarWorkspace(self)
        self.fetch_lock = threading.Lock()
        self.wake = threading.Event()
        self.interval_lock = threading.Lock()
        self.interval_path = self.root / 'collection_interval.json'
        try:
            self.collection_interval = CollectionInterval.model_validate_json(self.interval_path.read_bytes())
        except (OSError, ValueError):
            self.collection_interval = CollectionInterval(interval_seconds=REQUEST_INTERVAL)
        self.upstream = None
        self.worker = None
        self.status = {
            'last_error': None,
            'last_attempt_at': None,
            'next_attempt_at': None,
            'interval_seconds': None,
        }
        self.config_path = self.root / 'monitor_settings.json'
        try:
            self.worker_settings = FetchSettings(
                **json.loads(self.config_path.read_text(encoding='utf-8'))
            )
        except (OSError, ValueError):
            self.worker_settings = FetchSettings(automatic=True)
        self.scanner_path = self.root / 'scanner_settings.json'
        try:
            self.scanner_settings = ScanSettings.model_validate_json(
                self.scanner_path.read_text(encoding='utf-8')
            )
        except (OSError, ValueError):
            self.scanner_settings = ScanSettings()
        if self.managed:
            self.control = CollectionControl(self.root,self.collection_interval.interval_seconds)
            self.refresh_collection_interval()
        self._retention_phase = None
        if not self.read_only:
            self.purge_expired()

    def enabled(self):
        return not self.managed or bool(self.control.read()[0])

    def set_enabled(self, enabled):
        self.control.switch(enabled)
        self.wake.set()

    def _create_budget(self, credentials):
        """Apply the same clock and session policy at startup and key reload."""
        path = self.root / 'request_usage.sqlite3'
        clock = lambda: self.now().timestamp()
        budget = (
            KeyBudgetPool(path, credentials, clock=clock)
            if credentials
            else RequestBudget(path, clock=clock)
        )
        budget.session_policy = lambda: session_status(self.now())
        return budget

    @contextmanager
    def settings_write(self):
        """Serialize settings updates when web and collector are separate processes."""
        if self.shared_settings:
            self.store.check_write_space()
            with closing(self.store.connect()) as db, db:
                db.execute('BEGIN IMMEDIATE')
                yield
        else:
            yield

    def refresh_collection_interval(self):
        if self.shared_settings:
            with self.interval_lock:
                self._read_collection_interval()

    def _read_collection_interval(self):
        if self.managed:
            self.collection_interval = CollectionInterval(interval_seconds=self.control.read()[1])
            return
        try:
            self.collection_interval = CollectionInterval.model_validate_json(self.interval_path.read_bytes())
        except (OSError, ValueError):
            pass

    def set_collection_interval(self, interval):
        if self.managed:
            with self.interval_lock:
                self.control.interval(interval.interval_seconds)
                self.collection_interval = interval
                self.wake.set()
            return
        with self.interval_lock, self.settings_write():
            if self.shared_settings:
                self._read_collection_interval()
            if interval != self.collection_interval:
                write_json(self.interval_path, interval.model_dump())
                self.collection_interval = interval
                self.wake.set()

    def purge_expired(self):
        """Apply the Tehran retention window to persisted and published data."""
        with self.workspace.lock:
            session = session_status(self.now())
            phase = (session['date'], session['retaining_data'])
            if phase == self._retention_phase:
                return
            day = session['date'] if session['retaining_data'] else None
            if not self.read_only or self.store.has_expired_captures(day):
                if not self.managed:
                    self.workspace.remember_holding_names()
                cutoff = self.now().astimezone(TEHRAN).date() - timedelta(days=HISTORY_DAYS - 1)
                self.store.retain_session(day, owned_cutoff=cutoff.isoformat())
            if not self.read_only:
                self.states = self.store.load_states() if day else {}
            self.report = self.store.latest(day) if day else None
            self.workspace.clear_capture()
            self._retention_phase = phase

    def refresh_published(self):
        """Read the latest committed market data when serving without a local worker."""
        if not self.read_only:
            if not self.managed:
                self.purge_expired()
            return
        session = session_status(self.now())
        if not session['retaining_data']:
            self.report = None
            self.workspace.clear_capture()
            return
        day = session['date']
        report = self.report or {}
        identity = (report.get('poll_id'), report.get('received_at')) if report else None
        if self.store.latest_identity(day) != identity:
            self.report = self.store.latest(day)

    @asynccontextmanager
    async def lifespan(self, application):
        """Start the local collector unless a separate process owns collection."""
        if self.read_only:
            yield
            return
        stop = threading.Event()

        def evaluate():
            from app.services.personal import process_activity
            while not stop.is_set() or not self.jobs.empty():
                try:
                    job = self.jobs.get(timeout=.5)
                except queue.Empty:
                    continue
                try:
                    process_activity(self,*job)
                except Exception:
                    logging.exception('Profile evaluation unavailable')
                finally:
                    self.jobs.task_done()

        if self.managed:
            evaluator = threading.Thread(target=evaluate, name='personal-filters', daemon=True)
            evaluator.start()

        def loop():
            last_started = None
            retry_until = 0.0
            while not stop.is_set():
                self.wake.clear()
                if stop.is_set():
                    break
                try:
                    self.purge_expired()
                    self.refresh_credentials()
                    self.refresh_collection_interval()
                    allowed = self.enabled()
                    usage = self.budget.status()
                    session = session_status(self.now())
                    has_capture_space = not session['active'] or self.store.has_capture_space()
                except (OSError, sqlite3.Error):
                    self.status['last_error'] = 'ذخیره‌سازی بازار موقتاً در دسترس نیست.'
                    self.wake.wait(30)
                    continue
                target = self.collection_interval.interval_seconds
                interval = pacing_seconds(usage, target_interval=target)
                self.status['interval_seconds'] = interval
                delay = 30.0
                if not session['active']:
                    until_open = (
                        datetime.fromisoformat(session['next_open']) - self.now()
                    ).total_seconds()
                    if until_open > 0:
                        delay = min(30, max(0.025, until_open))
                if allowed and session['active'] and interval is not None and has_capture_space:
                    current = perf_counter()
                    cadence_wait = last_started + target - current if last_started is not None else 0
                    delay = max(cadence_wait, retry_until - current, 0)
                    if usage.get('blocked_by_provider') or usage.get('retry_after_ms', 0) > 0:
                        delay = max(delay, min(60, usage.get('retry_after_ms', 0) / 1000 + 0.03), 0.1)
                    if delay == 0:
                        last_started = perf_counter()
                        try:
                            self.fetch(self.worker_settings.model_copy(update={'automatic': True}))
                            self.status['last_error'] = None
                            delay = 0.025
                        except HTTPException as exc:
                            self.status['last_error'] = str(exc.detail)
                            delay = 30 if exc.status_code == 503 else max(5, min(60, usage.get('retry_after', 5)))
                        except Exception:
                            self.status['last_error'] = 'خطای ثبت داده؛ آخرین دریافت موفق حفظ شد.'
                            delay = 10
                        retry_until = perf_counter() + delay
                        continue
                    # Recheck the exchange session and provider periodically while waiting.
                    delay = min(delay, 60)
                if session['retaining_data']:
                    boundary = session['close'] if session['active'] else session['purge_at']
                    until_boundary = (datetime.fromisoformat(boundary) - self.now()).total_seconds()
                    delay = min(delay, max(0.001, until_boundary))
                self.status['next_attempt_at'] = (self.now() + timedelta(seconds=delay)).isoformat()
                self.wake.wait(min(delay, 1) if self.shared_settings and session['active'] else delay)

        worker = threading.Thread(target=loop, name='session-collector', daemon=True)
        self.worker = worker
        worker.start()
        try:
            yield
        finally:
            stop.set()
            self.wake.set()
            worker.join(timeout=27)
            if self.managed:
                evaluator.join(timeout=3)
            if self.upstream is not None and (not worker.is_alive()):
                self.upstream.close()

    def refresh_credentials(self):
        """Reload credentials between requests without resetting persisted usage."""
        if self.client_factory is not None:
            return
        credentials = load_credentials()
        if credentials == self.credentials or not self.fetch_lock.acquire(blocking=False):
            return
        try:
            budget = self._create_budget(credentials)
            if self.upstream is not None:
                self.upstream.close()
            self.credentials, self.budget, self.upstream = credentials, budget, None
        except ValueError:
            self.status['last_error'] = (
                f'بیش از {KeyBudgetPool.MAX_KEYS} کلید یکتا تنظیم شده است؛ تنظیمات کلیدها را بررسی کنید.'
            )
        finally:
            self.fetch_lock.release()

    def collection_status(self):
        """Explain the highest-priority reason collection is running or waiting."""
        session = session_status(self.now())
        usage = self.budget.status()
        target = self.collection_interval.interval_seconds
        missing = self.client_factory is None and not self.credentials
        if missing:
            state = 'missing_keys'
        elif usage['budget_mode'] == 'paused':
            state = 'paused'
        elif not session['active']:
            state = 'waiting_market'
        elif usage.get('session_remaining') == 0:
            state = 'session_complete'
        elif usage.get('blocked_by_provider'):
            state = 'provider_wait'
        elif not self.store.has_capture_space():
            state = 'storage_limit'
        elif not usage['configured']:
            state = 'needs_budget'
        elif not usage['remaining']:
            state = 'quota_exhausted'
        elif self.fetch_lock.locked():
            state = 'fetching'
        elif self.status['last_error']:
            state = 'retrying'
        else:
            state = 'collecting'
        return {
            **session,
            **self.status,
            'run_state': state,
            'worker_alive': bool(self.worker and self.worker.is_alive()),
            'credentials_configured': not missing,
            'history': {'state': 'daily_only'},
            'pacing_seconds': pacing_seconds(usage, target_interval=target),
            'target_interval_seconds': target,
            'request_target': usage.get('session_target', 0),
            'mode': 'fixed_interval',
            'export_policy': 'no_archive',
            'database': 'SQLite WAL',
            'key_policy': (
                f'{KeyBudgetPool.PRIMARY_CAPACITY}_primary_{KeyBudgetPool.KEY_CAPACITY}_per_backup'
                f'_max_{KeyBudgetPool.MAX_KEYS}_shared_throttle'
            ),
        }

    def fetch(self, settings: FetchSettings = FetchSettings()):
        """Publish a new report only after its complete capture transaction succeeds."""
        if self.read_only:
            raise HTTPException(503, 'دریافت داده در پردازش جداگانه انجام می‌شود.')
        if not self.enabled():
            raise HTTPException(409, "دریافت بازار متوقف است.")
        if not self.fetch_lock.acquire(blocking=False):
            raise HTTPException(409, 'یک دریافت در حال اجراست.')
        try:
            self.purge_expired()
            if not session_status(self.now())['active']:
                raise HTTPException(
                    409, 'دریافت API فقط از ۰۹:۰۰ تا قبل از ۱۲:۳۰ به وقت تهران فعال است.'
                )
            self.store.check_write_space()
            started_at = self.now()
            self.status['last_attempt_at'] = started_at.isoformat(timespec='microseconds')
            started = perf_counter()
            if self.upstream is None:
                try:
                    self.upstream = (
                        self.client_factory()
                        if self.client_factory
                        else BrsApiClient(budget=self.budget, credentials=self.credentials)
                    )
                except ValueError:
                    raise HTTPException(503, 'تنظیمات کلید و URL را در .env بررسی کنید.') from None
            if not self.store.has_capture_space():
                raise CaptureStorageFull
            try:
                if self.managed and not self.control.claim(started_at.timestamp()):
                    raise HTTPException(409, 'دریافت متوقف است یا هنوز زمان درخواست بعدی نرسیده است.')
                data = self.upstream.fetch(manual=False)
            except BudgetBlocked as exc:
                raise HTTPException(
                    428 if exc.needs_configuration else 429,
                    str(exc),
                    headers={'Retry-After': str(exc.retry_after)},
                ) from None
            except ApiAccessError as exc:
                raise HTTPException(
                    exc.status_code,
                    f'دسترسی سرویس رد شد (HTTP {exc.status_code})؛ وضعیت کلید و پلن را بررسی کنید.',
                ) from None
            except RuntimeError:
                raise HTTPException(
                    502, 'دریافت از سرویس ناموفق بود؛ پس از مکث تلاش می‌شود.'
                ) from None
            received_at = self.now()
            if not session_status(received_at)['active']:
                self.purge_expired()
                raise HTTPException(409, 'جلسهٔ دریافت داده پایان یافته است.')
            request_seconds = perf_counter() - started
            try:
                rows = decode_json(data)
                validate_payload(rows)
                self.workspace.record_capture(
                    rows,
                    started_at,
                    received_at,
                    request_seconds,
                    Settings(**settings.model_dump(exclude={'automatic'})),
                    ScanConfig(**self.scanner_settings.model_dump()),
                )
            except (ValueError, UnicodeDecodeError):
                raise HTTPException(
                    502, 'پاسخ معتبر شامل سهام بورس و فرابورس دریافت نشد؛ گزارش قبلی حفظ شد.'
                ) from None
            if self.managed:
                try:
                    self.jobs.put_nowait((self.report,rows,received_at.astimezone(TEHRAN)))
                except queue.Full:
                    logging.warning('Filter queue full, skipped capture %s', self.report.get('poll_id'))
            self.status['last_error'] = None
            return FastJSONResponse(
                {
                    'report': self.report,
                    'usage': self.budget.status(),
                    'collection': self.collection_status(),
                }
            )
        except CaptureStorageFull:
            raise HTTPException(507, STORAGE_LIMIT_MESSAGE) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(
                503, 'ثبت داده‌های بازار موقتاً ممکن نیست؛ آخرین دریافت موفق حفظ شده است.',
                headers={'Retry-After': '30'},
            ) from None
        finally:
            self.fetch_lock.release()
