'use strict';
// A stop can carry a photo or a voice note that was uploaded first. The upload id used to
// be stored exactly as it arrived, so a stop could point at a photo that was never
// uploaded: the driver's page then showed a broken image, and the sweep could never free
// that id because a stop named it. An id that names no upload is refused now.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3939;
const KEY = 'media-test-key';
const DATA = path.join(os.tmpdir(), 'dispatch-media-' + process.pid + '.json');

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('a stop cannot point at a photo or a voice note that was never uploaded', async () => {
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

    const unknown = await post('/api/delivery', { address: '12 MG Road', customer: 'Asha', photoId: 'aaaaaaaaaa' });
    assert.strictEqual(unknown.status, 400, 'a photo id that names no upload is refused');
    assert.match((await unknown.json()).error, /photo/, 'the answer says which one');

    const noAudio = await post('/api/delivery', { address: '12 MG Road', customer: 'Asha', audioId: 'bbbbbbbbbb' });
    assert.strictEqual(noAudio.status, 400, 'a voice note id that names no upload is refused too');

    // a real upload is still attached
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5f0000000049454e44ae426082', 'hex');
    const up = await fetch(base + '/api/media?kind=photo', { method: 'POST', headers: { 'content-type': 'image/png', cookie }, body: png }).then((r) => r.json());
    assert.match(up.id || '', /^[a-f0-9]{10}$/, 'the upload came back with an id');
    assert.strictEqual((await post('/api/delivery', { address: '12 MG Road', customer: 'Asha', photoId: up.id })).status, 200, 'a stop with a real photo is added');

    const state = await fetch(base + '/api/state', { headers: { cookie } }).then((r) => r.json());
    assert.deepStrictEqual(state.deliveries.map((d) => d.photoId), [up.id], 'the stop carries the photo it was given');
    assert.strictEqual((await fetch(`${base}/api/media/${up.id}`, { headers: { cookie } })).status, 200, 'and the photo can be read back');
  } finally {
    child.kill();
    fs.rmSync(DATA, { force: true });
  }
});
