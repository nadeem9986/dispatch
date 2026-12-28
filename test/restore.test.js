'use strict';
// A deleted delivery waits in "Recently deleted" for seven days and comes back exactly
// as it went in: same status, same driver, same stop number. That is what the README
// promises, so it is pinned here.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3935;
const KEY = 'restore-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-restore-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('a deleted delivery comes back with its status, driver and stop number', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const admin = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body || {}) }).then((r) => r.json());
    const state = () => fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());

    await admin('/api/driver', { name: 'Ravi' });
    await admin('/api/delivery', { address: '12 MG Road', customer: 'Asha' });
    let s = await state();
    const driver = s.drivers[0];
    const stop = s.deliveries[0];
    const { token } = await admin('/api/assign', { driverId: driver.id, ids: [stop.id] });
    // the stop number is handed out by the assign call, so it is read after it
    const assigned = (await state()).deliveries.find((d) => d.id === stop.id);
    assert.ok(Number.isInteger(assigned.seq), 'assign gave the stop a number');
    await fetch(`${base}/api/d/${token}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: stop.id, status: 'delivered' }) });

    await admin('/api/delivery/delete', { id: stop.id });
    s = await state();
    assert.strictEqual(s.deliveries.length, 0, 'the stop left the list');
    assert.strictEqual(s.trash.length, 1, 'and is in recently deleted');

    await admin('/api/delivery/restore', { id: stop.id });
    s = await state();
    const back = s.deliveries.find((d) => d.id === stop.id);
    assert.ok(back, 'the stop is back');
    assert.strictEqual(back.status, 'delivered');
    assert.strictEqual(back.driverId, driver.id);
    assert.strictEqual(back.seq, assigned.seq);
    assert.strictEqual(s.trash.length, 0, 'and left the trash');
  } finally {
    child.kill();
    try { fs.unlinkSync(DATA); } catch { /* nothing to clean */ }
  }
});

test('deleting a stop that is not there says so, and the trash never holds it twice', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body || {}) });
    const state = () => fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());

    await post('/api/delivery', { address: '4 Church Street', customer: 'Bela' });
    const stop = (await state()).deliveries[0];
    assert.strictEqual((await post('/api/delivery/delete', { id: stop.id })).status, 200);
    // A second press, or the same stop deleted from another tab, used to answer ok.
    assert.strictEqual((await post('/api/delivery/delete', { id: stop.id })).status, 404);
    assert.strictEqual((await state()).trash.length, 1, 'one copy in recently deleted, not two');
  } finally {
    child.kill();
    try { fs.unlinkSync(DATA); } catch { /* nothing to clean */ }
  }
});
