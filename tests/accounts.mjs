import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';

test('verified accounts, reset, admin controls and persistence', async (t) => {
  const dir = mkdtempSync(tmpdir() + '/by-');
  process.env.DB_PATH = dir + '/test.db';
  const admin = (process.env.ADMIN_EMAIL = 'admin@example.org'),
    email = 'user@example.org';
  const { installAuth } = await import('../dist/src/auth.js');
  const { db, commitWorkspaceSettings, fetchWorkspaceSettings } =
    await import('../dist/src/accounts.js');
  const { MarketStore } = await import('../dist/src/marketStore.js');
  const app = express(),
    mail = new Map();
  app.use(express.json());
  installAuth(
    app,
    () => {},
    async (to, text) => {
      if (to === 'fail@example.org')
        throw Object.assign(Error('secret'), { code: 'EAUTH', responseCode: 535 });
      mail.set(to, text);
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
    rmSync(dir, { recursive: true });
  });
  async function call(
    path,
    body,
    cookie = '',
    status = 200,
    method = body ? 'POST' : 'GET',
  ) {
    const res = await fetch(
      'http://127.0.0.1:' + server.address().port + '/api/' + path,
      {
        method,
        headers: {
          cookie,
          'X-Market': '1',
          'content-type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const data = await res.json();
    assert.equal(res.status, status, path + ' ' + JSON.stringify(data));
    return res.headers.get('set-cookie')?.split(';')[0] || data;
  }
  const failed = await call('auth/register', { email: 'fail@example.org' });
  const status = db.prepare('SELECT status FROM mail_events WHERE ref=?');
  assert.equal(status.get(failed.ref).status, 'failed EAUTH 535');
  assert.equal(db.prepare('SELECT * FROM challenges WHERE email=?').get('fail@example.org'), undefined);
  const password = 'sample-only-4276';
  async function create(email) {
    const request = await call('auth/register', { email });
    assert.equal(status.get(request.ref).status, 'accepted');
    const code = mail.get(email).split('\n').pop();
    await call('auth/verify', { email, password, code: '000000' }, '', 400);
    await call('auth/verify', { email, password, code });
    await call('auth/verify', { email, password, code }, '', 400);
    return call('auth/login', { email, password });
  }
  const a = await create(admin),
    u = await create(email);
  const { uid } = await call('auth/me', null, u);
  const preference = {
    owner: uid,
    name: 'market-alert-sound-match',
    value: 'true',
  };
  await call('auth/preferences', preference, a, 400, 'PUT');
  await call('auth/preferences', preference, u, 200, 'PUT');
  await call('auth/pin', { pinned: '123' }, u, 200, 'PUT');
  assert.equal((await call('auth/me', null, a)).pinned, null);
  assert.equal((await call('auth/me', null, u)).pinned, '123');
  const target = 'admin/users/' + uid;
  await call('admin/users', null, u, 403);
  await call(
    'admin/users/' + (await call('auth/me', null, a)).uid,
    null,
    a,
    403,
    'DELETE',
  );
  commitWorkspaceSettings(uid, {
    ownerId: uid,
    filters: [],
    holdings: [],
    revision: 2,
    drop_pct: 3,
  });
  assert.equal(fetchWorkspaceSettings(uid).revision, 2);
  await call(target, { status: 'disabled' }, a, 200, 'PATCH');
  await call('auth/me', null, u, 401);
  await call('auth/login', { email, password }, '', 401);
  await call(target, { status: 'active' }, a, 200, 'PATCH');
  await call('auth/me', null, u, 401);
  const old = await call('auth/login', { email, password });
  await call('auth/forgot', { email });
  const token = mail.get(email).split('#reset=')[1];
  const reset = { token, password: password + '2' };
  await call('auth/reset', reset);
  await call('auth/reset', reset, '', 400);
  await call('auth/me', null, old, 401);
  await call('auth/login', { email, password }, '', 401);
  const fresh = await call('auth/login', { email, password: reset.password });
  await call(target, null, a, 200, 'DELETE');
  await call('auth/me', null, fresh, 401);
  assert.equal(fetchWorkspaceSettings(uid), null);
  assert.equal(
    db.prepare('SELECT count(*) n FROM preferences WHERE uid=?').get(uid).n,
    0,
  );
  await call('auth/register', { email });
  db.prepare('UPDATE challenges SET expires=0 WHERE email=?').run(email);
  await call(
    'auth/verify',
    { email, password, code: mail.get(email).split('\n').pop() },
    '',
    400,
  );
  await call('auth/logout', {}, a);
  await call('auth/me', null, a, 401);
  const store = new MarketStore(process.env.DB_PATH);
  for (const price of [100, 120])
    store.saveMarketCapture([{ id: 1, l18: 'نماد', price }], new Date());
  store.close();
  assert.deepEqual(
    db
      .prepare('SELECT payload FROM market_archive ORDER BY poll_id')
      .all()
      .map((row) => JSON.parse(row.payload)[0].price),
    [100, 120],
  );
});
