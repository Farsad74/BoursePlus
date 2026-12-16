import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCredentials, KeyBudgetPool } from '../dist/src/brsapi.js';
import { mailReady } from '../dist/src/mail.js';
test('priority, distinct keys, exhaustion and provider cooldown', () => {
  const keys = loadCredentials({
    BRS_API_KEY: 'one',
    BRS_API_KEY_SECONDARY: 'two',
    BRS_API_KEY_BACKUP_1: 'two',
    BRS_API_KEY_BACKUP_2: 'three',
  });
  const pool = new KeyBudgetPool(keys, {
    primaryCapacity: 1,
    backupCapacity: 1,
  });
  assert.deepEqual(Object.keys(keys), ['primary', 'secondary', 'backup_2']);
  assert.equal(pool.reserveKey(), 'primary');
  assert.equal(pool.reserveKey(), 'secondary');
  pool.defer(60);
  assert.throws(() => pool.reserveKey());
  pool.unblockAllKeys();
  assert.equal(pool.reserveKey(), 'backup_2');
  assert.throws(() => pool.reserveKey());
});
test('SMTP requires a password for authenticated senders', () => {
  Object.assign(process.env, {
    SMTP_HOST: 'smtp.example.org',
    SMTP_USER: 'mail',
    SMTP_FROM: 'mail@example.org',
    APP_URL: 'https://example.org',
    SMTP_PASS: '',
  });
  assert.equal(mailReady(), false);
  process.env.SMTP_PASS = 'local-test';
  assert.equal(mailReady(), true);
});
