import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { MarketSettings } from './schemas.js';

export const databasePath = path.resolve(
  process.env.DB_PATH || 'data/market.db',
);
mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(databasePath);
db.exec(`
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(
 uid TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
 role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', createdAt INTEGER NOT NULL,
 settings TEXT, activity TEXT, pinned TEXT
);
CREATE TABLE IF NOT EXISTS preferences(
 uid TEXT REFERENCES users(uid) ON DELETE CASCADE, name TEXT, value TEXT NOT NULL, PRIMARY KEY(uid,name)
);
CREATE TABLE IF NOT EXISTS sessions(
 digest TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_owner ON sessions(uid);
CREATE TABLE IF NOT EXISTS challenges(
 email TEXT, purpose TEXT, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, attempts INTEGER DEFAULT 0,
 PRIMARY KEY(email,purpose)
);
CREATE TABLE IF NOT EXISTS limits(bucket TEXT PRIMARY KEY, hits INTEGER, expires INTEGER);
CREATE TRIGGER IF NOT EXISTS revoke_account AFTER UPDATE OF password,status,role ON users BEGIN
 DELETE FROM sessions WHERE uid=NEW.uid;
 DELETE FROM challenges WHERE email=NEW.email;
END;
CREATE TRIGGER IF NOT EXISTS remove_challenges AFTER DELETE ON users BEGIN
 DELETE FROM challenges WHERE email=OLD.email;
END;
`);
export interface PersistedWorkspaceSettings extends MarketSettings {
  ownerId: string;
}
export function fetchWorkspaceSettings(
  uid: string,
): PersistedWorkspaceSettings | null {
  const row = db.prepare('SELECT settings FROM users WHERE uid=?').get(uid);
  return row?.settings ? JSON.parse(String(row.settings)) : null;
}
export function commitWorkspaceSettings(
  uid: string,
  settings: PersistedWorkspaceSettings,
) {
  if (
    !db
      .prepare("UPDATE users SET settings=? WHERE uid=? AND status='active'")
      .run(JSON.stringify(settings), uid).changes
  )
    throw Error('Inactive account');
}
