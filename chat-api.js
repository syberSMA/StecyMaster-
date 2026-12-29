// Chat teman (teks saja), terakhir aktif, dan notifikasi push.
import { verifyToken } from './db-api.js';

const HOUR = 3600000;
const TTL_CHOICES = [1, 24, 72, 168];
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS chat_friends (a TEXT, b TEXT, status TEXT, by_uid TEXT, ttl INTEGER DEFAULT 24, reset_at INTEGER DEFAULT 0, read_a INTEGER DEFAULT 0, read_b INTEGER DEFAULT 0, PRIMARY KEY (a, b))',
  'CREATE TABLE IF NOT EXISTS chat_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT, b TEXT, sender TEXT, text TEXT, at INTEGER)',
  'CREATE INDEX IF NOT EXISTS chat_msgs_pair ON chat_msgs (a, b, id)',
  'CREATE TABLE IF NOT EXISTS chat_seen (uid TEXT PRIMARY KEY, at INTEGER)',
  'CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT)'
];
let ready = false;
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const bad = (error, status = 400) => reply({ error }, status);
const pair = (x, y) => (x < y ? [x, y] : [y, x]);

// ---------- Web Push (VAPID + RFC 8291) ----------
const enc = new TextEncoder();
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const join = (...parts) => new Uint8Array(parts.flatMap((p) => [...new Uint8Array(p)]));
const hkdf = async (salt, ikm, info, length) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), length * 8));

// Kunci push dibuat sekali lalu disimpan di D1 (tidak bisa dibaca lewat API mana pun)
async function vapid(env) {
  const find = () => env.DB.prepare("SELECT data FROM records WHERE node='_meta' AND id='vapid'").first();
  let row = await find();
  if (!row) {
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const data = { pub: toB64(await crypto.subtle.exportKey('raw', k.publicKey)), jwk: await crypto.subtle.exportKey('jwk', k.privateKey) };
    await env.DB.prepare("INSERT OR IGNORE INTO records VALUES ('_meta','vapid',?)").bind(JSON.stringify(data)).run();
    row = await find();
  }
  return JSON.parse(row.data);
}
export async function encryptPush(sub, payload) {
  const ua = fromB64(sub.p256dh), secret = fromB64(sub.auth);
  const mine = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const myPub = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, mine.privateKey, 256);
  const ikm = await hkdf(secret, shared, join(enc.encode('WebPush: info\0'), ua, myPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, join(enc.encode(payload), [2]));
  return join(salt, [0, 0, 16, 0], [65], myPub, body);
}
async function push(env, uid, message) {
  const { results } = await env.DB.prepare('SELECT * FROM push_subs WHERE uid=? LIMIT 5').bind(uid).all();
  if (!results.length) return;
  const keys = await vapid(env);
  const signer = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  for (const sub of results) {
    try {
      const head = toB64(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
      const claims = toB64(enc.encode(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'https://stecy-master.web.id' })));
      const sig = toB64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(head + '.' + claims)));
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: { Authorization: `vapid t=${head}.${claims}.${sig}, k=${keys.pub}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
        body: await encryptPush(sub, JSON.stringify(message))
      });
      if (res.status === 404 || res.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint=?').bind(sub.endpoint).run();
    } catch (e) {
      console.error('push', e);
    }
  }
}

// ---------- chat ----------
export async function handleChat(request, env, ctx) {
  try {
    if (!ready) { await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))); ready = true; }
    const op = new URL(request.url).pathname.split('/')[3];
    if (op === 'key') return reply({ key: (await vapid(env)).pub });
    if (request.method !== 'POST') return bad('METHOD', 405);
    const auth = await verifyToken(request, env);
    if (!auth) return bad('LOGIN', 401);
    const me = auth.uid;
    const db = (sql, ...a) => env.DB.prepare(sql).bind(...a);
    const all = async (sql, ...a) => (await db(sql, ...a).all()).results;
    const now = Date.now();
    const ban = await db("SELECT data FROM records WHERE node='banned' AND id=?", me).first();
    if (ban) { const b = JSON.parse(ban.data); if (!b.until || b.until > now) return bad('BANNED', 403); }
    const seenRow = await db('SELECT at FROM chat_seen WHERE uid=?', me).first();
    if (!seenRow || now - seenRow.at > 60000) await db('INSERT OR REPLACE INTO chat_seen VALUES (?,?)', me, now).run();
    const input = await request.json();
    const other = String(input.uid || '');
    const [a, b] = pair(me, other);
    const link = async () => (other && other !== me ? db('SELECT * FROM chat_friends WHERE a=? AND b=?', a, b).first() : null);
    const profile = async (uid) => {
      const row = await db('SELECT data FROM profiles WHERE id=?', uid).first();
      if (!row) return null;
      const p = JSON.parse(row.data);
      return { uid, username: p.username || 'User', avatar: p.avatar || '' };
    };
    // Kalau waktunya habis, seluruh isi chat pasangan ini dihapus
    const expire = async (f) => {
      if (f?.reset_at && f.reset_at <= now) {
        await env.DB.batch([db('DELETE FROM chat_msgs WHERE a=? AND b=?', f.a, f.b), db('UPDATE chat_friends SET reset_at=0, read_a=0, read_b=0 WHERE a=? AND b=?', f.a, f.b)]);
        Object.assign(f, { reset_at: 0, read_a: 0, read_b: 0 });
      }
    };

    if (op === 'sync') {
      const rows = await all('SELECT * FROM chat_friends WHERE a=? OR b=?', me, me);
      const friends = [];
      let open = null;
      for (const f of rows) {
        await expire(f);
        const peer = f.a === me ? f.b : f.a;
        const who = await profile(peer);
        if (!who) continue;
        const mine = f.a === me ? 'read_a' : 'read_b';
        const entry = { ...who, status: f.status === 'ok' ? 'ok' : f.by_uid === me ? 'sent' : 'incoming', unread: 0, last: null, seen: 0 };
        if (f.status === 'ok') {
          entry.seen = (await db('SELECT at FROM chat_seen WHERE uid=?', peer).first())?.at || 0;
          if (peer === other) {
            const after = Math.max(0, Number(input.after) || 0);
            const messages = await all('SELECT id, sender, text, at FROM chat_msgs WHERE a=? AND b=? AND id>? ORDER BY id DESC LIMIT 100', f.a, f.b, after);
            messages.reverse();
            const top = messages.length ? messages[messages.length - 1].id : 0;
            if (top > f[mine]) { await db(`UPDATE chat_friends SET ${mine}=? WHERE a=? AND b=?`, top, f.a, f.b).run(); f[mine] = top; }
            open = { uid: peer, messages, ttl: f.ttl, resetAt: f.reset_at, peerRead: f.a === me ? f.read_b : f.read_a };
          }
          entry.unread = (await db('SELECT COUNT(*) AS n FROM chat_msgs WHERE a=? AND b=? AND sender!=? AND id>?', f.a, f.b, me, f[mine]).first()).n;
          entry.last = await db('SELECT text, at, sender FROM chat_msgs WHERE a=? AND b=? ORDER BY id DESC LIMIT 1', f.a, f.b).first();
        }
        friends.push(entry);
      }
      return reply({ me, now, friends, open });
    }
    if (op === 'search') {
      const q = String(input.q || '').trim().toLowerCase().replace(/[%_\\]/g, '').slice(0, 24);
      if (q.length < 2) return reply({ users: [] });
      const rows = await all("SELECT data FROM records WHERE node='usernames' AND lower(id) LIKE ? LIMIT 8", `%${q}%`);
      const users = [];
      for (const r of rows) { const uid = JSON.parse(r.data); if (uid !== me) { const p = await profile(uid); if (p) users.push(p); } }
      return reply({ users });
    }
    if (op === 'subscribe') {
      const s = input.sub || {};
      let host = '';
      try { const u = new URL(s.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
      if (!PUSH_HOSTS.test(host) || !s.keys?.p256dh || !s.keys?.auth) return bad('SUB');
      await db('INSERT OR REPLACE INTO push_subs VALUES (?,?,?,?)', String(s.endpoint), me, String(s.keys.p256dh), String(s.keys.auth)).run();
      return reply({ ok: true });
    }
    if (op === 'unsubscribe') {
      await db('DELETE FROM push_subs WHERE uid=? AND endpoint=?', me, String(input.endpoint || '')).run();
      return reply({ ok: true });
    }

    if (!other || other === me || !(await profile(other))) return bad('USER');
    const f = await link();
    if (op === 'request') {
      if (f) return reply({ ok: true });
      const pending = await db("SELECT COUNT(*) AS n FROM chat_friends WHERE by_uid=? AND status='wait'", me).first();
      if (pending.n >= 20) return bad('LIMIT', 429);
      await db("INSERT INTO chat_friends (a,b,status,by_uid) VALUES (?,?,'wait',?)", a, b, me).run();
      const who = await profile(me);
      ctx.waitUntil(push(env, other, { title: who?.username || 'StecyMaster', body: 'Mengirim permintaan pertemanan', uid: me }));
      return reply({ ok: true });
    }
    if (op === 'remove') {
      await env.DB.batch([db('DELETE FROM chat_msgs WHERE a=? AND b=?', a, b), db('DELETE FROM chat_friends WHERE a=? AND b=?', a, b)]);
      return reply({ ok: true });
    }
    if (op === 'accept') {
      if (!f || f.by_uid === me) return bad('NO_REQUEST');
      await db("UPDATE chat_friends SET status='ok' WHERE a=? AND b=?", a, b).run();
      return reply({ ok: true });
    }
    if (!f || f.status !== 'ok') return bad('NOT_FRIEND', 403);
    await expire(f);
    if (op === 'ttl') {
      const hours = Number(input.hours);
      if (!TTL_CHOICES.includes(hours)) return bad('TTL');
      await db('UPDATE chat_friends SET ttl=?, reset_at=CASE WHEN reset_at=0 THEN 0 ELSE ? END WHERE a=? AND b=?', hours, now + hours * HOUR, a, b).run();
      return reply({ ok: true });
    }
    if (op === 'send') {
      const text = String(input.text || '').trim().slice(0, 500);
      if (!text) return bad('EMPTY');
      const recent = await db('SELECT COUNT(*) AS n FROM chat_msgs WHERE a=? AND b=? AND sender=? AND at>?', a, b, me, now - 60000).first();
      if (recent.n >= 25) return bad('SLOW_DOWN', 429);
      await env.DB.batch([
        db('INSERT INTO chat_msgs (a,b,sender,text,at) VALUES (?,?,?,?,?)', a, b, me, text, now),
        db('UPDATE chat_friends SET reset_at=CASE WHEN reset_at=0 THEN ? ELSE reset_at END WHERE a=? AND b=?', now + f.ttl * HOUR, a, b),
        // simpan hanya 100 pesan terakhir tiap pasangan
        db('DELETE FROM chat_msgs WHERE a=? AND b=? AND id <= (SELECT id FROM chat_msgs WHERE a=? AND b=? ORDER BY id DESC LIMIT 1 OFFSET 100)', a, b, a, b),
        // sapu chat lain yang sudah lewat waktu supaya penyimpanan tidak menumpuk
        db('DELETE FROM chat_msgs WHERE at < ?', now - 168 * HOUR)
      ]);
      const who = await profile(me);
      ctx.waitUntil(push(env, other, { title: who?.username || 'StecyMaster', body: text.slice(0, 120), uid: me }));
      return reply({ ok: true });
    }
    return bad('NOT_FOUND', 404);
  } catch (e) {
    if (e.message === 'token') return bad('LOGIN', 401);
    console.error(e);
    return bad('INTERNAL', 500);
  }
}
