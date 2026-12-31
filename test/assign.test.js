'use strict';
// Assigning a batch says how many stops it actually took. A tab left open while a stop is
// deleted on another device used to send that stop's id, have it dropped without a word,
// and still be handed the driver's link as if the whole batch had been assigned.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3940;
const KEY = 'assign-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-assign-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('an assignment says how many stops it took, and names the ones it could not find', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

    await post('/api/driver', { name: 'Ravi' });
    await post('/api/delivery', { address: '12 MG Road', customer: 'Asha' });
    await post('/api/delivery', { address: '14 MG Road', customer: 'Bilal' });
    const state = await fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());
    const driver = state.drivers.find((d) => d.name === 'Ravi');
    const ids = state.deliveries.map((d) => d.id);

    const both = await post('/api/assign', { driverId: driver.id, ids });
    assert.strictEqual(both.status, 200);
    assert.strictEqual(both.body.assigned, 2, 'both stops were assigned');
    assert.deepStrictEqual(both.body.missing, [], 'and nothing was reported missing');
    assert.ok(both.body.token, 'the link still comes back');

    const stale = await post('/api/assign', { driverId: driver.id, ids: [ids[0], 'nosuchstop'] });
    assert.strictEqual(stale.status, 200);
    assert.strictEqual(stale.body.assigned, 1, 'the stop that is there was assigned');
    assert.deepStrictEqual(stale.body.missing, ['nosuchstop'], 'and the one that is not is named');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
