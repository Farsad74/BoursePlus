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

const VALID_LABEL_RE = /^(primary|secondary|backup_[1-9][0-9]?)$/;

export function isValidKeyLabel(label: string): boolean {
  return VALID_LABEL_RE.test(label);
}

export function envVarForKeyLabel(label: string): string | null {
  if (label === 'primary') return 'BRS_API_KEY';
  if (label === 'secondary') return 'BRS_API_KEY_SECONDARY';
  const m = /^backup_([1-9][0-9]?)$/.exec(label);
  return m ? `BRS_API_KEY_BACKUP_${m[1]}` : null;
}

export function maskApiKey(key: string): string {
  const clean = key.trim();
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

export function validateCollectorUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new Error('آدرس سرویس API معتبر نیست.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('فرمت آدرس URL سرویس API معتبر نیست.');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('آدرس سرویس API باید HTTPS و بدون نام کاربری یا رمز در URL باشد.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('آدرس میزبان داخلی یا محلی برای فراخوانی API مجاز نیست.');
  }
  parsed.searchParams.delete('key');
  parsed.searchParams.delete('type');
  return parsed.toString();
}

export function loadCredentials(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const names: Array<[string, string]> = [
    ['primary', 'BRS_API_KEY'],
    ['secondary', 'BRS_API_KEY_SECONDARY'],
  ];
  const backups = Object.keys(env)
    .map((key) => {
      const m = /^BRS_API_KEY_BACKUP_([1-9][0-9]?)$/.exec(key);
      return m ? ([Number(m[1]), key] as const) : null;
    })
    .filter((entry): entry is readonly [number, string] => entry !== null)
    .sort((a, b) => a[0] - b[0]);

  for (const [num, envName] of backups) {
    names.push([`backup_${num}`, envName]);
  }

  const credentials: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [label, envName] of names) {
    const val = (env[envName] ?? '').trim();
    const lower = val.toLowerCase();
    if (val && !lower.startsWith('replace-') && !lower.startsWith('your-') && !lower.startsWith('yourapi')) {
      if (seen.has(val)) continue;
      if (seen.size >= KeyBudgetPool.MAX_KEYS) throw Error('Maximum 20 BRS keys');
      seen.add(val);
      credentials[label] = val;
    }
  }
  return credentials;
}

export function orderCredentialLabels(
  credentials: Record<string, string>,
  activeKeyLabel = 'primary',
): string[] {
  const labels = Object.keys(credentials).slice(0, KeyBudgetPool.MAX_KEYS);
  if (activeKeyLabel && labels.includes(activeKeyLabel)) {
    return [activeKeyLabel, ...labels.filter((l) => l !== activeKeyLabel)];
  }
  return labels;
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

export interface KeyBudgetOptions {
  activeKeyLabel?: string;
  primaryCapacity?: number;
  backupCapacity?: number;
  sessionTarget?: number;
}

export class KeyBudgetPool {
  static readonly PRIMARY_CAPACITY = 2000;
  static readonly KEY_CAPACITY = 100;
  static readonly MAX_KEYS = 20;
  readonly MIN_INTERVAL = SAFE_INTERVAL;

  private readonly requests = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly sessionUsage = new Map<string, number>();
  private providerBlockedUntil = 0;
  private lastRequestAt = 0;

  private activeKeyLabel: string;
  private primaryCapacity: number;
  private backupCapacity: number;
  private sessionTarget: number;

  constructor(
    private credentials: Record<string, string>,
    options: KeyBudgetOptions = {},
  ) {
    this.activeKeyLabel = options.activeKeyLabel ?? 'primary';
    this.primaryCapacity = options.primaryCapacity ?? KeyBudgetPool.PRIMARY_CAPACITY;
    this.backupCapacity = options.backupCapacity ?? KeyBudgetPool.KEY_CAPACITY;
    this.sessionTarget = options.sessionTarget ?? SESSION_REQUEST_TARGET;
  }

  updateConfig(credentials: Record<string, string>, options: KeyBudgetOptions = {}): void {
    this.credentials = { ...credentials };
    if (options.activeKeyLabel !== undefined) this.activeKeyLabel = options.activeKeyLabel;
    if (options.primaryCapacity !== undefined) this.primaryCapacity = options.primaryCapacity;
    if (options.backupCapacity !== undefined) this.backupCapacity = options.backupCapacity;
    if (options.sessionTarget !== undefined) this.sessionTarget = options.sessionTarget;
  }

  private capacityFor(label: string): number {
    return label === 'primary' ? this.primaryCapacity : this.backupCapacity;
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

  keyDetails(now: Date = new Date()) {
    const nowSec = now.getTime() / 1000;
    this.prune(nowSec);
    const ordered = orderCredentialLabels(this.credentials, this.activeKeyLabel);
    return ordered.map((label, index) => {
      const cap = this.capacityFor(label);
      const used = (this.requests.get(label) ?? []).length;
      const blockedSec = Math.max(0, Math.ceil((this.blockedUntil.get(label) ?? 0) - nowSec));
      return {
        label,
        masked: maskApiKey(this.credentials[label] ?? ''),
        is_active: index === 0,
        capacity: cap,
        used_24h: used,
        remaining_24h: blockedSec > 0 ? 0 : Math.max(0, cap - used),
        blocked_seconds: blockedSec,
      };
    });
  }

  status(now: Date = new Date()) {
    const nowSec = now.getTime() / 1000;
    this.prune(nowSec);
    const session = sessionStatus(now);
    const labels = orderCredentialLabels(this.credentials, this.activeKeyLabel);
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
    const sessionRemaining = Math.max(0, this.sessionTarget - usedSession);
    const blockedByProvider = this.providerBlockedUntil > nowSec;
    const spacingRemainingMs = Math.max(0, Math.ceil((this.lastRequestAt + this.MIN_INTERVAL - nowSec) * 1000));
    const providerWaitSec = blockedByProvider ? Math.ceil(this.providerBlockedUntil - nowSec) : 0;

    return {
      configured: labels.length > 0,
      budget_mode: labels.length > 0 ? 'pool' : 'unconfigured',
      daily_budget: totalCapacity,
      remaining: totalRemaining,
      used_this_session: usedSession,
      session_target: this.sessionTarget,
      session_remaining: sessionRemaining,
      blocked_by_provider: blockedByProvider,
      retry_after: blockedByProvider ? providerWaitSec : Math.ceil(spacingRemainingMs / 1000),
      retry_after_ms: blockedByProvider ? providerWaitSec * 1000 : spacingRemainingMs,
    };
  }

  reserveKey(now: Date = new Date()): string {
    const nowSec = now.getTime() / 1000;
    this.prune(nowSec);
    const labels = orderCredentialLabels(this.credentials, this.activeKeyLabel);
    if (!labels.length) {
      throw new BudgetBlocked('کلید API تنظیم نشده است.', 60, true);
    }
    if (this.providerBlockedUntil > nowSec) {
      throw new BudgetBlocked('سرویس موقتاً محدود شده است.', Math.ceil(this.providerBlockedUntil - nowSec));
    }
    const session = sessionStatus(now);
    const usedSession = this.sessionUsage.get(session.date) ?? 0;
    if (usedSession >= this.sessionTarget) {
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

  unblockAllKeys(): void {
    this.blockedUntil.clear();
    this.providerBlockedUntil = 0;
  }

  defer(seconds: number): void {
    this.providerBlockedUntil = Math.max(this.providerBlockedUntil, Date.now() / 1000 + seconds);
  }
}

export interface BrsApiClientOptions {
  apiUrl?: string;
  activeKeyLabel?: string;
  timeoutMs?: number;
}

export class BrsApiClient {
  private readonly baseUrl: string;
  private readonly keys: Record<string, string>;
  private readonly activeKeyLabel: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly budget: KeyBudgetPool,
    credentials?: Record<string, string>,
    options: BrsApiClientOptions = {},
  ) {
    this.keys = credentials ?? loadCredentials();
    this.activeKeyLabel = options.activeKeyLabel ?? 'primary';
    this.timeoutMs = options.timeoutMs ?? 20000;
    const rawUrl = (options.apiUrl || process.env.BRS_API_URL || 'https://api.brsapi.ir/Tsetmc/AllSymbols.php?type=1').trim();
    this.baseUrl = validateCollectorUrl(rawUrl);
  }

  async fetchAllSymbols(): Promise<unknown[]> {
    const labels = orderCredentialLabels(this.keys, this.activeKeyLabel);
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
          signal: AbortSignal.timeout(this.timeoutMs),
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
