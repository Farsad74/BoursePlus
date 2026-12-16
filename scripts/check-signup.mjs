import 'dotenv/config';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
if (!email) {
  console.error('ADMIN_EMAIL missing');
  process.exitCode = 1;
} else {
  console.log('ADMIN_EMAIL', email === 'farsad.zamani@gmail.com' ? 'matches' : 'different');
  const root = fileURLToPath(new URL('../', import.meta.url));
  let db;
  try {
    db = new DatabaseSync(resolve(root, process.env.DB_PATH || 'data/market.db'), { readOnly: true });
    const user = db.prepare('SELECT status, role FROM users WHERE email=?').get(email);
    const request = db.prepare("SELECT expires, attempts FROM challenges WHERE email=? AND purpose='register'").get(email);
    console.log('Account:', user ? user.status + ' / ' + user.role : 'not registered');
    console.log('Registration code:', !request ? 'no record'
      : request.expires <= Date.now() ? 'expired'
      : request.attempts >= 5 ? 'attempt limit reached' : 'pending');
    console.log('No email sent. No account changes.');
  } catch (error) {
    console.error('Cannot read signup status. Check DB_PATH and application root.', error.code);
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
