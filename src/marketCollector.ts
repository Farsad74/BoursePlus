import {
  BrsApiClient,
  envVarForKeyLabel,
  isValidKeyLabel,
  KeyBudgetPool,
  loadCredentials,
  validateCollectorUrl,
} from './brsapi.js';
import {
  getTehranParts,
  pacingSeconds,
  REQUEST_INTERVAL,
  SAFE_INTERVAL,
  SESSION_REQUEST_TARGET,
  sessionStatus,
} from './marketSession.js';
import type { MarketStore } from './marketStore.js';

export interface CollectorSettings {
  pollingEnabled: boolean;
  collectionIntervalSeconds: number;
  apiUrl: string;
  activeKeyLabel: string;
  requestTimeoutMs: number;
  sessionRequestTarget: number;
  primaryCapacity: number;
  backupCapacity: number;
}

export class CollectorValidationError extends Error {}

type CaptureListener = (rawList: unknown[], receivedAt: Date, pollId: number) => void;

export class MarketCollector {
  private static instance: MarketCollector | null = null;

  private readonly store: MarketStore;
  private settings: CollectorSettings;
  private credentials: Record<string, string>;
  private budget: KeyBudgetPool;
  private client: BrsApiClient | null = null;

  private listeners = new Set<CaptureListener>();
  private timer: NodeJS.Timeout | null = null;
  private fetchInProgress = false;

  private lastSuccessAt: string | null = null;
  private lastSuccessCount = 0;
  private lastError: { message: string; at: string } | null = null;

  constructor(store: MarketStore) {
    if (MarketCollector.instance) {
      throw new Error('فقط یک نسخه از ماجول collector مجاز است.');
    }
    MarketCollector.instance = this;
    this.store = store;
    this.credentials = loadCredentials();

    let defaultUrl = 'https://api.brsapi.ir/Tsetmc/AllSymbols.php?type=1';
    try {
      defaultUrl = validateCollectorUrl(process.env.BRS_API_URL || defaultUrl);
    } catch {
      // Fallback to clean default if env URL is malformed
    }
    const envActive = (process.env.BRS_API_ACTIVE_KEY || 'primary').trim();

    // Activation is strictly disabled by default until an admin explicitly enables it.
    this.settings = {
      pollingEnabled: false,
      collectionIntervalSeconds: REQUEST_INTERVAL,
      apiUrl: defaultUrl,
      activeKeyLabel: isValidKeyLabel(envActive) ? envActive : 'primary',
      requestTimeoutMs: 20000,
      sessionRequestTarget: SESSION_REQUEST_TARGET,
      primaryCapacity: KeyBudgetPool.PRIMARY_CAPACITY,
      backupCapacity: KeyBudgetPool.KEY_CAPACITY,
    };

    const persistedSettings = this.store.getCollectorSettings();
    if (persistedSettings) {
      try {
        this.settings = this.validateSettings(persistedSettings);
        process.env.BRS_API_URL = this.settings.apiUrl;
        process.env.BRS_API_ACTIVE_KEY = this.settings.activeKeyLabel;
      } catch {
        // Keep safe defaults (pollingEnabled: false) if stored config is invalid
      }
    }

    const latestMeta = this.store.loadLatestCaptureMeta();
    if (latestMeta) {
      this.lastSuccessAt = latestMeta.receivedAt;
      this.lastSuccessCount = latestMeta.rowCount;
    }

    this.budget = new KeyBudgetPool(this.credentials, {
      activeKeyLabel: this.settings.activeKeyLabel,
      primaryCapacity: this.settings.primaryCapacity,
      backupCapacity: this.settings.backupCapacity,
      sessionTarget: this.settings.sessionRequestTarget,
    });
  }

  static getInstance(store: MarketStore): MarketCollector {
    if (!MarketCollector.instance) {
      new MarketCollector(store);
    }
    return MarketCollector.instance!;
  }

  hasPersistedSettings(): boolean {
    return this.store.getCollectorSettings() !== null;
  }

  isPollingEnabled(): boolean {
    return this.settings.pollingEnabled;
  }

  onCapture(listener: CaptureListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.timer) return;
    this.scheduleNext(1000);
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, Math.max(100, ms));
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    const now = new Date();
    if (!this.settings.pollingEnabled) {
      this.scheduleNext(15_000);
      return;
    }

    const session = sessionStatus(now);
    const usage = this.budget.status(now);
    const interval = pacingSeconds(usage, this.settings.collectionIntervalSeconds);

    if (session.active && interval !== null && !this.fetchInProgress) {
      if (usage.blocked_by_provider || usage.retry_after_ms > 0) {
        const waitMs = Math.min(60_000, Math.max(100, usage.retry_after_ms + 30));
        this.scheduleNext(waitMs);
        return;
      }
      try {
        await this.fetchOnce();
      } catch {
        // Keep last successful capture on transient upstream failures
      }
      this.scheduleNext(Math.max(this.settings.collectionIntervalSeconds, SAFE_INTERVAL) * 1000);
      return;
    }

    this.scheduleNext(30_000);
  }

  async fetchNow(): Promise<{ count: number; received_at: string; poll_id: number }> {
    const { meta } = await this.fetchOnce();
    return {
      count: meta.rowCount,
      received_at: meta.receivedAt,
      poll_id: meta.pollId,
    };
  }

  private async fetchOnce(): Promise<{ rawList: unknown[]; meta: { pollId: number; receivedAt: string; rowCount: number } }> {
    if (this.fetchInProgress) {
      throw new CollectorValidationError('دریافت داده در حال انجام است.');
    }
    this.fetchInProgress = true;
    try {
      if (!this.client) {
        this.client = new BrsApiClient(this.budget, this.credentials, {
          apiUrl: this.settings.apiUrl,
          activeKeyLabel: this.settings.activeKeyLabel,
          timeoutMs: this.settings.requestTimeoutMs,
        });
      }
      const rawList = await this.client.fetchAllSymbols();
      const receivedAt = new Date();
      // Persist captured market data & daily bars into SQLite BEFORE notifying read-only consumers
      const meta = this.store.saveMarketCapture(rawList, receivedAt);
      this.lastSuccessAt = meta.receivedAt;
      this.lastSuccessCount = meta.rowCount;
      this.lastError = null;
      for (const listener of this.listeners) {
        listener(rawList, receivedAt, meta.pollId);
      }
      return { rawList, meta };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = { message: msg, at: getTehranParts(new Date()).isoTimestamp };
      throw err;
    } finally {
      this.fetchInProgress = false;
    }
  }

  validateSettings(raw: unknown): CollectorSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CollectorValidationError('تنظیمات فراخوانی API معتبر نیست.');
    }
    const obj = raw as Record<string, unknown>;
    const pollingEnabled = typeof obj.pollingEnabled === 'boolean' ? obj.pollingEnabled : this.settings.pollingEnabled;

    const minInterval = Math.ceil(SAFE_INTERVAL);
    const interval = Number(obj.collectionIntervalSeconds);
    if (!Number.isInteger(interval) || interval < minInterval || interval > 86400) {
      throw new CollectorValidationError(`فاصلهٔ دریافت باید عدد صحیح بین ${minInterval} و ۸۶٬۴۰۰ ثانیه باشد.`);
    }

    let apiUrl: string;
    try {
      apiUrl = validateCollectorUrl(String(obj.apiUrl ?? ''));
    } catch (err) {
      throw new CollectorValidationError(err instanceof Error ? err.message : 'آدرس سرویس API معتبر نیست.');
    }

    const activeKeyLabel = String(obj.activeKeyLabel ?? 'primary').trim();
    if (!isValidKeyLabel(activeKeyLabel)) {
      throw new CollectorValidationError('شناسهٔ کلید پیش‌فرض معتبر نیست.');
    }

    const requestTimeoutMs = Number(obj.requestTimeoutMs);
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 3000 || requestTimeoutMs > 60000) {
      throw new CollectorValidationError('مهلت زمانی درخواست باید بین ۳٬۰۰۰ تا ۶۰٬۰۰۰ میلی‌ثانیه باشد.');
    }

    const sessionRequestTarget = Number(obj.sessionRequestTarget);
    if (!Number.isInteger(sessionRequestTarget) || sessionRequestTarget < 10 || sessionRequestTarget > 50000) {
      throw new CollectorValidationError('سقف درخواست جلسه باید بین ۱۰ تا ۵۰٬۰۰۰ باشد.');
    }

    const primaryCapacity = Number(obj.primaryCapacity);
    if (!Number.isInteger(primaryCapacity) || primaryCapacity < 10 || primaryCapacity > 50000) {
      throw new CollectorValidationError('ظرفیت روزانه کلید اصلی باید بین ۱۰ تا ۵۰٬۰۰۰ باشد.');
    }

    const backupCapacity = Number(obj.backupCapacity);
    if (!Number.isInteger(backupCapacity) || backupCapacity < 10 || backupCapacity > 50000) {
      throw new CollectorValidationError('ظرفیت روزانه کلیدهای پشتیبان باید بین ۱۰ تا ۵۰٬۰۰۰ باشد.');
    }

    return {
      pollingEnabled,
      collectionIntervalSeconds: interval,
      apiUrl,
      activeKeyLabel,
      requestTimeoutMs,
      sessionRequestTarget,
      primaryCapacity,
      backupCapacity,
    };
  }

  applySettings(next: CollectorSettings): void {
    this.settings = { ...next };
    this.store.saveCollectorSettings(this.settings);
    process.env.BRS_API_URL = next.apiUrl;
    process.env.BRS_API_ACTIVE_KEY = next.activeKeyLabel;
    this.budget.updateConfig(this.credentials, {
      activeKeyLabel: next.activeKeyLabel,
      primaryCapacity: next.primaryCapacity,
      backupCapacity: next.backupCapacity,
      sessionTarget: next.sessionRequestTarget,
    });
    this.client = null;
    if (this.timer) {
      this.scheduleNext(200);
    }
  }

  setApiKey(label: string, rawKey: string): void {
    const cleanLabel = label.trim();
    const envName = envVarForKeyLabel(cleanLabel);
    if (!isValidKeyLabel(cleanLabel) || !envName) {
      throw new CollectorValidationError('برچسب کلید باید primary، secondary یا backup_1 تا backup_99 باشد.');
    }
    const cleanKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!cleanKey || cleanKey.length > 256 || /\s/.test(cleanKey)) {
      throw new CollectorValidationError('مقدار کلید API معتبر نیست (بدون فاصله، حداکثر ۲۵۶ نویسه).');
    }
    if (!Object.hasOwn(this.credentials, cleanLabel) && Object.keys(this.credentials).length >= KeyBudgetPool.MAX_KEYS)
      throw new CollectorValidationError('حداکثر ۲۰ کلید قابل استفاده است.');
    if (Object.entries(this.credentials).some(([name,key]) => name !== cleanLabel && key === cleanKey))
      throw new CollectorValidationError('این کلید با برچسب دیگری ثبت شده است.');
    this.credentials[cleanLabel] = cleanKey;
    process.env[envName] = cleanKey;
    this.budget.updateConfig(this.credentials);
    this.budget.unblockAllKeys();
    this.client = null;
  }

  removeApiKey(label: string): void {
    const cleanLabel = label.trim();
    const envName = envVarForKeyLabel(cleanLabel);
    if (!isValidKeyLabel(cleanLabel) || !envName) {
      throw new CollectorValidationError('برچسب کلید معتبر نیست.');
    }
    if (!Object.hasOwn(this.credentials, cleanLabel)) {
      throw new CollectorValidationError('این کلید پیدا نشد.');
    }
    delete this.credentials[cleanLabel];
    delete process.env[envName];
    if (this.settings.activeKeyLabel === cleanLabel) {
      const firstRemaining = Object.keys(this.credentials)[0] || 'primary';
      this.settings.activeKeyLabel = firstRemaining;
      this.store.saveCollectorSettings(this.settings);
    }
    this.budget.updateConfig(this.credentials, { activeKeyLabel: this.settings.activeKeyLabel });
    this.client = null;
  }

  resetBlocks(): void {
    this.budget.unblockAllKeys();
  }

  getSettings(): CollectorSettings {
    return { ...this.settings };
  }

  adminSnapshot(now: Date = new Date()) {
    const session = sessionStatus(now);
    const usage = this.budget.status(now);
    return {
      settings: this.getSettings(),
      keys: this.budget.keyDetails(now),
      status: {
        market_open: session.active,
        polling_enabled: this.settings.pollingEnabled,
        fetch_in_progress: this.fetchInProgress,
        last_success_at: this.lastSuccessAt,
        last_success_count: this.lastSuccessCount,
        last_error: this.lastError,
        used_this_session: usage.used_this_session,
        session_target: usage.session_target,
        session_remaining: usage.session_remaining,
        daily_budget: usage.daily_budget,
        daily_remaining: usage.remaining,
        blocked_by_provider: usage.blocked_by_provider,
        retry_after: usage.retry_after,
      },
    };
  }
}
