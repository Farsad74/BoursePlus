import { SESSION_REQUEST_TARGET, sessionStatus, SAFE_INTERVAL } from './marketSession.js';

export class ApiAccessError extends Error {
  constructor(public readonly statusCode: number) {
    super(`API access rejected (HTTP ${statusCode}).`);
  }
}

export class BudgetBlocked extends Error {
  constructor(
    message: string,
    public readonly retryAfter: number,
    public readonly needsConfiguration = false,
  ) {
    super(message);
  }
}

export function loadCredentials(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const names: Array<[string, string]> = [
    ['primary', 'BRS_API_KEY'],
    ['secondary', 'BRS_API_KEY_SECONDARY'],
  ];
  const backups = Object.keys(env)
    .map((key) => {
      const m = /^BRS_API_KEY_BACKUP_([1-9][0-9]*)$/.exec(key);
      return m ? ([Number(m[1]), key] as const) : null;
    })
    .filter((entry): entry is readonly [number, string] => entry !== null)
    .sort((a, b) => a[0] - b[0]);

  for (const [num, envName] of backups) {
    names.push([`backup_${num}`, envName]);
  }

  const credentials: Record<string, string> = {};
  for (const [label, envName] of names) {
    const val = (env[envName] ?? '').trim();
    const lower = val.toLowerCase();
    if (val && !lower.startsWith('replace-') && !lower.startsWith('your-') && !lower.startsWith('yourapi')) {
      credentials[label] = val;
    }
  }
  return credentials;
}

export function keyErrorStatus(rawText: string): number | null {
  if (rawText.length > 65536) return null;
  let text = rawText;
  try {
    const parsed = JSON.parse(rawText);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !['error', 'message', 'code', 'status', 'Error', 'Message'].some((k) => k in parsed)
    ) {
      return null;
    }
    text = JSON.stringify(parsed);
  } catch {
    // Plain text response
  }
  const lower = text.toLowerCase().replace(/\u200c/g, ' ');
  const quotaTokens = [
    'quota_exceeded', 'daily_limit_exceeded', 'daily_quota_exceeded',
    'insufficient_quota', 'insufficient_credit', 'quota exhausted',
    'quota exceeded', 'daily limit exceeded', 'daily request limit',
    'requests per day', 'daily quota', 'سهمیه', 'سقف درخواست روزانه',
    'تعداد درخواست روزانه', 'تعداد درخواست های روزانه', 'تعداد درخواستهای روزانه',
    'اعتبار کافی',
  ];
  if (quotaTokens.some((t) => lower.includes(t))) return 402;

  const invalidTokens = [
    'invalid_api_key', 'api_key_invalid', 'api_key_expired',
    'invalid api key', 'api key expired', 'کلید نامعتبر', 'کلید منقضی',
  ];
  if (invalidTokens.some((t) => lower.includes(t))) return 401;
  return null;
}

export class KeyBudgetPool {
  static readonly PRIMARY_CAPACITY = 2000;
  static readonly KEY_CAPACITY = 100;
  static readonly MAX_KEYS = 10;
  readonly MIN_INTERVAL = SAFE_INTERVAL;

  private readonly requests = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly sessionUsage = new Map<string, number>();
  private providerBlockedUntil = 0;
  private lastRequestAt = 0;

  constructor(private readonly credentials: Record<string, string>) {}

  private capacityFor(label: string): number {
    return label === 'primary' ? KeyBudgetPool.PRIMARY_CAPACITY : KeyBudgetPool.KEY_CAPACITY;
  }

  private prune(nowSec: number): void {
    const cutoff = nowSec - 86400;
    for (const [label, times] of this.requests) {
      this.requests.set(label, times.filter((t) => t > cutoff));
    }
    for (const [label, until] of this.blockedUntil) {
      if (until <= nowSec) this.blockedUntil.delete(label);
    }
  }

  status(now: Date = new Date()) {
    const nowSec = now.getTime() / 1000;
    this.prune(nowSec);
    const session = sessionStatus(now);
    const labels = Object.keys(this.credentials).slice(0, KeyBudgetPool.MAX_KEYS);
    let totalCapacity = 0;
    let totalRemaining = 0;

    for (const label of labels) {
      const cap = this.capacityFor(label);
      totalCapacity += cap;
      if ((this.blockedUntil.get(label) ?? 0) > nowSec) continue;
      const used = (this.requests.get(label) ?? []).length;
      totalRemaining += Math.max(0, cap - used);
    }

    const usedSession = this.sessionUsage.get(session.date) ?? 0;
    const sessionRemaining = Math.max(0, SESSION_REQUEST_TARGET - usedSession);
    const blockedByProvider = this.providerBlockedUntil > nowSec;
    const spacingRemainingMs = Math.max(0, Math.ceil((this.lastRequestAt + this.MIN_INTERVAL - nowSec) * 1000));
    const providerWaitSec = blockedByProvider ? Math.ceil(this.providerBlockedUntil - nowSec) : 0;

    return {
      configured: labels.length > 0,
      budget_mode: labels.length > 0 ? 'pool' : 'unconfigured',
      daily_budget: totalCapacity,
      remaining: totalRemaining,
      used_this_session: usedSession,
      session_target: SESSION_REQUEST_TARGET,
      session_remaining: sessionRemaining,
      blocked_by_provider: blockedByProvider,
      retry_after: blockedByProvider ? providerWaitSec : Math.ceil(spacingRemainingMs / 1000),
      retry_after_ms: blockedByProvider ? providerWaitSec * 1000 : spacingRemainingMs,
    };
  }

  reserveKey(now: Date = new Date()): string {
    const nowSec = now.getTime() / 1000;
    this.prune(nowSec);
    const labels = Object.keys(this.credentials).slice(0, KeyBudgetPool.MAX_KEYS);
    if (!labels.length) {
      throw new BudgetBlocked('کلید API تنظیم نشده است.', 60, true);
    }
    if (this.providerBlockedUntil > nowSec) {
      throw new BudgetBlocked('سرویس موقتاً محدود شده است.', Math.ceil(this.providerBlockedUntil - nowSec));
    }
    const session = sessionStatus(now);
    const usedSession = this.sessionUsage.get(session.date) ?? 0;
    if (usedSession >= SESSION_REQUEST_TARGET) {
      throw new BudgetBlocked('سقف درخواست این جلسه تکمیل شده است.', 60);
    }
    for (const label of labels) {
      if ((this.blockedUntil.get(label) ?? 0) > nowSec) continue;
      const used = (this.requests.get(label) ?? []).length;
      if (used < this.capacityFor(label)) {
        const list = this.requests.get(label) ?? [];
        list.push(nowSec);
        this.requests.set(label, list);
        this.sessionUsage.set(session.date, usedSession + 1);
        this.lastRequestAt = nowSec;
        return label;
      }
    }
    throw new BudgetBlocked('سهمیهٔ ۲۴ ساعتهٔ کلیدها به پایان رسیده است.', 300);
  }

  blockKey(label: string, seconds = 3600): void {
    this.blockedUntil.set(label, Date.now() / 1000 + seconds);
  }

  defer(seconds: number): void {
    this.providerBlockedUntil = Math.max(this.providerBlockedUntil, Date.now() / 1000 + seconds);
  }
}

export class BrsApiClient {
  private readonly baseUrl: string;
  private readonly keys: Record<string, string>;

  constructor(
    private readonly budget: KeyBudgetPool,
    credentials?: Record<string, string>,
  ) {
    this.keys = credentials ?? loadCredentials();
    const rawUrl = (process.env.BRS_API_URL || 'https://api.brsapi.ir/Tsetmc/AllSymbols.php?type=1').trim();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Set valid BRS_API_URL in environment.');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      throw new Error('BRS_API_URL must be an HTTPS URL without embedded credentials.');
    }
    parsed.searchParams.delete('key');
    parsed.searchParams.delete('type');
    this.baseUrl = parsed.toString();
  }

  async fetchAllSymbols(): Promise<unknown[]> {
    const labels = Object.keys(this.keys);
    if (!labels.length) {
      throw new BudgetBlocked('کلید API تنظیم نشده است.', 60, true);
    }
    for (let attempt = 0; attempt < labels.length; attempt++) {
      if (attempt > 0) {
        const st = this.budget.status();
        if (st.blocked_by_provider || !st.remaining) {
          throw new BudgetBlocked('سهمیهٔ قابل‌استفادهٔ کلیدها تمام شده یا سرویس موقتاً متوقف است.', st.retry_after);
        }
        const waitMs = st.retry_after_ms;
        if (waitMs > 0 && waitMs <= (this.budget.MIN_INTERVAL + 0.05) * 1000) {
          await new Promise((r) => setTimeout(r, waitMs + 5));
        }
      }
      const label = this.budget.reserveKey();
      const url = new URL(this.baseUrl);
      url.searchParams.set('key', this.keys[label]);
      url.searchParams.set('type', '1');

      try {
        const res = await fetch(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(20000),
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            Accept: 'application/json',
          },
        });
        if (res.status >= 300 && res.status < 400) {
          throw new Error('API URL redirected; update BRS_API_URL using the official documentation.');
        }
        const bodyText = await res.text();
        const keyStatus = [200, 400, 429].includes(res.status) ? keyErrorStatus(bodyText) : null;
        if ([401, 402, 403].includes(res.status) || keyStatus) {
          this.budget.blockKey(label);
          throw new ApiAccessError(keyStatus ?? res.status);
        }
        if (res.status === 429) {
          const retry = Math.max(300, Number(res.headers.get('retry-after')) || 300);
          this.budget.defer(retry);
          throw new BudgetBlocked('سرویس محدودیت درخواست اعلام کرده؛ دریافت خودکار متوقف شد.', retry);
        }
        if (!res.ok) {
          throw new Error(`API returned HTTP ${res.status}.`);
        }
        const rows = JSON.parse(bodyText);
        if (!Array.isArray(rows) || !rows.length) {
          throw new Error('Expected a non-empty list of symbol records from the API.');
        }
        return rows;
      } catch (err) {
        if (err instanceof ApiAccessError && attempt < labels.length - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('All API keys failed.');
  }
}
