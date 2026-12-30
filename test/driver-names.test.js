'use strict';
// Two drivers with the same name cannot be told apart: the list shows two identical
// rows, the assignment dropdown shows two identical options, and a stop handed to
// "Ravi" could be the other one. A second driver with a name already on the list is
// refused, and the answer says why.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3938;
const KEY = 'names-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-names-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('a second driver with a name already on the list is refused', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const add = (name) => fetch(base + '/api/driver', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ name }) });

    assert.strictEqual((await add('Ravi')).status, 200, 'the first Ravi is added');
    const again = await add('Ravi');
    assert.strictEqual(again.status, 409, 'a second Ravi is refused');
    assert.match((await again.json()).error, /Ravi/, 'the answer names the driver it refused');

    assert.strictEqual((await add('  ravi ')).status, 409, 'the same name in another case or with spaces is the same name');
    assert.strictEqual((await add('Ravi K')).status, 200, 'a name that only starts the same is a different driver');

    const state = await fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());
    assert.deepStrictEqual(state.drivers.map((d) => d.name), ['Ravi', 'Ravi K'], 'the list holds one of each');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
