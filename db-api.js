// Pengganti Realtime Database: data di D1, file di KV, izin mengikuti database.rules.json.
import RULES from './rules.gen.js';

const PROJECT = 'stetecymasterfire';
const JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_BLOB = 9 * 1024 * 1024;

class Denied extends Error {}
class Miss extends Error { constructor(path) { super('miss'); this.path = path; } }
class Muted extends Error {}

// ---------- jeda sementara untuk tukang spam (grup, chat pribadi, komentar) ----------
export const MUTE_TABLES = [
  'CREATE TABLE IF NOT EXISTS chat_mute (uid TEXT PRIMARY KEY, until INTEGER)',
  'CREATE TABLE IF NOT EXISTS chat_hits (uid TEXT, at INTEGER, text TEXT)',
  'CREATE INDEX IF NOT EXISTS chat_hits_uid ON chat_hits (uid, at)'
];
let muteReady = false;
// Dipanggil setiap kali anggota biasa mencoba mengirim. Hasil 0 = boleh, selain itu = dijeda sampai waktu tsb.
// Kena jeda: 8 kiriman dalam 30 detik, atau teks yang sama 5 kali dalam 2 menit.
export async function spamGuard(env, uid, text) {
  if (!muteReady) { await env.DB.batch(MUTE_TABLES.map((s) => env.DB.prepare(s))); muteReady = true; }
  const db = (sql, ...a) => env.DB.prepare(sql).bind(...a);
  const now = Date.now();
  const row = await db('SELECT until FROM chat_mute WHERE uid=?', uid).first();
  if (row && row.until > now) return row.until;
  const clean = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);
  await env.DB.batch([db('DELETE FROM chat_hits WHERE at<?', now - 120000), db('INSERT INTO chat_hits VALUES (?,?,?)', uid, now, clean)]);
  const hit = await db('SELECT SUM(at>?) AS fast, SUM(text=?) AS same FROM chat_hits WHERE uid=?', now - 30000, clean, uid).first();
  let limit = 8;
  if ((hit?.fast || 0) >= 8) {
    const row2 = await db('SELECT data FROM profiles WHERE id=?', uid).first();
    let badges = {};
    try { badges = JSON.parse(row2.data).badges || {}; } catch {}
    limit = badges.tier3 === true ? 15 : badges.tier2 === true ? 12 : badges.tier1 === true ? 10 : 8;
  }
  if ((hit?.fast || 0) < limit && (hit?.same || 0) < 5) return 0;
  // Jeda berakhir bersamaan dengan timer reset chat grup (paling sebentar 10 menit)
  const saved = await db("SELECT data FROM records WHERE node='_meta' AND id='group'").first();
  let group = {};
  try { group = JSON.parse(saved.data) || {}; } catch {}
  const reset = group.resetAt > now ? group.resetAt : now + (group.ttl || 24) * 3600000;
  const until = Math.max(reset, now + 600000);
  await env.DB.batch([db('INSERT OR REPLACE INTO chat_mute VALUES (?,?)', uid, until), db('DELETE FROM chat_hits WHERE uid=?', uid)]);
  return until;
}

// ---------- login Firebase ----------
let keyCache = { at: 0, keys: [] };
const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export async function verifyToken(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!token) return null;
  const [h, p, sig] = token.split('.');
  const text = (s) => JSON.parse(new TextDecoder().decode(b64(s)));
  const head = text(h), body = text(p), now = Date.now() / 1000;
  if (head.alg !== 'RS256' || body.aud !== PROJECT || body.iss !== 'https://securetoken.google.com/' + PROJECT || !body.sub || body.exp < now) throw new Denied('token');
  if (Date.now() - keyCache.at > 3600000 || !keyCache.keys.some((k) => k.kid === head.kid)) {
    const jwks = env.TEST_JWKS ? JSON.parse(env.TEST_JWKS) : await (await fetch(JWKS)).json();
    keyCache = { at: Date.now(), keys: jwks.keys };
  }
  const jwk = keyCache.keys.find((k) => k.kid === head.kid);
  if (!jwk) throw new Denied('token');
  const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('jwk', jwk, alg, false, ['verify']);
  if (!(await crypto.subtle.verify(alg, key, b64(sig), new TextEncoder().encode(h + '.' + p)))) throw new Denied('token');
  return { uid: body.sub, token: { email: body.email || null, email_verified: !!body.email_verified } };
}

// ---------- penyimpanan ----------
const ITEMS = new Set(['items_public', 'items_pending']);
const depthOf = (node) => (node === 'comments' ? 2 : 1);
const isObj = (v) => v !== null && typeof v === 'object';
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const getIn = (v, path) => { for (const k of path) { v = has(v, k) ? v[k] : null; } return v ?? null; };
function prune(v) {
  if (!isObj(v)) return v ?? null;
  const out = {};
  for (const [k, x] of Object.entries(v)) { const y = prune(x); if (y !== null) out[k] = y; }
  return Object.keys(out).length ? out : null;
}
function setIn(v, path, val) {
  if (!path.length) return val;
  const out = isObj(v) ? { ...v } : {};
  out[path[0]] = setIn(out[path[0]] ?? null, path.slice(1), val);
  if (out[path[0]] === null) delete out[path[0]];
  return Object.keys(out).length ? out : null;
}

function makeStore(env) {
  const docs = new Map(); // "node/id" -> nilai
  const full = new Map(); // "node" atau "comments/item" -> daftar id
  const q = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results;
  const put = (path, data) => docs.set(path, data === null ? null : JSON.parse(data));

  async function load(path) {
    const [node, a, b] = path;
    if (node === 'comments') {
      if (b !== undefined) {
        const r = await q('SELECT data FROM comments WHERE item_id=? AND id=?', a, b);
        put(`comments/${a}/${b}`, r[0]?.data ?? null);
      } else {
        const rows = a === undefined ? await q('SELECT item_id, id, data FROM comments') : await q('SELECT item_id, id, data FROM comments WHERE item_id=?', a);
        for (const r of rows) put(`comments/${r.item_id}/${r.id}`, r.data);
        full.set(a === undefined ? 'comments' : `comments/${a}`, true);
      }
      return;
    }
    const [table, byNode] = ITEMS.has(node) ? ['items', true] : node === 'profiles' ? ['profiles', false] : ['records', true];
    const where = byNode ? 'node=?' : '1=1', args = byNode ? [node] : [];
    if (a !== undefined) {
      const r = await q(`SELECT data FROM ${table} WHERE ${where} AND id=?`, ...args, a);
      put(`${node}/${a}`, r[0]?.data ?? null);
    } else {
      for (const r of await q(`SELECT id, data FROM ${table} WHERE ${where}`, ...args)) put(`${node}/${r.id}`, r.data);
      full.set(node, true);
    }
  }

  function upsert([node, a, b], v) {
    const P = (sql, ...x) => env.DB.prepare(sql).bind(...x);
    const data = v === null ? null : JSON.stringify(v);
    if (node === 'comments') return data === null ? P('DELETE FROM comments WHERE item_id=? AND id=?', a, b) : P('INSERT OR REPLACE INTO comments VALUES (?,?,?,?)', a, b, Number(v.createdAt) || 0, data);
    if (ITEMS.has(node)) return data === null ? P('DELETE FROM items WHERE node=? AND id=?', node, a) : P('INSERT OR REPLACE INTO items VALUES (?,?,?,?,?,?)', node, a, String(v.uid || ''), String(v.category || ''), Number(v.createdAt) || 0, data);
    if (node === 'profiles') return data === null ? P('DELETE FROM profiles WHERE id=?', a) : P('INSERT OR REPLACE INTO profiles VALUES (?,?)', a, data);
    return data === null ? P('DELETE FROM records WHERE node=? AND id=?', node, a) : P('INSERT OR REPLACE INTO records VALUES (?,?,?)', node, a, data);
  }

  // Baca sinkron dari cache; bila belum dimuat lempar Miss
  function read(path, over) {
    if (!path.length) throw new Denied('root');
    const [node] = path;
    const depth = depthOf(node);
    if (path.length > depth) {
      const key = path.slice(0, depth + 1).join('/');
      const base = over?.has(key) ? over.get(key) : docs.has(key) ? docs.get(key) : undefined;
      const parent = path.slice(0, depth).join('/');
      if (base === undefined && !full.has(parent) && !full.has(node)) throw new Miss(path.slice(0, depth + 1));
      return getIn(base ?? null, path.slice(depth + 1));
    }
    const prefix = path.join('/');
    if (!full.has(prefix) && !full.has(node)) throw new Miss(path);
    const found = new Map();
    for (const source of [docs, over]) {
      if (!source) continue;
      for (const [key, val] of source) if (key.startsWith(prefix + '/')) found.set(key, val);
    }
    const out = {};
    for (const [key, val] of found) {
      if (val === null) continue;
      const rest = key.split('/').slice(path.length);
      let at = out;
      while (rest.length > 1) { const k = rest.shift(); at = at[k] ??= {}; }
      at[rest[0]] = val;
    }
    return Object.keys(out).length ? out : null;
  }
  return {
    db: env.DB, load, read, upsert, docs, full, q };
}

async function retry(store, fn) {
  for (let i = 0; i < 40; i++) {
    try { return fn(); } catch (e) {
      if (!(e instanceof Miss)) throw e;
      await store.load(e.path);
    }
  }
  throw new Error('Terlalu banyak data dibutuhkan');
}

// ---------- aturan ----------
function snapshot(store, over, path) {
  const value = () => store.read(path, over);
  return {
    child: (p) => snapshot(store, over, [...path, ...String(p).split('/').filter(Boolean)]),
    parent: () => snapshot(store, over, path.slice(0, -1)),
    exists: () => value() !== null,
    val: () => value(),
    isString: () => typeof value() === 'string',
    isNumber: () => typeof value() === 'number',
    isBoolean: () => typeof value() === 'boolean',
    hasChild: (p) => getIn(value(), String(p).split('/')) !== null,
    hasChildren: (list) => isObj(value()) && (list ? list.every((k) => has(value(), k)) : true)
  };
}
// Daftar simpul aturan sepanjang path
function chain(path) {
  const out = [{ rule: RULES, depth: 0, vars: {} }];
  let rule = RULES, vars = {};
  for (let i = 0; i < path.length; i++) {
    if (has(rule, path[i]) && !path[i].startsWith('.') && !path[i].startsWith('$')) rule = rule[path[i]];
    else {
      const wild = Object.keys(rule).find((k) => k.startsWith('$'));
      if (!wild) break;
      rule = rule[wild];
      vars = { ...vars, [wild]: path[i] };
    }
    out.push({ rule, depth: i + 1, vars });
  }
  return out;
}
function test(fn, ctx, path, vars) {
  try {
    return fn(ctx.auth, snapshot(ctx.store, null, []), snapshot(ctx.store, null, path), snapshot(ctx.store, ctx.over, path), ctx.now, vars) === true;
  } catch (e) {
    if (e instanceof Miss) throw e;
    return false;
  }
}
const granted = (type, ctx, path) => chain(path).some((n) => n.rule[type] && test(n.rule[type], ctx, path.slice(0, n.depth), n.vars));
function validate(ctx, path, value) {
  if (value === null) return true;
  for (const n of chain(path).slice(0, -1)) {
    const p = path.slice(0, n.depth);
    if (n.rule['.validate'] && ctx.store.read(p.length ? p : path, ctx.over) !== null && !test(n.rule['.validate'], ctx, p, n.vars)) return false;
  }
  const walk = (p, v) => {
    const c = chain(p), last = c[c.length - 1];
    if (last.depth === p.length && last.rule['.validate'] && !test(last.rule['.validate'], ctx, p, last.vars)) return false;
    return !isObj(v) || Object.entries(v).every(([k, x]) => walk([...p, k], x));
  };
  return walk(path, value);
}

// ---------- keluaran ----------
const ownerRef = (url, id) => (url.includes('/item_blobs/') ? 'blob://item_blobs/' + url.split('/item_blobs/')[1].split('/')[0] : 'file://items_files/' + id);
function outgoing(path, v) {
  const node = path[0];
  if (node === 'presence' && isObj(v)) {
    const alive = (x) => x && Date.now() - (Number(x.at) || 0) < 75000;
    if (path.length === 1) return prune(Object.fromEntries(Object.entries(v).filter(([, x]) => alive(x))));
    return path.length === 2 && !alive(v) ? null : v;
  }
  // url_file yang menunjuk ke KV dikembalikan ke bentuk referensi supaya alur unduh app tetap sama
  const fix = (val, p) => {
    if (typeof val === 'string') return p[p.length - 1] === 'url_file' && val.startsWith('/media/') ? ownerRef(val, p[p.length - 2]) : val;
    if (!isObj(val)) return val;
    return Object.fromEntries(Object.entries(val).map(([k, x]) => [k, fix(x, [...p, k])]));
  };
  return ITEMS.has(node) ? fix(v, path) : v;
}

// Nilai asli di KV untuk file yang dulu tersimpan langsung di url_file
async function inlineFileKey(store, path) {
  if (path[0] !== 'items_files' || path[2] !== 'fileData') return null;
  for (const node of ITEMS) {
    const v = await retry(store, () => store.read([node, path[1], 'url_file']));
    if (typeof v === 'string' && v.startsWith('/media/')) return v;
  }
  return null;
}

const rank = (v) => (v === null || v === undefined ? 0 : v === false ? 1 : v === true ? 2 : typeof v === 'number' ? 3 : typeof v === 'string' ? 4 : 5);
const cmp = (a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
function runQuery(value, query) {
  let list = Object.entries(isObj(value) ? value : {});
  const by = query.orderBy || '$key';
  const of = ([k, v]) => (by === '$key' ? k : getIn(v, by.split('/')));
  list.sort((a, b) => cmp(of(a), of(b)) || cmp(a[0], b[0]));
  if ('equalTo' in query) list = list.filter((e) => cmp(of(e), query.equalTo) === 0);
  if ('startAt' in query) list = list.filter((e) => cmp(of(e), query.startAt) >= 0);
  if ('endAt' in query) list = list.filter((e) => cmp(of(e), query.endAt) <= 0);
  if ('endBefore' in query) list = list.filter((e) => cmp(of(e), query.endBefore) < 0);
  if (query.limitToFirst) list = list.slice(0, query.limitToFirst);
  if (query.limitToLast) list = list.slice(-query.limitToLast);
  return list;
}

const parsePath = (p) => {
  const out = String(p || '').split('/').filter(Boolean);
  if (out.length > 12 || out.some((k) => k.length > 200 || /[.#$\[\]]/.test(k))) throw new Denied('path');
  return out;
};
const hash = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function syncApproved(db, uid) {
  // Item sendiri, ditambah item orang lain yang diikuti sebagai kolaborator
  const member = ['collab', 'collab2', 'collab3']
    .map((s) => `(IFNULL(json_extract(data,'$.${s}.status'),'')='accepted' AND json_extract(data,'$.${s}.uid')=profiles.id)`).join(' OR ');
  const count = `(SELECT COUNT(*) FROM items WHERE node='items_public' AND (uid=profiles.id OR ${member}))`;
  const done = await db.prepare(`UPDATE profiles SET data=json_set(data,'$.approvedCount',${count}) WHERE id=? AND COALESCE(json_extract(data,'$.approvedCount'),-1)!=${count}`).bind(uid).run();
  return done.meta.changes > 0;
}

// Profil orang lain cukup dicek sesekali supaya hemat baca D1
const checkedAt = new Map();
async function freshApproved(env, auth, uid) {
  if (auth?.uid !== uid && Date.now() - (checkedAt.get(uid) || 0) < 600000) return;
  checkedAt.set(uid, Date.now());
  if (await syncApproved(env.DB, uid)) await env.DB.prepare("INSERT OR REPLACE INTO records VALUES ('_meta','ver',?)").bind(crypto.randomUUID()).run();
}

async function doRead(store, auth, req, version) {
  try {
    // Data tidak berubah sejak cek terakhir: tidak perlu membaca ulang D1
    if (req.hash && req.ver === version && !String(req.path).startsWith('presence')) return { same: true };
    const path = parsePath(req.path);
    if (!path.length) throw new Denied('root');
    const ctx = { store, auth, over: null, now: Date.now() };
    if (!(await retry(store, () => granted('.read', ctx, path)))) throw new Denied('read');
    if (path[0] === 'profiles' && path[1]) await freshApproved({ DB: store.db }, auth, path[1]);
    let value = await retry(store, () => store.read(path));
    if (value === null) value = await inlineFileKey(store, path);
    value = outgoing(path, value);
    const body = req.query ? { list: runQuery(value, req.query) } : { value };
    const h = await hash(JSON.stringify(body));
    return req.hash === h ? { same: true, ver: version } : { ...body, hash: h, ver: version };
  } catch (e) {
    if (e instanceof Denied) return { error: 'PERMISSION_DENIED' };
    console.error(e);
    return { error: 'INTERNAL' };
  }
}

// ---------- tulis ----------
async function doWrite(env, store, auth, writes) {
  if (!Array.isArray(writes) || !writes.length || writes.length > 800) throw new Error('Jumlah tulisan tidak valid');
  const now = Date.now();
  const stamp = (v) => (isObj(v) ? (v['.sv'] === 'timestamp' ? now : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stamp(x)]))) : v);
  const isAdmin = !!auth && !!(await retry(store, () => store.read(['admins', auth.uid])));
  const list = [];
  for (const [p, raw] of writes) {
    const path = parsePath(p);
    if (!path.length || (path.length === 1 && raw !== null && !isObj(raw))) throw new Denied('path');
    let value = prune(stamp(raw));
    const old = await retry(store, () => store.read(path));
    // Kembalikan url_file referensi ke alamat KV yang asli
    const keep = async (v, pth) => {
      if (typeof v === 'string' && pth[pth.length - 1] === 'url_file') {
        const prev = await retry(store, () => store.read(pth));
        if (typeof prev === 'string' && prev.startsWith('/media/') && ownerRef(prev, pth[pth.length - 2]) === v) return prev;
        // Item dipindah (sampah/antrean): bawa alamat file aslinya
        const ref = v.match(/^file:\/\/items_files\/([^/.#$\[\]]+)$/);
        if (ref && (await retry(store, () => store.read(['items_files', ref[1], 'fileData']))) === null) {
          const source = await inlineFileKey(store, ['items_files', ref[1], 'fileData']);
          if (source) return source;
        }
      }
      if (!isObj(v)) return v;
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = await keep(x, [...pth, k]);
      return out;
    };
    value = await keep(value, path);
    // Poin hanya dihitung server; bintang kiriman selain admin diabaikan
    if (path[0] === 'profiles' && path.length === 3 && path[2] === 'points') continue;
    if (!isAdmin) {
      if (path[0] === 'items_public' && (path[2] === 'stars' || path[2] === 'starCount')) continue;
      if (path[0] === 'items_public' && path.length === 3 && (path[2] === 'isHidden' || path[2] === 'warning') && (path[2] === 'isHidden' ? !!value !== !!old : JSON.stringify(value) !== JSON.stringify(old))) throw new Denied('admin');
      if (path[0] === 'items_public' && path.length === 2 && isObj(value) && isObj(old)) {
        for (const k of ['isHidden', 'warning', 'stars', 'starCount']) { delete value[k]; if (old[k] !== undefined) value[k] = old[k]; }
      }
    }
    list.push({ path, value, old });
  }
  // Komentar baru ikut dihitung sebagai kiriman chat
  if (auth && !isAdmin) {
    for (const w of list) {
      if (w.path[0] !== 'comments' || w.path.length !== 3 || w.old || !isObj(w.value)) continue;
      const until = await spamGuard(env, auth.uid, w.value.text);
      if (until) throw new Muted(`MUTED:${until}`);
    }
  }
  const over = new Map();
  const apply = async (path, value) => {
    const depth = depthOf(path[0]);
    if (path.length <= depth) {
      // tulis/hapus satu node atau satu grup sekaligus
      const before = await retry(store, () => store.read(path));
      const ids = new Set([...Object.keys(before || {}), ...Object.keys(value || {})]);
      for (const id of ids) await apply([...path, id], value?.[id] ?? null);
      return;
    }
    const key = path.slice(0, depth + 1);
    const current = await retry(store, () => store.read(key, over));
    over.set(key.join('/'), setIn(current, path.slice(depth + 1), value));
  };
  // jam kehadiran memakai jam server supaya HP yang jamnya meleset tetap terhitung
  for (const w of list) if (w.path[0] === 'presence' && isObj(w.value)) w.value.at = Date.now();
  for (const w of list) await apply(w.path, w.value);

  const ctx = { store, auth, over, now };
  for (const w of list) {
    if (!(await retry(store, () => granted('.write', ctx, w.path)))) throw new Denied('write ' + w.path.join('/'));
    if (!(await retry(store, () => validate(ctx, w.path, w.value)))) throw new Denied('validate ' + w.path.join('/'));
  }

  // Turunan vote: bintang item dan poin pemilik
  for (const w of list) {
    const [node, id, field, voter] = w.path;
    if (node !== 'items_public' || field !== 'votes' || !voter || !!w.old === !!w.value) continue;
    const delta = w.value ? 1 : -1;
    const item = await retry(store, () => store.read(['items_public', id], over));
    if (!item) continue;
    const stars = Math.max(0, (Number(item.stars) || 0) + delta);
    await apply(['items_public', id, 'stars'], stars);
    await apply(['items_public', id, 'starCount'], stars);
    if (item.uid && item.uid !== voter && (await retry(store, () => store.read(['profiles', item.uid], over)))) {
      const points = await retry(store, () => store.read(['profiles', item.uid, 'points'], over));
      await apply(['profiles', item.uid, 'points'], Math.max(0, (Number(points) || 0) + delta));
    }
  }

  const statements = [...over].map(([key, v]) => store.upsert(key.split('/'), v));
  statements.push(env.DB.prepare("INSERT OR IGNORE INTO records VALUES ('_meta','live','true')"));
  if (list.some((w) => w.path[0] !== 'presence')) statements.push(env.DB.prepare("INSERT OR REPLACE INTO records VALUES ('_meta','ver',?)").bind(crypto.randomUUID()));
  await env.DB.batch(statements);

  // Item atau tim berubah: hitung ulang upload pemilik dan kolaboratornya
  const members = new Set();
  for (const w of list) {
    if (w.path[0] !== 'items_public' || !w.path[1] || w.path[2] === 'downloadCount' || w.path[2] === 'votes') continue;
    const item = await retry(store, () => store.read(['items_public', w.path[1]], over));
    for (const v of [w.old, w.value, item, item?.collab, item?.collab2, item?.collab3]) {
      if (typeof v?.uid === 'string') members.add(v.uid);
    }
  }
  for (const uid of [...members].slice(0, 12)) await syncApproved(env.DB, uid);
}

const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleDb(request, env) {
  const url = new URL(request.url);
  try {
    const auth = await verifyToken(request, env);
    const store = makeStore(env);
    if (url.pathname === '/api/db/read' && request.method === 'POST') {
      const { reads } = await request.json();
      if (!Array.isArray(reads) || reads.length > 12) return reply({ error: 'INVALID' }, 400);
      const results = [];
      const version = (await env.DB.prepare("SELECT data FROM records WHERE node='_meta' AND id='ver'").first())?.data || '0';
      for (const r of reads) results.push(await doRead(store, auth, r, version));
      return reply({ results });
    }
    if (url.pathname === '/api/db/write' && request.method === 'POST') {
      await doWrite(env, store, auth, (await request.json()).writes);
      return reply({ ok: true });
    }
    if (url.pathname === '/api/db/blob' && request.method === 'PUT') {
      if (!auth || (await retry(store, () => store.read(['banned', auth.uid])))) throw new Denied('blob');
      if (Number(request.headers.get('Content-Length')) > MAX_BLOB) return reply({ error: 'TOO_LARGE' }, 413);
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_BLOB) return reply({ error: 'TOO_LARGE' }, 413);
      const key = `pub/u/${encodeURIComponent(auth.uid)}/${crypto.randomUUID()}`;
      await env.FILES.put(key, body, { metadata: { type: (request.headers.get('Content-Type') || 'application/octet-stream').slice(0, 100), size: body.byteLength } });
      return reply({ url: '/media/' + key });
    }
    if (url.pathname === '/api/db/file') {
      const path = parsePath(url.searchParams.get('path'));
      const ctx = { store, auth, over: null, now: Date.now() };
      if (!path.length || !(await retry(store, () => granted('.read', ctx, path)))) throw new Denied('file');
      const value = (await retry(store, () => store.read(path))) ?? (await inlineFileKey(store, path));
      if (typeof value !== 'string' || !value.startsWith('/media/')) return reply({ error: 'NOT_FOUND' }, 404);
      const file = await env.FILES.getWithMetadata(value.slice(7), 'stream');
      if (!file.value) return reply({ error: 'NOT_FOUND' }, 404);
      return new Response(file.value, { headers: { 'Content-Type': file.metadata?.type || 'application/octet-stream', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    return reply({ error: 'NOT_FOUND' }, 404);
  } catch (e) {
    if (e instanceof Denied) return reply({ error: 'PERMISSION_DENIED', detail: e.message }, 403);
    if (e instanceof Muted) return reply({ error: e.message }, 429);
    console.error(e);
    return reply({ error: 'INTERNAL' }, 500);
  }
}
