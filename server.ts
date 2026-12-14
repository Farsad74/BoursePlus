import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  BOOTSTRAP_ADMIN_EMAIL,
  extractBearerToken,
  loadFirebaseConfig,
  securityHeadersMiddleware,
  verifyFirebaseIdToken,
  type VerifiedFirebaseUser,
} from './src/auth.js';
import {
  BourseYarRuntime,
  NotFoundError,
  RevisionConflictError,
  ValidationError,
} from './src/bourseyarService.js';
import {
  commitCollectorSettings,
  fetchCollectorSettings,
  fetchUserAccount,
  type UserAccountRecord,
} from './src/firestoreRest.js';
import { CollectorValidationError, MarketCollector } from './src/marketCollector.js';
import { MarketStore } from './src/marketStore.js';
import { CLASSIC_MATCH_LABELS } from './src/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const AUTH_CACHE_TTL_MS = 4000;
const UID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

interface AuthenticatedRequest extends Request {
  authUser?: VerifiedFirebaseUser & { account: UserAccountRecord };
}

const app = express();
const marketStore = new MarketStore();
const collector = MarketCollector.getInstance(marketStore);
const runtime = new BourseYarRuntime(marketStore.readOnlyView(), () => collector.isPollingEnabled());
const accountCache = new Map<string, { account: UserAccountRecord; expiresAt: number }>();
let collectorHydrated = collector.hasPersistedSettings();

collector.onCapture((rawList, receivedAt, pollId) => {
  runtime.ingestCapture(rawList, receivedAt, pollId);
});

app.set('trust proxy', true);
app.set('view engine', 'ejs');
app.set('views', path.join(APP_ROOT, 'views'));

app.use(compression({ threshold: 1500 }));
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: false, limit: '4kb' }));
app.use(securityHeadersMiddleware());
app.use('/static', express.static(path.join(APP_ROOT, 'static')));

app.get('/firebase-applet-config.json', (_req: Request, res: Response) => {
  res.json(loadFirebaseConfig());
});

async function getActiveAccount(
  uid: string,
  idToken: string,
  bypassCache: boolean,
): Promise<UserAccountRecord | null> {
  const now = Date.now();
  if (!bypassCache) {
    const cached = accountCache.get(uid);
    if (cached && cached.expiresAt > now) {
      return cached.account;
    }
  }
  const account = await fetchUserAccount(uid, idToken);
  if (account) {
    accountCache.set(uid, { account, expiresAt: now + AUTH_CACHE_TTL_MS });
  } else {
    accountCache.delete(uid);
  }
  return account;
}

function requireActiveUser(bypassCache = false) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ detail: 'برای ادامه وارد بورس‌یار شوید.' });
      return;
    }
    let verified: VerifiedFirebaseUser;
    try {
      verified = await verifyFirebaseIdToken(token);
    } catch {
      res.status(401).json({ detail: 'نشست شما معتبر نیست یا منقضی شده است.' });
      return;
    }
    let account: UserAccountRecord | null;
    try {
      account = await getActiveAccount(verified.uid, token, bypassCache);
    } catch {
      res.status(503).json({ detail: 'بررسی وضعیت حساب کاربری موقتاً ممکن نشد.' });
      return;
    }
    if (!account) {
      runtime.evictUser(verified.uid);
      res.status(403).json({ detail: 'حساب کاربری شما ثبت نشده یا حذف شده است.', code: 'ACCOUNT_NOT_FOUND' });
      return;
    }
    if (account.status !== 'active') {
      runtime.evictUser(verified.uid);
      res.status(403).json({ detail: 'حساب کاربری شما توسط مدیر سایت غیرفعال شده است.', code: 'ACCOUNT_DISABLED' });
      return;
    }
    (req as AuthenticatedRequest).authUser = { ...verified, account };
    next();
  };
}

function requireAdmin() {
  const activeCheck = requireActiveUser(true);
  return async (req: Request, res: Response, next: NextFunction) => {
    await activeCheck(req, res, () => {
      const user = (req as AuthenticatedRequest).authUser;
      if (!user) return;
      const isAdmin = user.account.role === 'admin' || user.email === BOOTSTRAP_ADMIN_EMAIL;
      if (!isAdmin) {
        res.status(403).json({ detail: 'فقط مدیر سایت به تنظیمات فراخوانی API و مدیریت کاربران دسترسی دارد.' });
        return;
      }
      next();
    });
  };
}

async function ensureCollectorHydrated(idToken: string): Promise<void> {
  if (collectorHydrated || collector.hasPersistedSettings()) {
    collectorHydrated = true;
    return;
  }
  try {
    const persisted = await fetchCollectorSettings(idToken);
    if (persisted) {
      const validated = collector.validateSettings(persisted);
      collector.applySettings(validated);
    }
    collectorHydrated = true;
  } catch {
    // Keep safe defaults (pollingEnabled: false) if Firestore config is not yet created
  }
}

function csvEscape(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(text.trimStart()) || /^[\t\r\n]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

// Page routes (data is gated and fetched via Firebase Auth + Bearer API calls)
app.get('/login', (_req: Request, res: Response) => {
  res.render('login');
});

app.get('/', (req: Request, res: Response) => {
  const viewParam = typeof req.query.view === 'string' ? req.query.view : '';
  const current = viewParam === 'filters' || viewParam === 'watchlist' ? viewParam : 'dashboard';
  res.render('bourseyar', { current });
});

app.get('/history', (_req: Request, res: Response) => {
  res.render('history');
});

app.get('/filter-log', (_req: Request, res: Response) => {
  res.render('filter-log', { classicMatchLabels: CLASSIC_MATCH_LABELS });
});

app.get('/owned', (_req: Request, res: Response) => {
  res.render('owned');
});

app.get('/admin', (_req: Request, res: Response) => {
  res.render('admin');
});

// Public health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'bourseyar' });
});

// Admin-only user eviction
app.post('/api/admin/evict/:uid', requireAdmin(), (req: Request, res: Response) => {
  const targetUid = String(req.params.uid);
  if (!UID_PATTERN.test(targetUid)) {
    res.status(400).json({ detail: 'شناسهٔ کاربر معتبر نیست.' });
    return;
  }
  accountCache.delete(targetUid);
  runtime.evictUser(targetUid);
  res.json({ ok: true });
});

// Admin-only API collector settings, keys & manual controls
app.get('/api/admin/collector', requireAdmin(), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    await ensureCollectorHydrated(user.idToken);
    res.json(collector.adminSnapshot());
  } catch {
    res.status(500).json({ detail: 'دریافت تنظیمات فراخوانی API ممکن نشد.' });
  }
});

app.put('/api/admin/collector', requireAdmin(), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    const next = collector.validateSettings(req.body);
    await commitCollectorSettings(user.idToken, next);
    collector.applySettings(next);
    collectorHydrated = true;
    res.json(collector.adminSnapshot());
  } catch (err) {
    if (err instanceof CollectorValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ تنظیمات فراخوانی API ممکن نشد.' });
  }
});

app.post('/api/admin/collector/keys', requireAdmin(), (req: Request, res: Response) => {
  try {
    const label = typeof req.body?.label === 'string' ? req.body.label : '';
    const key = typeof req.body?.key === 'string' ? req.body.key : '';
    collector.setApiKey(label, key);
    res.json(collector.adminSnapshot());
  } catch (err) {
    if (err instanceof CollectorValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ کلید API ممکن نشد.' });
  }
});

app.delete('/api/admin/collector/keys/:label', requireAdmin(), (req: Request, res: Response) => {
  try {
    collector.removeApiKey(String(req.params.label));
    res.json(collector.adminSnapshot());
  } catch (err) {
    if (err instanceof CollectorValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'حذف کلید API ممکن نشد.' });
  }
});

app.post('/api/admin/collector/reset-blocks', requireAdmin(), (_req: Request, res: Response) => {
  collector.resetBlocks();
  res.json(collector.adminSnapshot());
});

app.post('/api/admin/collector/fetch-now', requireAdmin(), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    await ensureCollectorHydrated(user.idToken);
    const result = await collector.fetchNow();
    res.json({ ...result, snapshot: collector.adminSnapshot() });
  } catch (err) {
    if (err instanceof CollectorValidationError) {
      res.status(409).json({ detail: err.message });
      return;
    }
    const detail = err instanceof Error ? err.message : 'دریافت داده از API انجام نشد.';
    res.status(502).json({ detail, snapshot: collector.adminSnapshot() });
  }
});

// Per-user BourseYar API routes (strictly isolated from API collector configuration)
app.get('/api/bourseyar', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.result(user.uid, user.idToken));
  } catch {
    res.status(500).json({ detail: 'دریافت اطلاعات دیده‌بان ممکن نشد.' });
  }
});

app.get('/api/bourseyar/notifications', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.notifications(user.uid, user.idToken));
  } catch {
    res.status(500).json({ detail: 'دریافت اعلان‌ها ممکن نشد.' });
  }
});

app.get('/api/bourseyar/filter-history', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.filterHistory(user.uid, user.idToken));
  } catch {
    res.status(500).json({ detail: 'دریافت تاریخچه ممکن نشد.' });
  }
});

app.get('/api/bourseyar/filter-log', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
    res.json(await runtime.filterMatchLog(user.uid, user.idToken, filterId));
  } catch {
    res.status(500).json({ detail: 'دریافت لاگ تطابق ممکن نشد.' });
  }
});

app.get('/api/bourseyar/filter-log.csv', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
    const log = await runtime.filterMatchLog(user.uid, user.idToken, filterId);
    const fields = log.columns.map((c) => c.field);
    const labels = log.columns.map((c) => `${c.label} (${c.field})`);
    const lines: string[] = [];
    lines.push(['نام سهم', 'ساعت دادهٔ نماد (تهران)', ...labels].map(csvEscape).join(','));
    for (const item of log.items) {
      const label = item.name && item.name !== item.symbol ? `${item.symbol} — ${item.name}` : item.symbol;
      lines.push([label, item.source_time, ...fields.map((f) => item.values[f])].map(csvEscape).join(','));
    }
    const suffix = filterId && log.filter ? `-${log.filter.id}` : '';
    const csvBody = '\uFEFF' + lines.join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bourseyar-filter-log${suffix}-${log.date}.csv"`);
    res.send(csvBody);
  } catch {
    res.status(500).json({ detail: 'تولید فایل CSV ممکن نشد.' });
  }
});

app.get('/api/bourseyar/owned', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.ownedStocks(user.uid, user.idToken));
  } catch {
    res.status(500).json({ detail: 'دریافت فهرست سهم‌های خریداری‌شده ممکن نشد.' });
  }
});

app.get('/api/bourseyar/owned/:symbolId', requireActiveUser(false), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.ownedStock(user.uid, user.idToken, String(req.params.symbolId)));
  } catch (err) {
    if (err instanceof NotFoundError) {
      res.status(404).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'دریافت اطلاعات نماد ممکن نشد.' });
  }
});

app.put('/api/bourseyar/owned/:symbolId/note', requireActiveUser(true), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.saveOwnedNote(user.uid, user.idToken, String(req.params.symbolId), req.body?.note));
  } catch (err) {
    if (err instanceof NotFoundError) {
      res.status(404).json({ detail: err.message });
      return;
    }
    if (err instanceof ValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ یادداشت موقتاً ممکن نیست.' });
  }
});

app.get('/api/bourseyar/symbols', requireActiveUser(false), (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
  res.json({ items: runtime.symbols(q) });
});

app.post('/api/bourseyar/settings', requireActiveUser(true), async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.save(user.uid, user.idToken, req.body));
  } catch (err) {
    if (err instanceof RevisionConflictError) {
      res.status(409).json({ detail: err.message });
      return;
    }
    if (err instanceof ValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ تنظیمات بورس‌یار موقتاً ممکن نیست.' });
  }
});

collector.start();

const server = app.listen(PORT, HOST, () => {
  console.log(`BourseYar running on http://${HOST}:${PORT}`);
});

function shutdown() {
  collector.stop();
  server.close(() => {
    marketStore.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
