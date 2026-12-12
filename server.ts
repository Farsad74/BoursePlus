import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import express, { type Request, type Response } from 'express';
import { AuthStore, authMiddleware, LOCAL_COOKIE, LOGGED_OUT_COOKIE } from './src/auth.js';
import {
  BourseYarRuntime,
  NotFoundError,
  RevisionConflictError,
  ValidationError,
} from './src/bourseyarService.js';
import { CLASSIC_MATCH_LABELS } from './src/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const SESSION_MS = 8 * 60 * 60 * 1000;

const app = express();
const auth = new AuthStore();
const runtime = new BourseYarRuntime();

app.set('trust proxy', true);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(compression({ threshold: 1500 }));
app.use(cookieParser());
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: false, limit: '4kb' }));
app.use('/static', express.static(path.join(__dirname, 'static')));
app.use(authMiddleware(auth));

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

// Auth routes
app.get('/login', (req: Request, res: Response) => {
  if (auth.authenticated(req.cookies?.[LOCAL_COOKIE])) {
    res.redirect(303, '/');
    return;
  }
  res.render('login', { error: '' });
});

app.post('/login', (req: Request, res: Response) => {
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (username.length < 1 || username.length > 64 || password.length < 1 || password.length > 256) {
    res.status(401).render('login', { error: 'نام کاربری یا گذرواژه نادرست است.' });
    return;
  }
  const client = req.ip || 'local';
  if (!auth.reserveAttempt(client)) {
    res.status(429).setHeader('Retry-After', '300').render('login', {
      error: 'تعداد تلاش‌ها زیاد است. چند دقیقه بعد دوباره تلاش کنید.',
    });
    return;
  }
  if (!auth.accepts(username, password)) {
    res.status(401).render('login', { error: 'نام کاربری یا گذرواژه نادرست است.' });
    return;
  }
  const token = auth.startSession(client, req.cookies?.[LOCAL_COOKIE]);
  res.clearCookie(LOGGED_OUT_COOKIE);
  res.cookie(LOCAL_COOKIE, token, {
    maxAge: SESSION_MS,
    httpOnly: true,
    sameSite: 'lax',
  });
  res.redirect(303, '/');
});

app.post('/logout', (req: Request, res: Response) => {
  auth.logout(req.cookies?.[LOCAL_COOKIE]);
  res.clearCookie(LOCAL_COOKIE);
  res.cookie(LOGGED_OUT_COOKIE, '1', { httpOnly: true, sameSite: 'lax' });
  res.redirect(303, '/login');
});

// Page routes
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

// API routes
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'bourseyar' });
});

app.get('/api/bourseyar', (_req: Request, res: Response) => {
  res.json(runtime.result());
});

app.get('/api/bourseyar/notifications', (_req: Request, res: Response) => {
  res.json(runtime.notifications());
});

app.post('/api/bourseyar/collection-interval', (req: Request, res: Response) => {
  try {
    const saved = runtime.setCollectionInterval(req.body?.interval_seconds);
    res.json(saved);
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(422).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'ذخیرهٔ فاصلهٔ دریافت ممکن نشد.' });
  }
});

app.get('/api/bourseyar/filter-history', (_req: Request, res: Response) => {
  res.json(runtime.filterHistory());
});

app.get('/api/bourseyar/filter-log', (req: Request, res: Response) => {
  const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
  res.json(runtime.filterMatchLog(filterId));
});

app.get('/api/bourseyar/filter-log.csv', (req: Request, res: Response) => {
  const filterId = typeof req.query.filter_id === 'string' ? req.query.filter_id.slice(0, 48) : null;
  const log = runtime.filterMatchLog(filterId);
  const fields = log.columns.map((c) => c.field);
  const labels = log.columns.map((c) => `${c.label} (${c.field})`);
  const lines: string[] = [];
  lines.push(['نام سهم', 'ساعت دادهٔ نماد (تهران)', ...labels].map(csvEscape).join(','));
  for (const item of log.items) {
    const label = item.name && item.name !== item.symbol ? `${item.symbol} — ${item.name}` : item.symbol;
    lines.push(
      [
        label,
        item.source_time,
        ...fields.map((f) => item.values[f]),
      ].map(csvEscape).join(','),
    );
  }
  const suffix = filterId && log.filter ? `-${log.filter.id}` : '';
  const csvBody = '\uFEFF' + lines.join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bourseyar-filter-log${suffix}-${log.date}.csv"`);
  res.send(csvBody);
});

app.get('/api/bourseyar/owned', (_req: Request, res: Response) => {
  res.json(runtime.ownedStocks());
});

app.get('/api/bourseyar/owned/:symbolId', (req: Request, res: Response) => {
  try {
    res.json(runtime.ownedStock(String(req.params.symbolId)));
  } catch (err) {
    if (err instanceof NotFoundError) {
      res.status(404).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'دریافت اطلاعات نماد ممکن نشد.' });
  }
});

app.put('/api/bourseyar/owned/:symbolId/note', (req: Request, res: Response) => {
  try {
    res.json(runtime.saveOwnedNote(String(req.params.symbolId), req.body?.note));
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

app.get('/api/bourseyar/symbols', (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
  res.json({ items: runtime.symbols(q) });
});

app.post('/api/bourseyar/settings', (req: Request, res: Response) => {
  try {
    res.json(runtime.save(req.body));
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

runtime.start();

const server = app.listen(PORT, HOST, () => {
  console.log(`BourseYar running on http://${HOST}:${PORT}`);
});

function shutdown() {
  runtime.stop();
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
