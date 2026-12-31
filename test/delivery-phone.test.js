'use strict';
// The driver's Call button is a tel: link built from the delivery's phone. A number with no
// digits in it ("call me", "n/a") dials nothing, and the driver only finds out at the door.
// A phone that was given has to have digits; a delivery without one is still fine.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3941;
const KEY = 'phone-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-phone-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('a delivery phone with no digits in it is refused', async () => {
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

    const bogus = await post('/api/delivery', { address: '12 MG Road', customer: 'Asha', phone: 'call me' });
    assert.strictEqual(bogus.status, 400, 'a phone with no digits is refused');
    assert.match((await bogus.json()).error, /digits/);

    assert.strictEqual((await post('/api/delivery', { address: '12 MG Road', customer: 'Asha', phone: '+91 98864 91156' })).status, 200, 'a real number is kept');
    assert.strictEqual((await post('/api/delivery', { address: '14 MG Road', customer: 'Bilal' })).status, 200, 'and no phone at all is still fine');

    const state = await fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());
    assert.deepStrictEqual(state.deliveries.map((d) => d.phone), ['+91 98864 91156', ''], 'the number is stored as it was given');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
