'use strict';
// Three admin calls used to answer {"ok":true} for an id that named nothing: removing a
// driver that was not there, unassigning a stop that was not there, and making a fresh
// link for a driver that was not there - the last one handed over a token that opened to
// "expired". Each one says so now.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3937;
const KEY = 'missing-id-key';
const DATA = path.join(os.tmpdir(), 'dispatch-missing-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('an id that names nothing is not answered with ok', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });

    assert.strictEqual((await post('/api/driver/delete', { id: 'nosuchdriver' })).status, 404, 'removing a driver that is not there says not found');
    assert.strictEqual((await post('/api/unassign', { id: 'nosuchstop' })).status, 404, 'unassigning a stop that is not there says not found');
    const link = await post('/api/newlink', { driverId: 'nosuchdriver' });
    assert.strictEqual(link.status, 404, 'a link is not minted for a driver that is not there');
    assert.strictEqual((await link.json()).token, undefined, 'no token comes back');

    // and the same three still work for an id that names something
    const added = await post('/api/driver', { name: 'Ravi' });
    assert.strictEqual(added.status, 200);
    const state = await fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());
    const driver = state.drivers.find((d) => d.name === 'Ravi');
    assert.ok(driver, 'the driver was added');
    assert.strictEqual((await post('/api/newlink', { driverId: driver.id })).status, 200, 'a real driver still gets a link');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
