"""Per-credential local allowances, with one shared provider/IP throttle.

Only SHA-256 identifiers are persisted; secrets stay in .env/server memory.
Unclassified HTTP 429 is a shared stop; explicit key quota errors retire that key.
"""
import hashlib
import math
from contextlib import closing

from app.repositories.request_budget import RequestBudget, BudgetBlocked


class KeyBudgetPool(RequestBudget):
    """Combine per-key allowances under one shared provider throttle."""
    PRIMARY_CAPACITY=2000
    KEY_CAPACITY=100
    MAX_KEYS=10

    def __init__(self,path,credentials,clock=None):
        # Identical credentials do not create a second allowance.
        self.keys={}
        seen=set()
        self.duplicate_keys=[]
        for label in dict.fromkeys(('primary', 'secondary', *credentials)):
            secret = credentials.get(label)
            if not secret:
                continue
            digest=hashlib.sha256(secret.encode()).hexdigest()
            if digest not in seen:
                self.keys[label]=digest
                seen.add(digest)
            else:
                self.duplicate_keys.append({'label':label,'duplicate_of':next(k for k,v in self.keys.items() if v==digest)})
        if len(self.keys)>self.MAX_KEYS:
            raise ValueError(f'At most {self.MAX_KEYS} unique API keys can be configured.')
        if not self.keys:
            raise ValueError('No credentials configured.')
        super().__init__(path,**({'clock':clock} if clock else {}))
        with closing(self._connect()) as db,db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('''CREATE TABLE IF NOT EXISTS credential_limits(
                key_hash TEXT PRIMARY KEY, daily_budget INTEGER NOT NULL,
                blocked_until REAL NOT NULL DEFAULT 0, capacity INTEGER NOT NULL
            )''')
            if 'capacity' not in {row[1] for row in db.execute('PRAGMA table_info(credential_limits)')}:
                db.execute('ALTER TABLE credential_limits ADD COLUMN capacity INTEGER NOT NULL DEFAULT 100')
            columns={row[1] for row in db.execute('PRAGMA table_info(request_attempts)')}
            if 'key_hash' not in columns:
                db.execute('ALTER TABLE request_attempts ADD COLUMN key_hash TEXT')
            # Every request before pooled operation used the original active key.
            db.execute('UPDATE request_attempts SET key_hash=? WHERE key_hash IS NULL',(next(iter(self.keys.values())),))
            # Upgrade former defaults while honoring explicit lower limits, pauses and cooldowns.
            db.executemany('''
                INSERT INTO credential_limits(key_hash, daily_budget, capacity) VALUES (?,?,?)
                ON CONFLICT(key_hash) DO UPDATE SET
                    daily_budget=CASE WHEN credential_limits.daily_budget=credential_limits.capacity
                        THEN excluded.capacity ELSE MIN(credential_limits.daily_budget,excluded.capacity) END,
                    capacity=excluded.capacity
            ''', [(digest, self._capacity(label), self._capacity(label)) for label, digest in self.keys.items()])
            db.execute('CREATE INDEX IF NOT EXISTS attempts_key_time ON request_attempts(key_hash,started_at)')
            total = sum(db.execute('SELECT daily_budget FROM credential_limits WHERE key_hash=?',
                                   (digest,)).fetchone()[0] for digest in self.keys.values())
            db.execute('''UPDATE budget_settings SET daily_budget=?,budget_configured=1
                          WHERE id=1 AND (budget_configured=0 OR daily_budget>0)''', (total,))

    def _capacity(self, label):
        return self.PRIMARY_CAPACITY if label == 'primary' else self.KEY_CAPACITY

    def _status(self,db,now):
        configured_budget,provider_stop,configured=db.execute('SELECT daily_budget,blocked_until,budget_configured FROM budget_settings WHERE id=1').fetchone()
        rows=[]
        next_key=None
        local_waits=[]
        for label,digest in self.keys.items():
            cap,blocked=db.execute('SELECT daily_budget,blocked_until FROM credential_limits WHERE key_hash=?',(digest,)).fetchone()
            count=db.execute('SELECT COUNT(*) FROM request_attempts WHERE key_hash=? AND started_at>?',(digest,now-86400)).fetchone()[0]
            remaining=max(0,cap-count)
            wait=max(0,blocked-now)
            if cap and count>=cap:
                anchor=db.execute('SELECT started_at FROM request_attempts WHERE key_hash=? AND started_at>? ORDER BY started_at LIMIT 1 OFFSET ?',(digest,now-86400,count-cap)).fetchone()[0]
                wait=max(wait,anchor+86400-now)
            available=remaining>0 and blocked<=now
            rows.append({'label':label,'capacity':self._capacity(label),'daily_budget':cap,'used_last_24h':count,'remaining':remaining,
                         'available':available,'retry_after':max(0,math.ceil(wait))})
            if available and next_key is None:
                next_key=label
            if cap:
                local_waits.append(wait)
        window=[r[0] for r in db.execute('SELECT started_at FROM request_attempts WHERE started_at>? ORDER BY started_at',(now-300,))]
        last=db.execute('SELECT MAX(started_at) FROM request_attempts').fetchone()[0]
        wait=max(0,provider_stop-now,(last+self.MIN_INTERVAL-now) if last is not None else 0)
        if len(window)>=self.WINDOW_LIMIT:
            wait=max(wait,window[-self.WINDOW_LIMIT]+300-now)
        if next_key is None and local_waits:
            wait=max(wait,min(local_waits))
        paused=configured and configured_budget==0
        total=sum(r['daily_budget'] for r in rows)
        usable=sum(r['remaining'] for r in rows if r['available'])
        remaining=0 if paused else usable
        enabled=bool(configured and not paused and total)
        ms=max(0,math.ceil(wait*1000))
        count=db.execute('SELECT COUNT(*) FROM request_attempts WHERE started_at>?',(now-86400,)).fetchone()[0]
        return self._session_status(db, {'daily_budget':total,'used_last_24h':count,'remaining':remaining,
                'configured':enabled,'budget_mode':'paused' if paused else 'limited' if configured else 'unconfigured',
                'automatic_allowed':enabled and remaining>0 and provider_stop<=now,
                'retry_after':math.ceil(ms/1000),'retry_after_ms':ms,'blocked_by_provider':provider_stop>now,
                'used_last_5min':len(window),'window_limit':self.WINDOW_LIMIT,'min_interval_seconds':self.MIN_INTERVAL,
                'key_capacity':self.KEY_CAPACITY,'primary_key_capacity':self.PRIMARY_CAPACITY,
                'max_keys':self.MAX_KEYS,'configured_keys':len(rows),
                'pending_key_slots':self.MAX_KEYS-len(rows),'total_capacity':sum(row['capacity'] for row in rows),
                'keys':rows,'duplicate_keys':self.duplicate_keys,'next_key':next_key,'scope':'this_project_only',
                'period':'rolling_24_hours','mode':'per_key_pool',
                'source':'https://brsapi.ir/tsetmc-exchange-free-bourse-api-key-request/'})

    def reserve_key(self):
        """Atomically select and charge one eligible credential."""
        with closing(self._connect()) as db,db:
            db.execute('BEGIN IMMEDIATE')
            now=self.clock()
            status=self._status(db,now)
            self._check_session(status)
            if not status['configured']:
                raise BudgetBlocked('بودجهٔ مثبت برای دریافت خودکار لازم است.',needs_configuration=status['budget_mode']=='unconfigured')
            if status['remaining']==0 or status['next_key'] is None:
                raise BudgetBlocked('بودجهٔ قابل‌استفادهٔ کلیدهای تنظیم‌شده تمام شده است.',status['retry_after'])
            if status['retry_after_ms']>0:
                raise BudgetBlocked('مهلت فاصلهٔ درخواست یا توقف سرویس هنوز نگذشته است.',status['retry_after'])
            label=status['next_key']
            db.execute('INSERT INTO request_attempts(started_at,key_hash) VALUES (?,?)',(now,self.keys[label]))
            db.execute('DELETE FROM request_attempts WHERE started_at<?',(now-172800,))
            return label

    def reserve(self,allow_unconfigured=False):
        return self.reserve_key()

    def configure_keys(self,limits):
        """Validate and persist one allowance for each unique credential."""
        if set(limits)!=set(self.keys):
            raise ValueError('A budget is required for every configured key.')
        if any(isinstance(v,bool) or not isinstance(v,int) or not 0<=v<=self._capacity(label)
               for label,v in limits.items()):
            raise ValueError('Invalid per-key budget.')
        with closing(self._connect()) as db,db:
            db.executemany('UPDATE credential_limits SET daily_budget=? WHERE key_hash=?',[(cap,self.keys[label]) for label,cap in limits.items()])
            db.execute('UPDATE budget_settings SET daily_budget=?,budget_configured=1 WHERE id=1',(sum(limits.values()),))
        return self.status()

    def configure(self,daily_budget):
        """Distribute an aggregate allowance in credential priority order."""
        capacity = sum(self._capacity(label) for label in self.keys)
        if isinstance(daily_budget,bool) or not isinstance(daily_budget,int) or not 0<=daily_budget<=capacity:
            raise ValueError('Invalid aggregate budget.')
        limits = {}
        for label in self.keys:
            limits[label] = min(daily_budget, self._capacity(label))
            daily_budget -= limits[label]
        return self.configure_keys(limits)

    def block_key(self,label,seconds=86400):
        """Retire one credential temporarily without blocking other keys."""
        with closing(self._connect()) as db,db:
            db.execute('UPDATE credential_limits SET blocked_until=MAX(blocked_until,?) WHERE key_hash=?',(self.clock()+seconds,self.keys[label]))
