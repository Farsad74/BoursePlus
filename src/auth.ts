import type { Express, Request, Response, NextFunction } from 'express';
import {
  randomBytes,
  randomInt,
  randomUUID,
  createHash,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { mailReady, mailTransport } from './mail.js';
import { db } from './accounts.js';

const derive = promisify(scrypt);
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('hex');
const env = process.env;
const origin = new URL(env.APP_URL || 'http://localhost:3000');
const cookie = {
  httpOnly: true,
  secure: origin.protocol === 'https:',
  sameSite: 'lax' as const,
  path: '/',
};
const lifetime = 86400000;
const fields = 'users.uid,email,role,status,createdAt,pinned';
type Account = { uid: string; email: string; role: string; status: string };
export interface AuthenticatedRequest extends Request {
  authUser?: Account;
}
function session(req: Request) {
  return digest(
    req.headers.cookie?.match(
      /(?:^|; *)by_session=([a-f0-9]{64})(?:;|$)/,
    )?.[1] || '',
  );
}
function fail(
  res: Response,
  status = 400,
  detail = 'اطلاعات واردشده معتبر نیست یا زمان استفاده گذشته است.',
) {
  res.status(status).json({ detail });
}
export function requireActiveUser(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  const row = db
    .prepare(
      'SELECT ' +
        fields +
        " FROM sessions JOIN users USING(uid) WHERE digest=? AND expires>? AND status='active'",
    )
    .get(session(req), Date.now());
  if (!row && !req.path.startsWith('/api/')) return res.redirect('/login');
  if (!row) return fail(res, 401, 'وارد حساب خود شوید.');
  req.authUser = row as Account;
  next();
}
export function requireAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  requireActiveUser(req, res, () =>
    req.authUser?.role === 'admin'
      ? next()
      : fail(res, 403, 'دسترسی ویژهٔ مدیر است.'),
  );
}
function allowed(key: string, max: number, period: number) {
  const now = Date.now();
  db.prepare('DELETE FROM limits WHERE expires<=?').run(now);
  const row = db
    .prepare(
      'INSERT INTO limits VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 RETURNING hits',
    )
    .get(digest(key), now + period);
  return Number(row?.hits) <= max;
}
async function sendMail(to: string, text: string) {
  const transport = mailTransport();
  const from = env.SMTP_FROM!.trim();
  const result = await transport.sendMail({
    from,
    envelope: { from, to: [to] },
    to,
    subject: 'دیده‌بان بازار | تأیید حساب یا تغییر رمز',
    text,
  });
  if (!result.accepted.includes(to)) throw Error('Recipient not accepted');
  return /\b(?:id=|queued as )([\w-]{1,80})/i.exec(result.response)?.[1];

}
export function installAuth(
  app: Express,
  evict: (uid: string) => void,
  deliver: (to: string, text: string) => Promise<void | string> = sendMail,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_events (
    ref TEXT PRIMARY KEY, created INTEGER, purpose TEXT, admin INTEGER, status TEXT
  )`);
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });
    if (
      !['GET', 'HEAD'].includes(req.method) &&
      (req.get('X-Market') !== '1' ||
        req.get('Sec-Fetch-Site') === 'cross-site')
    )
      return fail(res, 403);
    next();
  });
  app.get(
    ['/', '/admin', '/owned', '/filter-log', '/history'],
    requireActiveUser,
    (req: AuthenticatedRequest, res, next) => {
      const user = req.authUser!;
      if (req.path === '/admin' && user.role !== 'admin')
        return res.redirect('/');
      const rows = db
        .prepare('SELECT name,value FROM preferences WHERE uid=?')
        .all(user.uid);
      res.locals.preferences = Object.fromEntries(
        rows.map((row) => [String(row.name), row.value]),
      );
      res.locals.owner = user.uid;
      next();
    },
  );
  app.put(
    '/api/auth/preferences',
    requireActiveUser,
    (req: AuthenticatedRequest, res) => {
      const { name, value, owner } = req.body || {};
      if (
        owner !== req.authUser!.uid ||
        typeof name !== 'string' ||
        !/^market-(alert-sound-(match|drop)|pending-alert-sounds|played-alerts|last-match-notification|shown-declining-alerts)$/.test(
          name,
        ) ||
        typeof value !== 'string' ||
        value.length > 131072
      )
        return fail(res);
      db.prepare('INSERT OR REPLACE INTO preferences VALUES(?,?,?)').run(
        owner,
        name,
        value,
      );
      res.json({ ok: true });
    },
  );
  app.get('/api/auth/me', requireActiveUser, (req: AuthenticatedRequest, res) =>
    res.json(req.authUser),
  );
  app.put(
    '/api/auth/pin',
    requireActiveUser,
    (req: AuthenticatedRequest, res) => {
      const pin = req.body?.pinned;
      if (pin !== null && (typeof pin !== 'string' || !/^\d{1,32}$/.test(pin)))
        return fail(res);
      db.prepare('UPDATE users SET pinned=? WHERE uid=?').run(
        pin,
        req.authUser!.uid,
      );
      res.json({ ok: true });
    },
  );
  app.post('/api/auth/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE digest=?').run(session(req));
    res.clearCookie('by_session', cookie).json({ ok: true });
  });
  app.post('/api/auth/:action', async (req, res) => {
    try {
      const action = String(req.params.action);
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase();
      const password = req.body?.password;
      const now = Date.now();
      if (!allowed('ip:' + req.socket.remoteAddress, 120, 60000))
        return fail(res, 429, 'کمی بعد تلاش کنید.');
      db.prepare('DELETE FROM challenges WHERE expires<=?').run(now);
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now);
      if (
        action !== 'reset' &&
        (email.length > 254 ||
          !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email))
      )
        return fail(res, 400, 'ایمیل معتبر وارد کنید.');
      const user = db
        .prepare('SELECT uid,status,password FROM users WHERE email=?')
        .get(email);
      if (action === 'register' || action === 'forgot') {
        const ref = randomUUID().slice(0, 12);
        const admin = Number(email === env.ADMIN_EMAIL?.trim().toLowerCase());
        db.prepare('INSERT INTO mail_events VALUES(?,?,?,?,?)')
          .run(ref, now, action, admin, 'received');
        db.exec('DELETE FROM mail_events WHERE rowid NOT IN (SELECT rowid FROM mail_events ORDER BY rowid DESC LIMIT 100)');
        function record(status: string) {
          try {
            db.prepare('UPDATE mail_events SET status=? WHERE ref=?').run(status, ref);
          } catch {
            console.error('Cannot update mail event', ref);
          }
        }
        if (deliver === sendMail && !mailReady()) {
          record('config_missing');
          return fail(res, 503, 'تنظیمات ارسال ایمیل کامل نیست.');
        }
        if (!allowed('mail:' + email, 4, 900000)) {
          record('rate_limited');
          return fail(res, 429, 'کمی بعد تلاش کنید.');
        }
        const signup = action === 'register';
        if (signup ? !user : user?.status === 'active') {
          const value = signup ? String(randomInt(100000, 1000000)) : secret();
          const hash = digest(signup ? email + ':' + value : value);
          db.prepare('INSERT OR REPLACE INTO challenges VALUES(?,?,?,?,0)').run(
            email,
            action,
            hash,
            now + (signup ? 600000 : 1800000),
          );
          const text = signup
            ? 'کد تأیید دیده‌بان بازار، معتبر تا ۱۰ دقیقه\n' + value
            : 'برای تغییر رمز تا ۳۰ دقیقه لینک زیر را باز کنید. اگر درخواست نداده‌اید این پیام را نادیده بگیرید.\n' +
              origin.origin +
              '/login#reset=' +
              value;
          // Keep the response independent of account existence and SMTP latency.
          record('sending');
          void deliver(email, text).then((queue) => {
            record(queue ? 'accepted queue=' + queue : 'accepted');
          }).catch((error) => {
            const code = /^E[A-Z_]{1,32}$/.test(error?.code) ? error.code : 'unknown';
            const reply = Number.isInteger(error?.responseCode) ? error.responseCode : '';
            record(('failed ' + code + ' ' + reply).trim());
            try {
              db.prepare('DELETE FROM challenges WHERE digest=?').run(hash);
            } catch {
              console.error('Cannot clear mail challenge', ref);
            }
          });
        } else record('skipped');
        res.json({ ok: true, ref });
        return;
      }
      if (
        typeof password !== 'string' ||
        password.length < 10 ||
        password.length > 128
      )
        return fail(res, 400, 'رمز باید بین ۱۰ و ۱۲۸ نویسه باشد.');
      if (action === 'login') {
        if (!allowed('login:' + email, 10, 600000))
          return fail(res, 429, 'کمی بعد تلاش کنید.');
        const [salt, hash] = String(
          user?.password || secret() + ':' + secret(),
        ).split(':');
        const result = (await derive(password, salt, 64)) as Buffer;
        if (
          !user ||
          user.status !== 'active' ||
          !timingSafeEqual(result, Buffer.from(hash, 'hex')) ||
          !db
            .prepare(
              "SELECT 1 FROM users WHERE uid=? AND password=? AND status='active'",
            )
            .get(user.uid, user.password)
        )
          return fail(res, 401, 'اطلاعات ورود صحیح نیست یا حساب قفل است.');
        const token = secret();
        db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(
          digest(token),
          user.uid,
          Date.now() + lifetime,
        );
        res
          .cookie('by_session', token, { ...cookie, maxAge: lifetime })
          .json({ ok: true });
        return;
      }
      const signup = action === 'verify';
      if (!signup && action !== 'reset') return fail(res);
      const code = String(req.body?.code || '');
      const token = String(req.body?.token || '');
      const hash = signup ? digest(email + ':' + code) : digest(token);
      const challenge = signup
        ? db
            .prepare(
              "UPDATE challenges SET attempts=attempts+1 WHERE email=? AND purpose='register' AND attempts<5 RETURNING digest",
            )
            .get(email)
        : db
            .prepare(
              "SELECT digest FROM challenges WHERE digest=? AND purpose='forgot'",
            )
            .get(hash);
      if (challenge?.digest !== hash) return fail(res);
      const salt = secret();
      const encoded =
        salt +
        ':' +
        ((await derive(password, salt, 64)) as Buffer).toString('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare(
            'DELETE FROM challenges WHERE digest=? AND expires>? RETURNING email',
          )
          .get(hash, Date.now());
        if (!row) {
          db.exec('ROLLBACK');
          return fail(res);
        }
        if (signup) {
          const role =
            email === env.ADMIN_EMAIL?.trim().toLowerCase() ? 'admin' : 'user';
          db.prepare(
            'INSERT INTO users(uid,email,password,role,createdAt) VALUES(?,?,?,?,?)',
          ).run(randomUUID(), email, encoded, role, Date.now());
        } else {
          db.prepare(
            "UPDATE users SET password=? WHERE email=? AND status='active'",
          ).run(encoded, row.email);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      res.json({ ok: true });
    } catch {
      fail(res, 500, 'عملیات انجام نشد.');
    }
  });
  app.get('/api/admin/users', requireAdmin, (_req, res) =>
    res.json(
      db
        .prepare(
          'SELECT uid,email,role,status,createdAt FROM users ORDER BY createdAt DESC',
        )
        .all(),
    ),
  );
  app.all(
    '/api/admin/users/:uid',
    requireAdmin,
    (req: AuthenticatedRequest, res) => {
      const uid = String(req.params.uid);
      if (uid === req.authUser!.uid) return fail(res, 403);
      let result;
      if (req.method === 'DELETE')
        result = db.prepare('DELETE FROM users WHERE uid=?').run(uid);
      else if (
        req.method === 'PATCH' &&
        ['active', 'disabled'].includes(req.body?.status)
      )
        result = db
          .prepare('UPDATE users SET status=? WHERE uid=?')
          .run(req.body.status, uid);
      else if (
        req.method === 'PATCH' &&
        ['user', 'admin'].includes(req.body?.role)
      )
        result = db
          .prepare('UPDATE users SET role=? WHERE uid=?')
          .run(req.body.role, uid);
      else return fail(res);
      if (!result.changes) return fail(res, 404);
      evict(uid);
      res.json({ ok: true });
    },
  );
}
