import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const LOCAL_COOKIE = 'bourseyar_session';
export const LOGGED_OUT_COOKIE = 'bourseyar_logged_out';
const SESSION_SECONDS = 8 * 60 * 60;
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}\.[0-9a-f]{64}$/;

export class AuthStore {
  private readonly sessions = new Map<string, number>();
  private readonly attempts = new Map<string, number[]>();
  private readonly sessionKey = crypto.randomBytes(32);
  private readonly adminUser: string;
  private readonly adminPassword: string;

  constructor() {
    this.adminUser = (process.env.BOURSEYAR_ADMIN_USER || 'admin').trim() || 'admin';
    this.adminPassword = process.env.BOURSEYAR_ADMIN_PASSWORD || 'admin12345678';
  }

  private sign(token: string): string {
    return crypto.createHmac('sha256', this.sessionKey).update(token).digest('hex');
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  accepts(username: string, password: string): boolean {
    const uA = Buffer.from(username, 'utf8');
    const uB = Buffer.from(this.adminUser, 'utf8');
    const pA = Buffer.from(password, 'utf8');
    const pB = Buffer.from(this.adminPassword, 'utf8');
    const userOk = uA.length === uB.length && crypto.timingSafeEqual(uA, uB);
    const passOk = pA.length === pB.length && crypto.timingSafeEqual(pA, pB);
    return userOk && passOk;
  }

  reserveAttempt(client: string): boolean {
    const now = Date.now();
    const cutoff = now - ATTEMPT_WINDOW_MS;
    let total = 0;
    for (const [k, list] of this.attempts) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length) {
        this.attempts.set(k, fresh);
        total += fresh.length;
      } else {
        this.attempts.delete(k);
      }
    }
    const localList = this.attempts.get(client) ?? [];
    if (total >= 60 || localList.length >= 8) return false;
    localList.push(now);
    this.attempts.set(client, localList);
    return true;
  }

  startSession(client: string, previousCookie?: string): string {
    const now = Date.now();
    for (const [hash, expires] of this.sessions) {
      if (expires <= now) this.sessions.delete(hash);
    }
    if (previousCookie) {
      const prev = this.signedToken(previousCookie);
      if (prev) this.sessions.delete(this.hashToken(prev));
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(this.hashToken(token), now + SESSION_SECONDS * 1000);
    this.attempts.delete(client);
    return `${token}.${this.sign(token)}`;
  }

  signedToken(cookie?: string): string | null {
    if (!cookie || !TOKEN_PATTERN.test(cookie)) return null;
    const [token, sig] = cookie.split('.');
    const expected = this.sign(token);
    const a = Buffer.from(sig, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return token;
    return null;
  }

  authenticated(cookie?: string): boolean {
    const token = this.signedToken(cookie);
    if (!token) return false;
    const expires = this.sessions.get(this.hashToken(token));
    if (!expires || expires <= Date.now()) {
      this.sessions.delete(this.hashToken(token));
      return false;
    }
    return true;
  }

  logout(cookie?: string): void {
    const token = this.signedToken(cookie);
    if (token) this.sessions.delete(this.hashToken(token));
  }
}

export function authMiddleware(auth: AuthStore) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');

    const reqPath = req.path;
    const method = req.method;

    if (
      reqPath.startsWith('/static/') ||
      reqPath === '/api/health' ||
      (reqPath === '/login' && (method === 'GET' || method === 'HEAD' || method === 'POST')) ||
      (reqPath === '/logout' && method === 'POST')
    ) {
      next();
      return;
    }

    const cookie = req.cookies?.[LOCAL_COOKIE] as string | undefined;
    if (auth.authenticated(cookie)) {
      next();
      return;
    }

    // In AI Studio preview (when BOURSEYAR_REQUIRE_AUTH is not '1'), auto-start a session
    // unless the user explicitly clicked Logout.
    const requireAuth = process.env.BOURSEYAR_REQUIRE_AUTH === '1';
    const loggedOut = req.cookies?.[LOGGED_OUT_COOKIE] === '1';
    if (!requireAuth && !loggedOut) {
      const token = auth.startSession(req.ip || 'local', cookie);
      res.cookie(LOCAL_COOKIE, token, {
        maxAge: SESSION_SECONDS * 1000,
        httpOnly: true,
        sameSite: 'lax',
      });
      next();
      return;
    }

    if (reqPath.startsWith('/api/') || (method !== 'GET' && method !== 'HEAD')) {
      res.status(401).json({ detail: 'برای ادامه وارد بورس‌یار شوید.' });
      return;
    }
    res.redirect(303, '/login');
  };
}
