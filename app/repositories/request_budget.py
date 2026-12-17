"""Durable, shared request reservations; no credentials are stored here."""

import math
import sqlite3
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path
from app.core.config import data_directory


class BudgetBlocked(RuntimeError):
    """Report a local reservation stop without exposing credentials."""
    def __init__(self, message, retry_after=0, needs_configuration=False):
        super().__init__(message)
        self.retry_after = max(0, math.ceil(retry_after))
        self.needs_configuration = needs_configuration


class RequestBudget:
    # Official default: >=300ms between starts AND <=300 starts per rolling 5min.
    """Persist request starts and enforce shared rolling-window limits."""
    MIN_INTERVAL = 0.3
    WINDOW_LIMIT = 300

    def __init__(self, path=None, clock=time.time):
        self.path = Path(path or data_directory() / 'request_usage.sqlite3')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.clock = clock
        self.session_policy = None
        with closing(self._connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS budget_settings (
                    id INTEGER PRIMARY KEY CHECK(id=1), daily_budget INTEGER NOT NULL,
                    blocked_until REAL NOT NULL DEFAULT 0
                );
                INSERT OR IGNORE INTO budget_settings(id,daily_budget,blocked_until) VALUES (1,0,0);
                CREATE TABLE IF NOT EXISTS request_attempts (
                    id INTEGER PRIMARY KEY, started_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS attempts_time ON request_attempts(started_at);
            """)
            columns={row[1] for row in db.execute('PRAGMA table_info(budget_settings)')}
            if 'budget_configured' not in columns:
                db.execute('ALTER TABLE budget_settings ADD COLUMN budget_configured INTEGER NOT NULL DEFAULT 0')
                db.execute('UPDATE budget_settings SET budget_configured=1 WHERE daily_budget>0')

    def _connect(self):
        return sqlite3.connect(self.path, timeout=5)

    def _session_status(self, db, status):
        """Apply the configured session window and attempt ceiling."""
        if self.session_policy is not None:
            session = self.session_policy()
            start, end = (datetime.fromisoformat(session[name]).timestamp() for name in ('open', 'close'))
            used = db.execute('SELECT COUNT(*) FROM request_attempts WHERE started_at>=? AND started_at<?', (start, end)).fetchone()[0]
            target = session['request_target']
            remaining = max(0, target - used)
            status.update(session_target=target, used_this_session=used,
                          session_remaining=remaining, session_active=session['active'])
            status['automatic_allowed'] = status['automatic_allowed'] and session['active'] and remaining > 0
        return status

    def _check_session(self, status):
        """Reject reservations outside the session or after its ceiling."""
        if status.get('session_active') is False:
            raise BudgetBlocked('دریافت API فقط از ۰۹:۰۰ تا قبل از ۱۲:۳۰ به وقت تهران فعال است.')
        if status.get('session_remaining') == 0:
            raise BudgetBlocked(f"سقف {status.get('session_target', 0)} درخواست این جلسه تکمیل شده است؛ دریافت تا جلسهٔ بعد متوقف شد.")

    def configure(self, daily_budget):
        """Persist an explicit budget, including a deliberate zero pause."""
        if isinstance(daily_budget, bool) or not isinstance(daily_budget, int) or not 0 <= daily_budget <= 100_000:
            raise ValueError("Budget must be an integer between 0 and 100000.")
        with closing(self._connect()) as db, db:
            db.execute("UPDATE budget_settings SET daily_budget=?,budget_configured=1 WHERE id=1", (daily_budget,))
        return self.status()

    def _status(self, db, now):
        budget, blocked_until, configured = db.execute("SELECT daily_budget,blocked_until,budget_configured FROM budget_settings WHERE id=1").fetchone()
        day = [r[0] for r in db.execute("SELECT started_at FROM request_attempts WHERE started_at>? ORDER BY started_at", (now-86400,))]
        window = [t for t in day if t > now-300]
        last = db.execute("SELECT MAX(started_at) FROM request_attempts").fetchone()[0]
        waits = [0, blocked_until-now]
        if last is not None:
            waits.append(last+self.MIN_INTERVAL-now)
        if len(window) >= self.WINDOW_LIMIT:
            waits.append(window[-self.WINDOW_LIMIT]+300-now)
        if budget and len(day) >= budget:
            waits.append(day[-budget]+86400-now)
        wait_ms = max(0, math.ceil(max(waits)*1000))
        wait = math.ceil(wait_ms/1000)
        mode='limited' if budget>0 else 'paused' if configured else 'unconfigured'
        return self._session_status(db, {"daily_budget": budget, "used_last_24h": len(day), "remaining": max(0,budget-len(day)) if configured else None,
                "used_last_5min": len(window), "window_limit": self.WINDOW_LIMIT,
                "min_interval_seconds": self.MIN_INTERVAL, "retry_after": wait,
                "retry_after_ms": wait_ms,
                "configured": budget > 0, "blocked_by_provider": blocked_until > now,
                "budget_mode":mode,"automatic_allowed":budget>0 and len(day)<budget,
                "scope": "this_project_only", "period": "rolling_24_hours",
                "source": "https://brsapi.ir/tsetmc-exchange-free-bourse-api-key-request/"})

    def status(self):
        """Read usage and wait times without consuming a request."""
        with closing(self._connect()) as db:
            return self._status(db, self.clock())

    def reserve(self, allow_unconfigured=False):
        # BEGIN IMMEDIATE serializes reservations across tabs, CLI and processes.
        """Atomically reserve one attempt before any external request starts."""
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            now = self.clock()
            status = self._status(db, now)
            self._check_session(status)
            if status['budget_mode']=='paused':
                raise BudgetBlocked('بودجه روی صفر تنظیم شده و دریافت متوقف است؛ برای ادامه بودجهٔ مثبت تعیین کنید.')
            if not status["configured"] and not allow_unconfigured:
                raise BudgetBlocked("ابتدا بودجهٔ ۲۴ ساعتهٔ برنامه را بر اساس سهمیهٔ پنل تنظیم کنید.", needs_configuration=True)
            if status["remaining"] == 0:
                raise BudgetBlocked("بودجهٔ ۲۴ ساعتهٔ برنامه تمام شده؛ درخواست خارجی ارسال نشد.", status["retry_after"])
            if status["retry_after"] > 0:
                raise BudgetBlocked("فاصلهٔ مجاز درخواست یا مهلت توقف سرویس هنوز نگذشته؛ درخواست خارجی ارسال نشد.", status["retry_after"])
            db.execute("INSERT INTO request_attempts(started_at) VALUES (?)", (now,))
            # Retain one extra day for diagnostics; counts use the rolling windows.
            db.execute("DELETE FROM request_attempts WHERE started_at<?", (now-172800,))

    def defer(self, seconds=300):
        """Persist a shared provider cooldown across application restarts."""
        seconds = max(300, min(float(seconds), 604800))
        with closing(self._connect()) as db, db:
            db.execute("UPDATE budget_settings SET blocked_until=MAX(blocked_until,?) WHERE id=1", (self.clock()+seconds,))
