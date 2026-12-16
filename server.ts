import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import {installAuth, requireActiveUser, requireAdmin, type AuthenticatedRequest} from './src/auth.js';
import {db,databasePath} from './src/accounts.js';
import {
  MarketRuntime,
  NotFoundError,
  RevisionConflictError,
  ValidationError,
} from './src/marketService.js';
import { CollectorValidationError, MarketCollector } from './src/marketCollector.js';
import { MarketStore } from './src/marketStore.js';
import { CLASSIC_MATCH_LABELS } from './src/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.basename(__dirname)==='dist' ? path.dirname(__dirname) : __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const app = express();
const marketStore = new MarketStore(databasePath);
const collector = MarketCollector.getInstance(marketStore);
const runtime = new MarketRuntime(marketStore.readOnlyView(), () => collector.isPollingEnabled());
collector.onCapture((rawList, receivedAt, pollId) => {
  runtime.ingestCapture(rawList, receivedAt, pollId);
});

app.set('view engine', 'ejs');
app.set('views', path.join(APP_ROOT, 'views'));

app.use(compression({ threshold: 1500 }));
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: false, limit: '4kb' }));
installAuth(app, uid=>runtime.evictUser(uid));
app.use('/static', express.static(path.join(APP_ROOT, 'static')));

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

app.get('/login', (_req: Request, res: Response) => {
  res.render('login');
});

app.get('/', (req: Request, res: Response) => {
  const viewParam = typeof req.query.view === 'string' ? req.query.view : '';
  const current = viewParam === 'filters' || viewParam === 'watchlist' ? viewParam : 'dashboard';
  res.render('market', { current });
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
  res.json({ status: 'ok', service: 'market' });
});

// Collector administration
app.get('/api/admin/collector', requireAdmin, async (req: Request, res: Response) => {
  try {
    res.json(collector.adminSnapshot());
  } catch {
    res.status(500).json({ detail: 'دریافت تنظیمات فراخوانی API ممکن نشد.' });
  }
});

app.put('/api/admin/collector', requireAdmin, async (req: Request, res: Response) => {
  try {
    const next = collector.validateSettings(req.body);
    collector.applySettings(next);
    res.json(collector.adminSnapshot());
  } catch (err) {
    if (err instanceof CollectorValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ تنظیمات فراخوانی API ممکن نشد.' });
  }
});

app.post('/api/admin/collector/keys', requireAdmin, (req: Request, res: Response) => {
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

app.delete('/api/admin/collector/keys/:label', requireAdmin, (req: Request, res: Response) => {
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

app.post('/api/admin/collector/reset-blocks', requireAdmin, (_req: Request, res: Response) => {
  collector.resetBlocks();
  res.json(collector.adminSnapshot());
});

app.post('/api/admin/collector/fetch-now', requireAdmin, async (req: Request, res: Response) => {
  try {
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

// Per-user Market API routes (strictly isolated from API collector configuration)
app.get('/api/market', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.result(user.uid));
  } catch {
    res.status(500).json({ detail: 'دریافت اطلاعات دیده‌بان ممکن نشد.' });
  }
});

app.get('/api/market/notifications', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.notifications(user.uid));
  } catch {
    res.status(500).json({ detail: 'دریافت اعلان‌ها ممکن نشد.' });
  }
});

app.get('/api/market/filter-history', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.filterHistory(user.uid));
  } catch {
    res.status(500).json({ detail: 'دریافت تاریخچه ممکن نشد.' });
  }
});

app.get('/api/market/filter-log', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
    res.json(await runtime.filterMatchLog(user.uid, filterId));
  } catch {
    res.status(500).json({ detail: 'دریافت لاگ تطابق ممکن نشد.' });
  }
});

app.get('/api/market/filter-log.csv', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
    const log = await runtime.filterMatchLog(user.uid, filterId);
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
    res.setHeader('Content-Disposition', `attachment; filename="market-filter-log${suffix}-${log.date}.csv"`);
    res.send(csvBody);
  } catch {
    res.status(500).json({ detail: 'تولید فایل CSV ممکن نشد.' });
  }
});

app.get('/api/market/owned', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.ownedStocks(user.uid));
  } catch {
    res.status(500).json({ detail: 'دریافت فهرست سهم‌های خریداری‌شده ممکن نشد.' });
  }
});

app.get('/api/market/owned/:symbolId', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.ownedStock(user.uid, String(req.params.symbolId)));
  } catch (err) {
    if (err instanceof NotFoundError) {
      res.status(404).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'دریافت اطلاعات نماد ممکن نشد.' });
  }
});

app.put('/api/market/owned/:symbolId/note', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.saveOwnedNote(user.uid, String(req.params.symbolId), req.body?.note));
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

app.get('/api/market/symbols', requireActiveUser, (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
  res.json({ items: runtime.symbols(q) });
});

app.post('/api/market/settings', requireActiveUser, async (req: Request, res: Response) => {
  try {
    const user = (req as AuthenticatedRequest).authUser!;
    res.json(await runtime.save(user.uid, req.body));
  } catch (err) {
    if (err instanceof RevisionConflictError) {
      res.status(409).json({ detail: err.message });
      return;
    }
    if (err instanceof ValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ تنظیمات دیده‌بان بازار موقتاً ممکن نیست.' });
  }
});

collector.start();

const server = app.listen(PORT, HOST, () => {
  console.log(`Market running on http://${HOST}:${PORT}`);
});

function shutdown() {
  collector.stop();
  server.close(() => {
    marketStore.close();
    db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
