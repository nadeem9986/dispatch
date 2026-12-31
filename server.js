// Dispatch: tiny delivery manager. Zero dependencies. Node 18+.
const http = require('http'), fs = require('fs'), crypto = require('crypto'), path = require('path');
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TZ = process.env.TZ_NAME || 'Asia/Kolkata';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');

let db = { drivers: [], deliveries: [], links: [], sessions: [] };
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
    await sql('create table if not exists media (id text primary key, kind text not null, mime text not null, data text not null, created timestamptz default now())');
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
// How long a finished delivery stays in the active lists. Nothing is deleted when it ages out;
// it just moves behind the "older" view. Deliveries still to do never age out.
const WINDOW_MS = Math.max(1, Number(process.env.ACTIVE_HOURS || 24)) * 36e5;
const BUILD = '2026-12-26';
// The zone's offset right now, in minutes, so an old row's date is read as midnight
// where the app writes dates: TZ_NAME can be set to something other than IST.
const TZ_OFFSET_MIN = (() => {
  const now = new Date();
  const asZone = new Date(now.toLocaleString('en-US', { timeZone: TZ }));
  const asUtc = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' }));
  return Math.round((asZone - asUtc) / 60000);
})();
const born = d => d.createdAt || (d.date ? Date.parse(d.date + 'T00:00:00Z') - TZ_OFFSET_MIN * 60000 : 0); // old rows only carry a date
const touched = d => Math.max(born(d), d.at || 0);
const inWindow = (d, cut) => !!(d.status === 'pending' || touched(d) >= cut); // still to do never ages out, picked up or not
const id = () => crypto.randomBytes(5).toString('hex');
const token = () => crypto.randomBytes(24).toString('base64url');
function prune() {
  // deliveries and driver links are permanent: nothing is removed by date
  const keep = [], gone = [];
  (db.trash || []).forEach(d => (d.deletedAt >= Date.now() - 7 * 864e5 ? keep : gone).push(d));
  db.trash = keep;
  gone.forEach(d => { mediaDel(d.photoId); mediaDel(d.audioId); });
  if (db.sessions) db.sessions = db.sessions.filter(s => s.created > Date.now() - SESSION_MS);
  if (Date.now() - lastSweep > 36e5) { lastSweep = Date.now(); sweepMedia(); }
}
// ---- photo / voice note storage (separate from the main state, loaded lazily)
let lastSweep = 0;
const MEDIA_DIR = path.join(path.dirname(DATA), 'media');
const MID = /^[a-f0-9]{10}$/;
// What a phone actually sends for a photo or a voice note. SVG is deliberately absent.
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif']);
const AUDIO_TYPES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-m4a', 'audio/aac', 'audio/3gpp']);
async function mediaPut(mid, kind, mime, buf) {
  if (sqlEndpoint) await sql('insert into media (id, kind, mime, data) values ($1,$2,$3,$4)', [mid, kind, mime, buf.toString('base64')]);
  else { fs.mkdirSync(MEDIA_DIR, { recursive: true }); fs.writeFileSync(path.join(MEDIA_DIR, mid), JSON.stringify({ kind, mime, data: buf.toString('base64'), created: Date.now() })); }
}
async function mediaGet(mid) {
  if (!MID.test(mid || '')) return null;
  if (sqlEndpoint) { const r = await sql('select mime, data from media where id = $1', [mid]); const x = r.rows && r.rows[0]; return x ? { mime: x.mime, buf: Buffer.from(x.data, 'base64') } : null; }
  try { const x = JSON.parse(fs.readFileSync(path.join(MEDIA_DIR, mid), 'utf8')); return { mime: x.mime, buf: Buffer.from(x.data, 'base64') }; } catch (e) { return null; }
}
function mediaDel(mid) {
  if (!MID.test(mid || '')) return;
  if (sqlEndpoint) sql('delete from media where id = $1', [mid]).catch(e => console.error('media del', e.message));
  else fs.unlink(path.join(MEDIA_DIR, mid), () => {});
}
async function sweepMedia() { // remove uploads never attached to a delivery (older than a day)
  try {
    const used = new Set(); [].concat(db.deliveries, db.trash || []).forEach(d => { if (d.photoId) used.add(d.photoId); if (d.audioId) used.add(d.audioId); });
    if (sqlEndpoint) await sql("delete from media where created < now() - interval '1 day' and not (id = any($1::text[]))", [[...used]]);
    else if (fs.existsSync(MEDIA_DIR)) fs.readdirSync(MEDIA_DIR).forEach(f => { const fp = path.join(MEDIA_DIR, f); if (!used.has(f) && Date.now() - fs.statSync(fp).mtimeMs > 864e5) fs.unlinkSync(fp); });
  } catch (e) { console.error('sweep', e.message); }
}
function raw(req, max) {
  return new Promise(r => { const c = []; let n = 0;
    req.on('data', x => { n += x.length; if (n > max) { req.destroy(); r(null); } else c.push(x); });
    req.on('end', () => r(Buffer.concat(c))); req.on('error', () => r(null)); });
}
function sendMedia(res, m) {
  if (!m) return send(res, 404, { error: 'gone' });
  res.writeHead(200, { 'content-type': m.mime, 'content-length': m.buf.length, 'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff', 'content-disposition': 'inline' }); res.end(m.buf);
}
const clip = (s, n) => String(s || '').trim().slice(0, n);

// Login attempts per caller, so a short admin key cannot be guessed by trying it
// thousands of times. Ten misses in fifteen minutes and that caller waits.
const TRIES = new Map(); // caller -> { count, first }
const TRY_LIMIT = 10, TRY_WINDOW = 15 * 60 * 1000;
function callerOf(req) {
  // The last entry is the address the proxy in front of the app saw. The first one is
  // whatever the caller wrote in the header, so reading it let a guesser send a new
  // value per try and never run out of attempts.
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : ((req.socket && req.socket.remoteAddress) || 'unknown');
}
function tooManyTries(caller) {
  const now = Date.now();
  const entry = TRIES.get(caller);
  if (!entry || now - entry.first > TRY_WINDOW) { TRIES.delete(caller); return false; }
  return entry.count >= TRY_LIMIT;
}
function noteTry(caller, ok) {
  const now = Date.now();
  if (ok) { TRIES.delete(caller); return; }
  const entry = TRIES.get(caller);
  if (!entry || now - entry.first > TRY_WINDOW) TRIES.set(caller, { count: 1, first: now });
  else entry.count += 1;
}

// The cookie's Max-Age, and the session's own life: a session the browser has
// already dropped must not still open the admin page.
const SESSION_MS = 30 * 864e5;
function authed(req) {
  if (!ADMIN_KEY) return true;
  const m = /(?:^|; )ak=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  let given;
  try { given = Buffer.from(decodeURIComponent(m[1])); } catch (e) { return false; }
  // The cookie holds a session token, not the admin key: a leaked cookie is one
  // session to drop, not the password to the whole app.
  const fresh = Date.now() - SESSION_MS;
  return (db.sessions || []).some(s => {
    if (!(s.created > fresh)) return false; // outlived its cookie; nobody has pruned it yet
    const held = Buffer.from(s.token);
    return held.length === given.length && crypto.timingSafeEqual(held, given);
  });
}
function body(req) {
  return new Promise(r => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) req.destroy(); });
    // A body of "null" parses to null, and every caller reads a property off it: that
    // answered 500 with a TypeError instead of the 400/401 the request deserved.
    req.on('end', () => { try { r(JSON.parse(s || '{}') || {}); } catch (e) { r({}); } });
  });
}
function send(res, code, obj, type) {
  res.writeHead(code, { 'content-type': type || 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function stats(driverId) {
  const ds = db.deliveries.filter(d => d.driverId === driverId);
  return { total: ds.length, delivered: ds.filter(d => d.status === 'delivered').length,
    unreachable: ds.filter(d => d.status === 'unreachable').length, pending: ds.filter(d => d.status === 'pending').length };
}
function findLink(tok) {
  const l = db.links.find(x => x.token === tok);
  if (!l) return null; // link stays valid until the admin regenerates it or removes the driver
  const drv = db.drivers.find(d => d.id === l.driverId);
  return drv ? { l, drv } : null;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  try {
    if (p === '/healthz') return send(res, 200, 'ok ' + BUILD, 'text/plain');
    // ---- driver (no login, token only)
    let m;
    if ((m = /^\/d\/([\w-]{20,})$/.exec(p)) && req.method === 'GET') {
      const f = findLink(m[1]);
      if (!f) return send(res, 410, fs.readFileSync(path.join(PUB, 'expired.html'), 'utf8'), 'text/html; charset=utf-8');
      return send(res, 200, fs.readFileSync(path.join(PUB, 'driver.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if ((m = /^\/api\/d\/([\w-]{20,})$/.exec(p)) && req.method === 'GET') {
      const f = findLink(m[1]); if (!f) return send(res, 410, { error: 'expired' });
      const cut = Date.now() - WINDOW_MS, older = u.searchParams.get('older') === '1';
      const mine = db.deliveries.filter(d => d.driverId === f.drv.id);
      const list = mine.filter(d => inWindow(d, cut) !== older) // older=1 asks for the finished ones that have aged out
        .sort((a, b) => older ? ((b.at || 0) - (a.at || 0))
          : (((a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1)) || ((a.seq || 1e9) - (b.seq || 1e9))))
        .map(({ id, address, customer, phone, notes, status, seq, photoId, audioId, createdAt, at, date }) => ({ id, address, customer, phone, notes, status, seq, photoId, audioId, createdAt, at, date }));
      return send(res, 200, { driver: f.drv.name, deliveries: list, olderCount: mine.filter(d => !inWindow(d, cut)).length, windowHours: WINDOW_MS / 36e5 });
    }
    if ((m = /^\/api\/d\/([\w-]{20,})\/media\/([a-f0-9]{10})$/.exec(p)) && req.method === 'GET') {
      const f = findLink(m[1]); if (!f) return send(res, 410, { error: 'expired' });
      if (!db.deliveries.some(x => x.driverId === f.drv.id && (x.photoId === m[2] || x.audioId === m[2]))) return send(res, 404, { error: 'gone' });
      return sendMedia(res, await mediaGet(m[2]));
    }
    if ((m = /^\/api\/d\/([\w-]{20,})\/status$/.exec(p)) && req.method === 'POST') {
      const f = findLink(m[1]); if (!f) return send(res, 410, { error: 'expired' });
      const b = await body(req);
      const d = db.deliveries.find(x => x.id === b.id && x.driverId === f.drv.id);
      if (!d || !['pending', 'delivered', 'unreachable'].includes(b.status)) return send(res, 400, { error: 'bad' });
      d.status = b.status; d.at = Date.now(); save();
      return send(res, 200, { ok: true });
    }
    // ---- admin
    if (p === '/login' && req.method === 'POST') {
      const caller = callerOf(req);
      if (ADMIN_KEY && tooManyTries(caller)) return send(res, 429, { error: 'too many tries, wait a few minutes' });
      const b = await body(req);
      const right = ADMIN_KEY && String(b.key || '').replace(/\s+/g, '') === ADMIN_KEY;
      noteTry(caller, right);
      if (right) {
        const session = { token: token(), created: Date.now() };
        db.sessions = (db.sessions || []).filter(s => s.created > Date.now() - SESSION_MS);
        db.sessions.push(session); save();
        res.writeHead(200, { 'set-cookie': 'ak=' + encodeURIComponent(session.token) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure', 'content-type': 'application/json' });
        return res.end('{"ok":true}');
      }
      return send(res, 401, { error: 'wrong key' });
    }
    if (p === '/logout' && req.method === 'POST') {
      // Drop this session from the server as well as the browser: clearing only the
      // cookie would leave a working token behind for anyone who kept a copy of it.
      const ck = /(?:^|; )ak=([^;]+)/.exec(req.headers.cookie || '');
      let given = '';
      if (ck) { try { given = decodeURIComponent(ck[1]); } catch (e) { given = ''; } }
      if (given) { db.sessions = (db.sessions || []).filter(s => s.token !== given); save(); }
      res.writeHead(200, { 'set-cookie': 'ak=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure', 'content-type': 'application/json' });
      return res.end('{"ok":true}');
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
        const cut = Date.now() - WINDOW_MS, live = db.deliveries.filter(d => inWindow(d, cut));
        return send(res, 200, {
          cutoff: cut,
          windowHours: WINDOW_MS / 36e5,
          drivers: db.drivers.map(d => ({ ...d, ...stats(d.id), link: (db.links.find(l => l.driverId === d.id) || {}).token || null,
            older: db.deliveries.filter(x => x.driverId === d.id && !inWindow(x, cut)).length })),
          deliveries: live,
          olderCount: db.deliveries.length - live.length,
          trash: (db.trash || []).map(({ id, customer, address, phone, deletedAt }) => ({ id, customer, address, phone, deletedAt }))
        });
      }
      if (p === '/api/older' && req.method === 'GET') { // everything that has aged out of the lists, on demand
        const cut = Date.now() - WINDOW_MS;
        return send(res, 200, { cutoff: cut, deliveries: db.deliveries.filter(d => !inWindow(d, cut)) });
      }
      if (p === '/api/media' && req.method === 'POST') {
        const kind = u.searchParams.get('kind') === 'audio' ? 'audio' : 'photo';
        const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        // A named list, not "anything image/*": image/svg+xml is a document that can
        // carry script, and it would run on this origin when the photo link is opened.
        if (!(kind === 'audio' ? AUDIO_TYPES : PHOTO_TYPES).has(mime)) return send(res, 400, { error: 'bad type' });
        const buf = await raw(req, 1.5e6); if (!buf || !buf.length) return send(res, 413, { error: 'too big' });
        const mid = id(); await mediaPut(mid, kind, mime, buf); return send(res, 200, { id: mid });
      }
      if ((m = /^\/api\/media\/([a-f0-9]{10})$/.exec(p)) && req.method === 'GET') return sendMedia(res, await mediaGet(m[1]));
      const b = req.method === 'POST' ? await body(req) : {};
      if (p === '/api/driver' && req.method === 'POST') {
        const name = clip(b.name, 40); if (!name) return send(res, 400, { error: 'name' });
        // Two drivers with one name cannot be told apart: the list shows two identical
        // rows, the dropdown two identical options, and a stop handed to "Ravi" could be
        // the other one. The name is compared the way a person reads it, without case.
        if (db.drivers.some(d => d.name.toLowerCase() === name.toLowerCase())) {
          return send(res, 409, { error: 'There is already a driver called ' + name + '.' });
        }
        db.drivers.push({ id: id(), name }); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/driver/delete' && req.method === 'POST') {
        const gone = db.drivers.find(d => d.id === b.id); // before the list is filtered
        // A second tab, or a second press, gets told nothing was removed. Saying ok here
        // read as "the driver is gone" when the id never named one.
        if (!gone) return send(res, 404, { error: 'not found' });
        db.drivers = db.drivers.filter(d => d.id !== b.id);
        db.links = db.links.filter(l => l.driverId !== b.id);
        // Every stop goes back to unassigned, delivered ones included: a stop still
        // pointing at a driver who is gone is drawn under nobody and looks lost.
        // Who had it is kept on the stop, so removing a driver does not erase who
        // delivered what.
        db.deliveries.forEach(d => {
          if (d.driverId !== b.id) return;
          if (gone) d.lastDriver = gone.name;
          d.driverId = null;
          delete d.seq;
        });
        save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery' && req.method === 'POST') {
        const address = clip(b.address, 200), customer = clip(b.customer, 80);
        if (!address || !customer) return send(res, 400, { error: 'address and customer needed' });
        // The driver's Call button is built from this number. "call me" or "n/a" dials nothing,
        // and the driver only finds out at the door, so a phone that was given has to have
        // digits in it.
        const phone = clip(b.phone, 20);
        if (phone && !/[0-9]{3}/.test(phone)) return send(res, 400, { error: 'phone needs digits in it' });
        // A stop may carry a photo or a voice note that was uploaded first. An id that was
        // never uploaded used to be stored as it came, so the driver's page showed a broken
        // photo and the sweep could never free that id: a stop named it forever.
        const photoId = MID.test(b.photoId || '') ? b.photoId : undefined;
        const audioId = MID.test(b.audioId || '') ? b.audioId : undefined;
        if (photoId && !(await mediaGet(photoId))) return send(res, 400, { error: 'that photo was not uploaded' });
        if (audioId && !(await mediaGet(audioId))) return send(res, 400, { error: 'that voice note was not uploaded' });
        db.deliveries.push({ id: id(), date: t, createdAt: Date.now(), address, customer, phone, notes: clip(b.notes, 300), driverId: null, status: 'pending', photoId, audioId });
        save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery/delete' && req.method === 'POST') {
        const old = db.deliveries.find(d => d.id === b.id);
        // Saying ok for a stop that is not there let a second tab, or a second press,
        // believe it had deleted something. Nothing is written and the answer says so.
        if (!old) return send(res, 404, { error: 'not found' });
        db.trash = db.trash || []; db.trash.push({ ...old, deletedAt: Date.now() });
        db.deliveries = db.deliveries.filter(d => d.id !== b.id); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/delivery/restore' && req.method === 'POST') {
        db.trash = db.trash || [];
        const i = db.trash.findIndex(d => d.id === b.id);
        if (i < 0) return send(res, 404, { error: 'not found' });
        const d = db.trash.splice(i, 1)[0]; delete d.deletedAt;
        // comes back exactly as it went in: same status, and its driver and stop number if that driver still exists
        if (d.driverId && !db.drivers.some(x => x.id === d.driverId)) { d.driverId = null; delete d.seq; }
        if (!d.createdAt) d.createdAt = born(d);
        db.deliveries.push(d); save(); return send(res, 200, { ok: true });
      }
      if (p === '/api/assign' && req.method === 'POST') {
        const drv = db.drivers.find(d => d.id === b.driverId);
        if (!drv || !Array.isArray(b.ids)) return send(res, 400, { error: 'bad' });
        let next = 1; // stop numbers continue from the highest this driver already has, so batches never collide
        db.deliveries.forEach(d => { if (d.driverId === drv.id && d.seq >= next) next = d.seq + 1; });
        const assigned = [], missing = [];
        b.ids.forEach(x => {
          // A stale tab can send a stop that has been deleted since it was drawn. It is
          // counted here instead of dropped in silence: the admin was told the batch went
          // through and had no way to see that one of the stops was never assigned.
          const d = db.deliveries.find(y => y.id === x);
          if (!d) { missing.push(x); return; }
          const keep = d.driverId === drv.id && d.seq; // already this driver's stop: leave its number alone
          d.driverId = drv.id;
          if (!keep) d.seq = next++;
          if (d.status !== 'pending' && b.reset) d.status = 'pending';
          assigned.push(x);
        });
        let l = db.links.find(x => x.driverId === drv.id);
        if (!l) { l = { token: token(), driverId: drv.id, date: t }; db.links.push(l); }
        save(); return send(res, 200, { token: l.token, assigned: assigned.length, missing });
      }
      if (p === '/api/unassign' && req.method === 'POST') {
        const d = db.deliveries.find(x => x.id === b.id);
        if (!d) return send(res, 404, { error: 'not found' });
        d.driverId = null; delete d.seq; save(); // status is kept: a delivered one stays delivered
        return send(res, 200, { ok: true });
      }
      if (p === '/api/newlink' && req.method === 'POST') { // revoke old link, make a fresh one
        // A link names a driver. For an id that names none, the token opened to "expired"
        // the moment it was handed over, so nothing is made.
        if (!db.drivers.some(d => d.id === b.driverId)) return send(res, 404, { error: 'not found' });
        db.links = db.links.filter(l => l.driverId !== b.driverId);
        const l = { token: token(), driverId: b.driverId, date: t }; db.links.push(l); save();
        return send(res, 200, { token: l.token });
      }
    }
    send(res, 404, 'Not found', 'text/plain');
  } catch (e) { console.error(e); send(res, 500, { error: 'server' }); }
});
load().then(() => server.listen(PORT, () => console.log('Dispatch on :' + PORT + (ADMIN_KEY ? '' : ' (WARNING: no ADMIN_KEY set, admin is open)')))).catch(e => { console.error('Startup failed', e.message); process.exit(1); });
