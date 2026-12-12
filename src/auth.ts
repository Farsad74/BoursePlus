import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

export const BOOTSTRAP_ADMIN_EMAIL = 'farsad.zamani@gmail.com';
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const UID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export interface FirebaseAppletConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  name: string;
  idToken: string;
}

let cachedConfig: FirebaseAppletConfig | null = null;
let cachedCerts: Record<string, string> = {};
let certsExpiresAt = 0;

export function loadFirebaseConfig(): FirebaseAppletConfig {
  if (cachedConfig) return cachedConfig;
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  cachedConfig = JSON.parse(raw) as FirebaseAppletConfig;
  return cachedConfig;
}

function decodeJwtPart<T>(segment: string): T {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

async function fetchPublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (now < certsExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }
  const resp = await fetch(CERTS_URL, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) {
    throw new Error(`Failed to fetch Firebase public certs: HTTP ${resp.status}`);
  }
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = (await resp.json()) as Record<string, string>;
  certsExpiresAt = Date.now() + Math.max(60, Math.min(maxAgeSec, 86400)) * 1000;
  return cachedCerts;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid token format.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeJwtPart<Record<string, unknown>>(payloadB64);

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported token header.');
  }

  let certs = await fetchPublicCerts();
  let cert = certs[header.kid];
  if (!cert) {
    certsExpiresAt = 0;
    certs = await fetchPublicCerts();
    cert = certs[header.kid];
  }
  if (!cert) {
    throw new Error('Unknown signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signature = Buffer.from(sigB64, 'base64url');
  if (!verifier.verify(cert, signature)) {
    throw new Error('Invalid token signature.');
  }

  const { projectId } = loadFirebaseConfig();
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  const iat = typeof payload.iat === 'number' ? payload.iat : 0;
  const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : 0;
  const aud = payload.aud;
  const iss = payload.iss;
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const email = typeof payload.email === 'string' ? payload.email : '';
  const emailVerified = payload.email_verified === true;
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';

  if (exp <= nowSec) throw new Error('Token expired.');
  if (iat > nowSec + 300 || authTime > nowSec + 300) throw new Error('Token issued in the future.');
  if (aud !== projectId) throw new Error('Invalid token audience.');
  if (iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Invalid token issuer.');
  if (!UID_PATTERN.test(sub)) throw new Error('Invalid subject.');
  if (!emailVerified || !email) throw new Error('Verified email required.');

  return { uid: sub, email, name, idToken };
}

export function extractBearerToken(req: Request): string | null {
  const authz = req.headers.authorization;
  if (!authz || typeof authz !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authz.trim());
  return match ? match[1] : null;
}

export function securityHeadersMiddleware() {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  };
}
