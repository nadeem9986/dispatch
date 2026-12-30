'use strict';
// The admin key can be guessed at if nothing counts the misses. Ten misses in fifteen
// minutes and the caller waits. The count is per caller, and the caller has to be the
// address the proxy in front of the app saw: the leftmost X-Forwarded-For entry is
// whatever the caller wrote, so a fresh one per try bought a fresh budget every time.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3936;
const KEY = 'limit-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-limit-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('a caller cannot buy a fresh budget by writing a new first X-Forwarded-For entry', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DATA_FILE: DATA },
    stdio: 'ignore',
  });
  try {
    await waitForServer();
    const base = `http://127.0.0.1:${PORT}`;
    const wrong = (first) => fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `${first}, 203.0.113.9` },
      body: JSON.stringify({ key: 'not-the-key' }),
    }).then((r) => r.status);

    const codes = [];
    for (let i = 0; i < 12; i += 1) codes.push(await wrong(`198.51.100.${i}`));

    assert.deepStrictEqual(codes.slice(0, 10), Array(10).fill(401), 'the first ten misses are a plain wrong key');
    assert.strictEqual(codes[10], 429, 'the eleventh miss waits, whatever the caller wrote in front of the real address');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
