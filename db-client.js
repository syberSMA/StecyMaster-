// Pengganti firebase-database.js: nama fungsi sama, data diambil dari Worker.
import { getAuth } from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js';

const split = (p) => String(p || '').split('/').filter(Boolean);
const isObj = (v) => v !== null && typeof v === 'object';
const fail = (code) => Object.assign(new Error(code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED: Permission denied' : code), { code });

// ---------- referensi dan query ----------
class Ref {
  constructor(parts) { this.parts = parts; }
  get key() { return this.parts.length ? this.parts[this.parts.length - 1] : null; }
  get path() { return this.parts.join('/'); }
  get parent() { return this.parts.length ? new Ref(this.parts.slice(0, -1)) : null; }
}
export const getDatabase = () => ({});
export const ref = (_db, path) => new Ref(split(path));
export const serverTimestamp = () => ({ '.sv': 'timestamp' });
export const query = (target, ...parts) => ({ ref: target.ref || target, q: Object.assign({}, target.q, ...parts) });
export const orderByChild = (orderBy) => ({ orderBy });
export const orderByKey = () => ({ orderBy: '$key' });
export const limitToLast = (limitToLast) => ({ limitToLast });
export const limitToFirst = (limitToFirst) => ({ limitToFirst });
export const equalTo = (equalTo) => ({ equalTo });
export const startAt = (startAt) => ({ startAt });
export const endAt = (endAt) => ({ endAt });
export const endBefore = (endBefore) => ({ endBefore });

// Gambar di KV dipakai lewat alamat penuh, tidak diunduh sebagai base64
const absolute = (v) => {
  if (typeof v === 'string') return v.startsWith('/media/') ? location.origin + v : v;
  if (isObj(v)) for (const k of Object.keys(v)) v[k] = absolute(v[k]);
  return v;
};

class Snapshot {
  constructor(refObj, value, order) { this.ref = refObj; this._v = value ?? null; this._order = order; }
  get key() { return this.ref.key; }
  val() { return this._v === null ? null : structuredClone(this._v); }
  exists() { return this._v !== null; }
  child(path) {
    let v = this._v;
    for (const k of split(path)) v = isObj(v) && Object.hasOwn(v, k) ? v[k] : null;
    return new Snapshot(new Ref([...this.ref.parts, ...split(path)]), v);
  }
  hasChild(path) { return this.child(path).exists(); }
  get size() { return isObj(this._v) ? Object.keys(this._v).length : 0; }
  forEach(fn) {
    const keys = this._order || (isObj(this._v) ? Object.keys(this._v).sort() : []);
    return keys.some((k) => fn(this.child(k)) === true);
  }
}

// ---------- jaringan ----------
async function headers(extra) {
  const auth = getAuth();
  if (auth.authStateReady) await auth.authStateReady();
  const token = auth.currentUser ? await auth.currentUser.getIdToken() : null;
  return { ...extra, ...(token ? { Authorization: 'Bearer ' + token } : {}) };
}
async function call(url, options = {}) {
  // Batas waktu supaya tombol kirim tidak terkunci selamanya saat sinyal macet
  const signal = globalThis.AbortSignal?.timeout?.(60000);
  const res = await fetch(url, { ...options, headers: await headers(options.headers), cache: 'no-store', signal });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw fail(j.error || 'NETWORK_ERROR');
  }
  return res;
}
// Banyak permintaan baca digabung jadi satu supaya hemat kuota Worker
let queue = [];
// Data umum disimpan di cache browser HP. Kalau server bilang tidak berubah, yang dipakai salinan di HP.
const KEEP = ['items_public', 'articles', 'config'];
const DATA_CACHE = 'stecymaster-data-v1';
async function readRaw(req) {
  if (!KEEP.includes(split(req.path)[0]) || !globalThis.caches) return readNet(req);
  const key = new Request(location.origin + '/__data?k=' + encodeURIComponent(JSON.stringify([req.path, req.query || null])));
  let cache, saved;
  try { cache = await caches.open(DATA_CACHE); saved = await (await cache.match(key))?.json(); } catch {}
  let result;
  try {
    result = await readNet(saved && !req.hash ? { ...req, hash: saved.hash, ver: saved.ver } : req);
  } catch (e) {
    if (saved && !req.hash && e.code !== 'PERMISSION_DENIED') return saved; // offline: pakai salinan terakhir
    throw e;
  }
  if (result.same) {
    if (saved && !req.hash) return { ...saved, ver: result.ver || saved.ver };
    return result;
  }
  cache?.put(key, new Response(JSON.stringify(result))).catch(() => {});
  return result;
}
function readNet(req) {
  return new Promise((resolve, reject) => {
    if (!queue.length) setTimeout(flush, 10);
    queue.push({ req, resolve, reject });
  });
}
async function flush() {
  const all = queue;
  queue = [];
  for (let i = 0; i < all.length; i += 6) {
    const group = all.slice(i, i + 6);
    call('/api/db/read', { method: 'POST', body: JSON.stringify({ reads: group.map((g) => g.req) }) })
      .then((r) => r.json())
      .then(({ results }) => group.forEach((g, n) => (results[n].error ? g.reject(fail(results[n].error)) : g.resolve(results[n]))))
      .catch((e) => group.forEach((g) => g.reject(e)));
  }
}

const asDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = reject;
  r.readAsDataURL(blob);
});
const download = async (path) => asDataUrl(await (await call('/api/db/file?path=' + encodeURIComponent(path))).blob());

async function toSnapshot(target, result) {
  const r = target.ref || target;
  let value, order;
  if (result.list) {
    order = result.list.map((e) => e[0]);
    value = result.list.length ? Object.fromEntries(result.list) : null;
  } else value = result.value;
  // fileData hanya diambil utuh saat satu file memang diminta (tombol unduh)
  const [node, id, field] = r.parts;
  if ((node === 'items_files' || node === 'item_blobs') && id) {
    if (field === 'fileData' && typeof value === 'string' && value.startsWith('/media/')) value = await download(r.path);
    else if (!field && typeof value?.fileData === 'string' && value.fileData.startsWith('/media/')) value.fileData = await download(r.path + '/fileData');
  }
  return new Snapshot(r, absolute(value), order);
}

export async function get(target) {
  const r = target.ref || target;
  return toSnapshot(target, await readRaw({ path: r.path, query: target.q }));
}

// ---------- tulis ----------
async function prepare(value) {
  if (typeof value === 'string') {
    if (value.startsWith(location.origin + '/media/')) return value.slice(location.origin.length);
    if (value.length > 2000 && value.startsWith('data:')) {
      const blob = await (await fetch(value)).blob().catch(() => null) || dataToBlob(value);
      const res = await call('/api/db/blob', { method: 'PUT', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
      return (await res.json()).url;
    }
    return value;
  }
  if (!isObj(value)) return value ?? null;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = await prepare(v);
  return out;
}
function dataToBlob(url) {
  const [head, body] = [url.slice(0, url.indexOf(',')), url.slice(url.indexOf(',') + 1)];
  const bytes = head.includes(';base64') ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(body));
  return new Blob([bytes], { type: head.slice(5).split(';')[0] });
}
async function send(entries) {
  const writes = [];
  for (const [path, value] of entries) writes.push([path, await prepare(value)]);
  await call('/api/db/write', { method: 'POST', body: JSON.stringify({ writes }) });
  refresh(entries.map((e) => e[0]));
}
export const set = (r, value) => send([[r.path, value ?? null]]);
export const remove = (r) => send([[r.path, null]]);
export const update = (r, values) => {
  const entries = Object.entries(values).map(([k, v]) => [[...r.parts, ...split(k)].join('/'), v]);
  return entries.length ? send(entries) : Promise.resolve();
};

const CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
function pushId() {
  let t = Date.now(), head = '';
  for (let i = 0; i < 8; i++) { head = CHARS[t % 64] + head; t = Math.floor(t / 64); }
  return head + [...crypto.getRandomValues(new Uint8Array(12))].map((n) => CHARS[n % 64]).join('');
}
export function push(r, value) {
  const child = new Ref([...r.parts, pushId()]);
  // jangan resolve dengan `child` sendiri: child punya .then, hasilnya saling menunggu selamanya
  const done = value === undefined ? Promise.resolve() : set(child, value);
  child.then = (ok, no) => done.then(() => ok(new Ref(child.parts)), no);
  child.catch = (no) => done.catch(no);
  return child;
}
export async function runTransaction(r, fn) {
  const before = await get(r);
  const next = fn(before.val());
  if (next === undefined) return { committed: false, snapshot: before };
  await set(r, next);
  return { committed: true, snapshot: new Snapshot(r, next) };
}

// ---------- realtime (cek berkala) ----------
const listeners = new Set();
const everyMs = (parts) => (parts[0] === 'comments' || parts[0] === 'notifications' ? 20000 : parts[0] === 'config' || parts[0] === 'presence' ? 90000 : 45000);

async function poll(l) {
  if (l.busy || !listeners.has(l)) return;
  l.busy = true;
  l.due = Date.now() + everyMs(l.ref.parts);
  try {
    const result = await readRaw({ path: l.ref.path, query: l.target.q, hash: l.hash, ver: l.ver });
    if (result.ver) l.ver = result.ver;
    if (!result.same && listeners.has(l)) {
      const snap = await toSnapshot(l.target, result);
      l.hash = result.hash;
      l.emit(snap);
    }
  } catch (e) {
    if (e.code === 'PERMISSION_DENIED') { listeners.delete(l); l.error?.(e); }
    else if (!l.hash) l.error?.(e);
  } finally {
    l.busy = false;
  }
}
function refresh(paths) {
  for (const l of listeners) {
    const a = l.ref.path + '/';
    if (!paths || paths.some((p) => a.startsWith(p + '/') || (p + '/').startsWith(a))) setTimeout(() => poll(l), 50);
  }
}
// Berhenti mengecek kalau layar dibiarkan lebih dari 5 menit
let active = Date.now();
for (const type of ['pointerdown', 'keydown', 'scroll']) addEventListener(type, () => { active = Date.now(); }, { passive: true, capture: true });
setInterval(() => {
  if (document.hidden || Date.now() - active > 300000) return;
  for (const l of listeners) if (Date.now() >= l.due) poll(l);
}, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const l of listeners) if (Date.now() >= l.due) poll(l); });

function listen(target, emit, error, type, callback) {
  const l = { target, ref: target.ref || target, emit, error, type, callback, due: 0 };
  listeners.add(l);
  poll(l);
  return () => listeners.delete(l);
}
export function onValue(target, callback, error, options) {
  const r = target.ref || target;
  if (r.path === '.info/connected') {
    const emit = () => callback(new Snapshot(r, navigator.onLine));
    addEventListener('online', emit);
    addEventListener('offline', emit);
    setTimeout(emit, 0);
    return () => { removeEventListener('online', emit); removeEventListener('offline', emit); };
  }
  const once = options?.onlyOnce || error?.onlyOnce;
  let stop = () => {};
  stop = listen(target, (s) => { if (once) stop(); callback(s); }, typeof error === 'function' ? error : null, 'value', callback);
  return stop;
}
function childListener(type) {
  return (target, callback, error) => {
    let prev = new Map();
    return listen(target, (snap) => {
      const next = new Map();
      snap.forEach((c) => { next.set(c.key, c); });
      for (const [k, c] of next) {
        if (type === 'added' && !prev.has(k)) callback(c);
        if (type === 'changed' && prev.has(k) && JSON.stringify(prev.get(k)._v) !== JSON.stringify(c._v)) callback(c);
      }
      if (type === 'removed') for (const [k, c] of prev) if (!next.has(k)) callback(c);
      prev = next;
    }, error, type, callback);
  };
}
export const onChildAdded = childListener('added');
export const onChildChanged = childListener('changed');
export const onChildRemoved = childListener('removed');
export function off(target, _type, callback) {
  const path = (target.ref || target).path;
  for (const l of listeners) if (l.ref.path === path && (!callback || l.callback === callback)) listeners.delete(l);
}
// Server tidak tahu kapan HP putus; kehadiran kedaluwarsa sendiri, diperbarui selama tab terbuka
const beats = new Map();
export function onDisconnect(r) {
  return {
    remove: async () => {
      if (r.parts[0] !== 'presence' || beats.has(r.path)) return;
      beats.set(r.path, setInterval(() => {
        if (!document.hidden && getAuth().currentUser?.uid === r.parts[1]) set(r, { at: Date.now() }).catch(() => {});
      }, 90000));
    },
    set: async () => {},
    cancel: async () => { clearInterval(beats.get(r.path)); beats.delete(r.path); }
  };
}
let lastUid;
setTimeout(() => {
  getAuth().onIdTokenChanged((user) => {
    const uid = user?.uid || null;
    if (uid !== lastUid) { lastUid = uid; for (const l of listeners) { l.hash = undefined; l.ver = undefined; l.due = 0; } }
  });
}, 0);
