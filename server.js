// Dispatch: tiny delivery manager. Zero dependencies. Node 18+.
const http = require('http'), fs = require('fs'), crypto = require('crypto'), path = require('path');
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TZ = process.env.TZ_NAME || 'Asia/Kolkata';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');

let db = { drivers: [], deliveries: [], links: [] };
// Storage: Postgres (Neon SQL-over-HTTP, no dependencies) when DATABASE_URL is set, else a JSON file.
const DB_URL = process.env.DATABASE_URL || '';
let sqlEndpoint = '';
if (DB_URL) { try { sqlEndpoint = 'https://' + new URL(DB_URL).hostname + '/sql'; } catch (e) { console.error('Bad DATABASE_URL'); } }
async function sql(query, params) {
  const r = await fetch(sqlEndpoint, { method: 'POST',
    headers: { 'content-type': 'application/json', 'Neon-Connection-String': DB_URL },
    body: JSON.stringify({ query, params: params || [] }) });
  if (!r.ok) throw new Error('sql ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function load() {
  if (sqlEndpoint) {
    await sql('create table if not exists kv (k text primary key, v jsonb not null, updated timestamptz default now())');
    const r = await sql("select v from kv where k = 'state'");
    if (r.rows && r.rows[0]) db = typeof r.rows[0].v === 'string' ? JSON.parse(r.rows[0].v) : r.rows[0].v;
    console.log('Loaded state from Postgres');
  } else { try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) {} }
}
let saving = false, dirty = false;
async function flush() {
  if (saving) return; saving = true;
  try {
    while (dirty) {
      dirty = false;
      const json = JSON.stringify(db);
      try {
        if (sqlEndpoint) await sql("insert into kv (k, v) values ('state', $1::jsonb) on conflict (k) do update set v = excluded.v, updated = now()", [json]);
        else { fs.writeFileSync(DATA + '.tmp', json); fs.renameSync(DATA + '.tmp', DATA); }
      } catch (e) { console.error('save failed', e.message); dirty = true; await new Promise(r => setTimeout(r, 2000)); }
    }
  } finally { saving = false; }
}
function save() { dirty = true; flush(); }
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
const id = () => crypto.randomBytes(5).toString('hex');
const token = () => crypto.randomBytes(24).toString('base64url');
function prune() {
  const cut = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  db.deliveries = db.deliveries.filter(d => d.date >= cut);
  db.links = db.links.filter(l => l.date >= cut);
  db.trash = (db.trash || []).filter(d => d.deletedAt >= Date.now() - 7 * 864e5);
}
const clip = (s, n) => String(s || '').trim().slice(0, n);

function authed(req) {
  if (!ADMIN_KEY) return true;
  const m = /(?:^|; )ak=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const a = Buffer.from(decodeURIComponent(m[1])), b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function body(req) {
  return new Promise(r => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch (e) { r({}); } });
  });
}
function send(res, code, obj, type) {
  res.writeHead(code, { 'content-type': type || 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function stats(driverId) {
  const t = today(), ds = db.deliveries.filter(d => d.date === t && d.driverId === driverId);
  return { total: ds.length, delivered: ds.filter(d => d.status === 'delivered').length,
    unreachable: ds.filter(d => d.status === 'unreachable').length, pending: ds.filter(d => d.status === 'pending').length };
}
function findLink(tok) {
  const l = db.links.find(x => x.token === tok);
  if (!l || l.date !== today()) return null; // expires at end of the day (TZ)
  const drv = db.drivers.find(d => d.id === l.driverId);
  return drv ? { l, drv } : null;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  try {
    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');
    // ---- driver (no login, token only)
    let m;
    if ((m = /^\/d\/([\w-]{20,})$/.exec(p)) && req.method === 'GET') {
      const f = findLink(m[1]);
      if (!f) return send(res, 410, fs.readFileSync(path.join(PUB, 'expired.html'), 'utf8'), 'text/html; charset=utf-8');
      return send(res, 200, fs.readFileSync(path.join(PUB, 'driver.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if ((m = /^\/api\/d\/([\w-]{20,})$/.exec(p)) && req.method === 'GET') {
      const f = findLink(m[1]); if (!f) return send(res, 410, { error: 'expired' });
      const list = db.deliveries.filter(d => d.date === today() && d.driverId === f.drv.id)
        .sort((a, b) => (a.seq || 1e9) - (b.seq || 1e9))
        .map(({ id, address, customer, phone, notes, status, seq }) => ({ id, address, customer, phone, notes, status, seq }));
      return send(res, 200, { driver: f.drv.name, deliveries: list });
    }
    if ((m = /^\/api\/d\/([\w-]{20,})\/status$/.exec(p)) && req.method === 'POST') {
      const f = findLink(m[1]); if (!f) return send(res, 410, { error: 'expired' });
      const b = await body(req);
      const d = db.deliveries.find(x => x.id === b.id && x.driverId === f.drv.id && x.date === today());
      if (!d || !['pending', 'delivered', 'unreachable'].includes(b.status)) return send(res, 400, { error: 'bad' });
      d.status = b.status; d.at = Date.now(); save();
      return send(res, 200, { ok: true });
    }
    // ---- admin
    if (p === '/login' && req.method === 'POST') {
      const b = await body(req);
      if (ADMIN_KEY && String(b.key || '').replace(/\s+/g, '') === ADMIN_KEY) {
        res.writeHead(200, { 'set-cookie': 'ak=' + encodeURIComponent(ADMIN_KEY) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure', 'content-type': 'application/json' });
        return res.end('{"ok":true}');
      }
      return send(res, 401, { error: 'wrong key' });
    }
    if (p === '/' || p === '/admin') {
      if (!authed(req)) return send(res, 200, fs.readFileSync(path.join(PUB, 'login.html'), 'utf8'), 'text/html; charset=utf-8');
      return send(res, 200, fs.readFileSync(path.join(PUB, 'admin.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (p.startsWith('/api/')) {
      if (!authed(req)) return send(res, 401, { error: 'auth' });
      prune();
      const t = today();
      if (p === '/api/state' && req.method === 'GET') {
        return send(res, 200, {
          date: t,
          drivers: db.drivers.map(d => ({ ...d, ...stats(d.id), link: (db.links.find(l => l.driverId === d.id && l.date === t) || {}).token || null })),
          deliveries: db.deliveries.filter(d => d.date === t),
          trash: (db.trash || []).map(({ id, customer, address, phone, deletedAt }) => ({ id, customer, address, phone, deletedAt }))
        });
      }
      const b = req.method === 'POST' ? await body(req) : {};
      if (p === '/api/driver' && req.method === 'POST') {
        const name = clip(b.name, 40); if (!name) return send(res, 400, { error: 'name' });
        db.drivers.push({ id: id(), name }); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/driver/delete' && req.method === 'POST') {
        db.drivers = db.drivers.filter(d => d.id !== b.id);
        db.links = db.links.filter(l => l.driverId !== b.id);
        db.deliveries.forEach(d => { if (d.driverId === b.id && d.status === 'pending') d.driverId = null; });
        save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery' && req.method === 'POST') {
        const address = clip(b.address, 200), customer = clip(b.customer, 80);
        if (!address || !customer) return send(res, 400, { error: 'address and customer needed' });
        db.deliveries.push({ id: id(), date: t, address, customer, phone: clip(b.phone, 20), notes: clip(b.notes, 300), driverId: null, status: 'pending' });
        save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery/delete' && req.method === 'POST') {
        const old = db.deliveries.find(d => d.id === b.id);
        if (old) { db.trash = db.trash || []; db.trash.push({ ...old, deletedAt: Date.now() }); }
        db.deliveries = db.deliveries.filter(d => d.id !== b.id); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery/restore' && req.method === 'POST') {
        db.trash = db.trash || [];
        const i = db.trash.findIndex(d => d.id === b.id);
        if (i < 0) return send(res, 404, { error: 'not found' });
        const d = db.trash.splice(i, 1)[0]; delete d.deletedAt; delete d.seq;
        d.driverId = null; d.status = 'pending'; d.date = t;
        db.deliveries.push(d); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/assign' && req.method === 'POST') {
        const drv = db.drivers.find(d => d.id === b.driverId);
        if (!drv || !Array.isArray(b.ids)) return send(res, 400, { error: 'bad' });
        const ids = new Set(b.ids), ord = {}; b.ids.forEach((x, i) => { ord[x] = i + 1; });
        db.deliveries.forEach(d => { if (d.date === t && ids.has(d.id)) { d.driverId = drv.id; d.seq = ord[d.id]; if (d.status !== 'pending' && b.reset) d.status = 'pending'; } });
        let l = db.links.find(x => x.driverId === drv.id && x.date === t);
        if (!l) { l = { token: token(), driverId: drv.id, date: t }; db.links.push(l); }
        save(); return send(res, 200, { token: l.token });
      }
      if (p === '/api/unassign' && req.method === 'POST') {
        const d = db.deliveries.find(x => x.id === b.id); if (d) { d.driverId = null; d.status = 'pending'; save(); }
        return send(res, 200, { ok: true });
      }
      if (p === '/api/newlink' && req.method === 'POST') { // revoke old link, make a fresh one
        db.links = db.links.filter(l => !(l.driverId === b.driverId && l.date === t));
        const l = { token: token(), driverId: b.driverId, date: t }; db.links.push(l); save();
        return send(res, 200, { token: l.token });
      }
    }
    send(res, 404, 'Not found', 'text/plain');
  } catch (e) { console.error(e); send(res, 500, { error: 'server' }); }
});
load().then(() => server.listen(PORT, () => console.log('Dispatch on :' + PORT + (ADMIN_KEY ? '' : ' (WARNING: no ADMIN_KEY set, admin is open)')))).catch(e => { console.error('Startup failed', e.message); process.exit(1); });
