'use strict';
// The driver page's Undo button sends a stop back to "pending". That is the only way a
// driver can fix a mis-tap, so it is pinned here: delivered, then pending again, and the
// stop is drawn as still to do.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3917;
const KEY = 'undo-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-undo-' + process.pid + '.json');

function start() {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA, TZ_NAME: 'Asia/Kolkata' },
    stdio: 'ignore',
  });
  return child;
}

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

async function run() {
  const child = start();
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    assert.strictEqual(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const admin = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body || {}) }).then((r) => r.json());
    const state = () => fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());

    await admin('/api/driver', { name: 'Ravi' });
    let s = await state();
    const driver = s.drivers[0];
    await admin('/api/delivery', { address: '12 MG Road', customer: 'Asha' });
    s = await state();
    const stop = s.deliveries[0];
    const { token } = await admin('/api/assign', { driverId: driver.id, ids: [stop.id] });
    const asDriver = (body) => fetch(`${base}/api/d/${token}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const mine = () => fetch(`${base}/api/d/${token}`).then((r) => r.json());

    assert.strictEqual((await asDriver({ id: stop.id, status: 'delivered' })).status, 200);
    assert.strictEqual((await mine()).deliveries[0].status, 'delivered');

    // Undo: the driver tapped the wrong stop.
    assert.strictEqual((await asDriver({ id: stop.id, status: 'pending' })).status, 200);
    const after = (await mine()).deliveries[0];
    assert.strictEqual(after.status, 'pending');
    assert.ok(after.at, 'the stop records when it was last touched');
  } finally {
    child.kill();
    try { fs.unlinkSync(DATA); } catch { /* nothing to clean */ }
  }
}

test('a driver can undo a delivered stop back to pending', run);
