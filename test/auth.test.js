'use strict';
// The admin API is behind the login, and logging out has to kill the session on the
// server: clearing the cookie alone would leave a working token behind for anyone who
// kept a copy of it.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3933;
const KEY = 'auth-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-auth-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('the admin API needs the login, and logging out revokes the session', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    assert.strictEqual((await fetch(base + '/api/state')).status, 401);
    assert.strictEqual((await fetch(base + '/api/driver', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' })).status, 401);

    const wrong = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'nope' }) });
    assert.strictEqual(wrong.status, 401);

    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    assert.strictEqual(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^ak=/);
    assert.strictEqual((await fetch(base + '/api/state', { headers: { cookie } })).status, 200);

    assert.strictEqual((await fetch(base + '/logout', { method: 'POST', headers: { cookie } })).status, 200);
    // The same cookie, which was working a moment ago, is now refused.
    assert.strictEqual((await fetch(base + '/api/state', { headers: { cookie } })).status, 401);
  } finally {
    child.kill();
    try { fs.unlinkSync(DATA); } catch { /* nothing to clean */ }
  }
});
