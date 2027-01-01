// Chat teman (teks saja), terakhir aktif, dan notifikasi push.
import { verifyToken, spamGuard, MUTE_TABLES } from './db-api.js';

const HOUR = 3600000;
const TTL_CHOICES = [1, 24, 72, 168];
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS chat_friends (a TEXT, b TEXT, status TEXT, by_uid TEXT, ttl INTEGER DEFAULT 24, reset_at INTEGER DEFAULT 0, read_a INTEGER DEFAULT 0, read_b INTEGER DEFAULT 0, PRIMARY KEY (a, b))',
  'CREATE TABLE IF NOT EXISTS chat_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT, b TEXT, sender TEXT, text TEXT, at INTEGER)',
  'CREATE INDEX IF NOT EXISTS chat_msgs_pair ON chat_msgs (a, b, id)',
  'CREATE TABLE IF NOT EXISTS chat_seen (uid TEXT PRIMARY KEY, at INTEGER)',
  'CREATE TABLE IF NOT EXISTS chat_group (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, text TEXT, at INTEGER)',
  'CREATE INDEX IF NOT EXISTS chat_group_sender ON chat_group (sender, at)',
  'CREATE INDEX IF NOT EXISTS chat_friends_b ON chat_friends (b)',
  'CREATE TABLE IF NOT EXISTS chat_typing (room TEXT, uid TEXT, at INTEGER, PRIMARY KEY (room, uid))',
  'CREATE TABLE IF NOT EXISTS chat_gread (uid TEXT PRIMARY KEY, last_id INTEGER, at INTEGER)',
  'CREATE TABLE IF NOT EXISTS chat_react (room TEXT, msg_id INTEGER, msg_at INTEGER, uid TEXT, emoji TEXT, PRIMARY KEY (room, msg_id, uid))',
  'CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT)',
  ...MUTE_TABLES
];
let ready = false;
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const bad = (error, status = 400) => reply({ error }, status);
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
// Tingkat badge menentukan panjang pesan: keuntungan ini ditegakkan di server
const tierOf = (p) => (p?.badges?.tier3 === true ? 3 : p?.badges?.tier2 === true ? 2 : p?.badges?.tier1 === true ? 1 : 0);
const CHAT_LIMIT = [500, 1000, 1500, 2000];
const badgeFields = (p) => ({ badges: p.badges || {}, role: p.role || '', verified: p.verified === true, ...(p.equippedBadge !== undefined ? { equippedBadge: p.equippedBadge } : {}), approvedCount: p.approvedCount || 0, ringOn: p.ringOn || false, ringOwned: !!p.ringOwned, ring2027: p.ring2027 === true });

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
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
export async function handleChat(request, env, ctx) {
  try {
    if (!ready) { await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))); for (const col of ['del_a', 'del_b']) await env.DB.prepare(`ALTER TABLE chat_friends ADD COLUMN ${col} INTEGER DEFAULT 0`).run().catch(() => {});
      for (const col of ['chat_msgs reply_to INTEGER', 'chat_msgs quote TEXT', 'chat_msgs got_at INTEGER', 'chat_msgs seen_at INTEGER', 'chat_group reply_to INTEGER', 'chat_group quote TEXT']) {
        const [table, name, type] = col.split(' ');
        await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run().catch(() => {});
      }
      ready = true; }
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
    const profile = async (uid) => {
      const row = await db('SELECT data FROM profiles WHERE id=?', uid).first();
      if (!row) return null;
      const p = JSON.parse(row.data);
      return { uid, username: p.username || 'User', avatar: p.avatar || '', tier: tierOf(p), ...badgeFields(p) };
    };
    const chatLimit = async () => {
      const boss = (await db("SELECT data FROM records WHERE node='admins' AND id=?", me).first())?.data === 'true';
      return CHAT_LIMIT[boss ? 3 : (await profile(me))?.tier || 0];
    };
    // Kalau waktunya habis, seluruh isi chat pasangan ini dihapus
    const expire = async (f) => {
      if (f?.reset_at && f.reset_at <= now) {
        await env.DB.batch([db('DELETE FROM chat_msgs WHERE a=? AND b=?', f.a, f.b), db('UPDATE chat_friends SET reset_at=0, read_a=0, read_b=0, del_a=0, del_b=0 WHERE a=? AND b=?', f.a, f.b)]);
        Object.assign(f, { reset_at: 0, read_a: 0, read_b: 0, del_a: 0, del_b: 0 });
      }
    };

    // Teman = saling follow. follows/{target} berisi daftar pengikutnya.
    const followsOf = async (uid) => {
      const row = await db("SELECT data FROM records WHERE node='follows' AND id=?", uid).first();
      return row ? JSON.parse(row.data) || {} : {};
    };
    const relations = async () => {
      const followers = Object.keys(await followsOf(me)).slice(-200);
      const mutual = [], waiting = [];
      for (let i = 0; i < followers.length; i += 90) {
        const part = followers.slice(i, i + 90);
        const rows = await all(`SELECT id, data FROM records WHERE node='follows' AND id IN (${part.map(() => '?').join(',')})`, ...part);
        const followed = new Set(rows.filter((r) => JSON.parse(r.data)?.[me]).map((r) => r.id));
        for (const uid of part) (followed.has(uid) ? mutual : waiting).push(uid);
      }
      // percakapan yang dibuka admin (misalnya soal item dihapus) tetap muncul tanpa saling follow
      for (const r of await all("SELECT a, b FROM chat_friends WHERE status='admin' AND (a=? OR b=?) LIMIT 100", me, me)) {
        const uid = r.a === me ? r.b : r.a;
        if (!mutual.includes(uid)) mutual.push(uid);
        const i = waiting.indexOf(uid);
        if (i >= 0) waiting.splice(i, 1);
      }
      return { mutual, waiting };
    };
    const isAdmin = async () => (await db("SELECT data FROM records WHERE node='admins' AND id=?", me).first())?.data === 'true';
    // Grup komunitas: pengaturan disimpan di _meta (tidak bisa dibaca lewat API data)
    const groupState = async () => {
      const row = await db("SELECT data FROM records WHERE node='_meta' AND id='group'").first();
      const g = { mode: 'all', ttl: 24, resetAt: 0, ...(row ? JSON.parse(row.data) : {}) };
      if (g.resetAt && g.resetAt <= now) {
        g.resetAt = 0;
        await env.DB.batch([db('DELETE FROM chat_group'), saveGroup(g)]);
      }
      return g;
    };
    const friendsWith = async (uid) => (await followsOf(me))[uid] && (await followsOf(uid))[me];
    const adminThread = async () => (await db("SELECT 1 AS x FROM chat_friends WHERE a=? AND b=? AND status='admin'", a, b).first()) !== null;
    const saveGroup = (g) => db("INSERT OR REPLACE INTO records VALUES ('_meta','group',?)", JSON.stringify(g));

    // kutipan balasan dibuat di server, jadi tidak bisa dipalsukan
    const quoteOf = async (m) => (m ? [m.id, JSON.stringify({ n: (await profile(m.sender))?.username || 'User', t: m.text.slice(0, 90) })] : [null, null]);
    // reaksi per pesan; msg_at mencegah reaksi lama menempel ke pesan baru
    const reactsIn = async (room, table) => {
      const rows = await all(`SELECT r.msg_id AS id, r.emoji, r.uid FROM chat_react r JOIN ${table} m ON m.id=r.msg_id AND m.at=r.msg_at WHERE r.room=?`, room);
      const out = {};
      for (const r of rows) {
        const o = (out[r.id] ||= { n: {}, mine: '' });
        o.n[r.emoji] = (o.n[r.emoji] || 0) + 1;
        if (r.uid === me) o.mine = r.emoji;
      }
      return out;
    };
    const react = async (room, m) => {
      const emoji = String(input.emoji || '');
      if (!REACTIONS.includes(emoji)) return bad('EMOJI');
      if (!m) return bad('NOT_FOUND', 404);
      const old = await db('SELECT emoji FROM chat_react WHERE room=? AND msg_id=? AND uid=?', room, m.id, me).first();
      if (old?.emoji === emoji) await db('DELETE FROM chat_react WHERE room=? AND msg_id=? AND uid=?', room, m.id, me).run();
      else await db('INSERT OR REPLACE INTO chat_react VALUES (?,?,?,?,?)', room, m.id, m.at, me, emoji).run();
      return reply({ ok: true });
    };
    const typingIn = async (room) => {
      const rows = await all('SELECT uid FROM chat_typing WHERE room=? AND at>? AND uid!=? LIMIT 5', room, now - 7000, me);
      const names = [];
      for (const r of rows) { const who = await profile(r.uid); if (who) names.push(who.username); }
      return names;
    };
    const stopTyping = (room) => db('DELETE FROM chat_typing WHERE room=? AND uid=?', room, me).run();

    if (op === 'sync') {
      const { mutual, waiting } = await relations();
      const friends = [];
      let open = null;
      // lite: hanya percakapan yang sedang dibuka (daftar lengkap diperbarui sesekali)
      const lite = input.lite === true && !!other;
      for (const peer of lite ? mutual.filter((uid) => uid === other) : mutual) {
        const who = await profile(peer);
        if (!who) continue;
        const [x, y] = pair(me, peer);
        const f = (await db('SELECT * FROM chat_friends WHERE a=? AND b=?', x, y).first()) || { a: x, b: y, ttl: 24, reset_at: 0, read_a: 0, read_b: 0 };
        await expire(f);
        const mine = x === me ? 'read_a' : 'read_b';
        const entry = { ...who, seen: (await db('SELECT at FROM chat_seen WHERE uid=?', peer).first())?.at || 0 };
        if (peer === other) {
          const after = Math.max(0, Number(input.after) || 0);
          const messages = await all('SELECT id, sender, text, at, reply_to, quote FROM chat_msgs WHERE a=? AND b=? AND id>? ORDER BY id DESC LIMIT 100', x, y, after);
          messages.reverse();
          const top = messages.length ? messages[messages.length - 1].id : 0;
          if (top > f[mine]) {
            await env.DB.batch([db(`UPDATE chat_friends SET ${mine}=? WHERE a=? AND b=?`, top, x, y),
              db('UPDATE chat_msgs SET seen_at=? WHERE a=? AND b=? AND sender!=? AND id<=? AND seen_at IS NULL', now, x, y, me, top)]);
            f[mine] = top;
          }
          const ids = (await all('SELECT id FROM chat_msgs WHERE a=? AND b=? ORDER BY id DESC LIMIT 100', x, y)).map((r) => r.id);
          open = { uid: peer, ids, reacts: await reactsIn(`${x}|${y}`, 'chat_msgs'), typing: await typingIn(`${x}|${y}`), messages, ttl: f.ttl, resetAt: f.reset_at, peerRead: x === me ? f.read_b : f.read_a, peerDelivered: (x === me ? f.del_b : f.del_a) || 0 };
        }
        entry.unread = (await db('SELECT COUNT(*) AS n FROM chat_msgs WHERE a=? AND b=? AND sender!=? AND id>?', x, y, me, f[mine]).first()).n;
        entry.last = await db('SELECT id, text, at, sender FROM chat_msgs WHERE a=? AND b=? ORDER BY id DESC LIMIT 1', x, y).first();
        // pesan sudah sampai di perangkat ini
        const got = x === me ? 'del_a' : 'del_b';
        if (entry.last && entry.last.id > (f[got] || 0)) await env.DB.batch([db(`UPDATE chat_friends SET ${got}=? WHERE a=? AND b=?`, entry.last.id, x, y),
          db('UPDATE chat_msgs SET got_at=? WHERE a=? AND b=? AND sender!=? AND id<=? AND got_at IS NULL', now, x, y, me, entry.last.id)]);
        friends.push(entry);
      }
      const followback = [];
      for (const uid of lite ? [] : waiting.slice(-10).reverse()) { const who = await profile(uid); if (who) followback.push(who); }

      const g = await groupState();
      const admin = await isAdmin();
      const group = { mode: g.mode, ttl: g.ttl, resetAt: g.resetAt, admin };
      group.last = await db('SELECT id, sender, text, at FROM chat_group ORDER BY id DESC LIMIT 1').first();
      if (group.last) group.last.name = (await profile(group.last.sender))?.username || 'User';
      group.unread = (await db('SELECT COUNT(*) AS n FROM chat_group WHERE id>? AND sender!=?', Math.max(0, Number(input.seen) || 0), me).first()).n;
      if (other === 'group') {
        const messages = await all('SELECT id, sender, text, at, reply_to, quote FROM chat_group WHERE id>? ORDER BY id DESC LIMIT 100', Math.max(0, Number(input.after) || 0));
        messages.reverse();
        const people = {};
        for (const uid of new Set(messages.map((m) => m.sender))) {
          const who = await profile(uid);
          const boss = (await db("SELECT data FROM records WHERE node='admins' AND id=?", uid).first())?.data === 'true';
          people[uid] = { ...who, uid, username: who?.username || 'User', avatar: who?.avatar || '', admin: boss, tier: who?.tier || 0 };
        }
        // daftar id yang masih ada, supaya pesan yang dihapus admin ikut hilang
        const ids = (await all('SELECT id FROM chat_group ORDER BY id DESC LIMIT 100')).map((r) => r.id);
        if (ids.length) await db('INSERT INTO chat_gread VALUES (?,?,?) ON CONFLICT(uid) DO UPDATE SET last_id=excluded.last_id, at=excluded.at WHERE excluded.last_id > chat_gread.last_id', me, ids[0], now).run();
        // centang biru grup: sudah dibaca minimal satu orang lain
        const read = (await db('SELECT MAX(last_id) AS n FROM chat_gread WHERE uid!=?', me).first())?.n || 0;
        open = { uid: 'group', peerRead: read, reacts: await reactsIn('group', 'chat_group'), typing: await typingIn('group'), messages, people, ids, ttl: g.ttl, resetAt: g.resetAt };
      }
      return reply({ lite,  me, now, max: await chatLimit(), friends, followback, group, open });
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

    if (op === 'typing') {
      if (other !== 'group') {
        if (!(await friendsWith(other)) && !(await adminThread())) return bad('NOT_FRIEND', 403);
      } else if ((await groupState()).mode === 'admin' && !(await isAdmin())) return bad('ADMIN_ONLY', 403);
      await db('INSERT OR REPLACE INTO chat_typing VALUES (?,?,?)', other === 'group' ? 'group' : `${a}|${b}`, me, now).run();
      return reply({ ok: true });
    }
    if (op === 'react' && other === 'group') return react('group', await db('SELECT id, at FROM chat_group WHERE id=?', Number(input.id) || 0).first());
    if (op === 'gdel') {
      const id = Number(input.id) || 0;
      if (await isAdmin()) await db('DELETE FROM chat_group WHERE id=?', id).run();
      else await db('DELETE FROM chat_group WHERE id=? AND sender=?', id, me).run();
      return reply({ ok: true });
    }
    const reactors = async (room, id, at) => {
      const out = [];
      for (const r of await all('SELECT uid, emoji FROM chat_react WHERE room=? AND msg_id=? AND msg_at=? LIMIT 30', room, id, at)) {
        const who = await profile(r.uid);
        if (who) out.push({ ...who, emoji: r.emoji });
      }
      return out;
    };
    if (op === 'ginfo') {
      const m = await db('SELECT id, sender, at FROM chat_group WHERE id=?', Number(input.id) || 0).first();
      if (!m || (m.sender !== me && !(await isAdmin()))) return bad('NOT_FOUND', 404);
      const rows = await all('SELECT uid, at FROM chat_gread WHERE last_id>=? AND uid!=? ORDER BY at DESC LIMIT 30', m.id, m.sender);
      const readers = [];
      for (const r of rows) { const who = await profile(r.uid); if (who) readers.push({ ...who, at: r.at }); }
      return reply({ at: m.at, readers, reactions: await reactors('group', m.id, m.at) });
    }
    if (op === 'gsend') {
      const g = await groupState();
      const admin = await isAdmin();
      if (g.mode === 'admin' && !admin) return bad('ADMIN_ONLY', 403);
      const text = String(input.text || '').trim().slice(0, await chatLimit());
      if (!text) return bad('EMPTY');
      if (!admin) { const until = await spamGuard(env, me, text); if (until) return bad(`MUTED:${until}`, 429); }
      const recent = await db('SELECT COUNT(*) AS n, MAX(at) AS last FROM chat_group WHERE sender=? AND at>?', me, now - 60000).first();
      if (!admin && (recent.n >= 10 || now - (recent.last || 0) < 3000)) return bad('SLOW_DOWN', 429);
      const batch = [
        db('INSERT INTO chat_group (sender,text,at,reply_to,quote) VALUES (?,?,?,?,?)', me, text, now, ...(await quoteOf(await db('SELECT id, sender, text FROM chat_group WHERE id=?', Number(input.reply) || 0).first()))),
        db('DELETE FROM chat_group WHERE id <= (SELECT id FROM chat_group ORDER BY id DESC LIMIT 1 OFFSET 200)')
      ];
      if (!g.resetAt) batch.push(saveGroup({ ...g, resetAt: now + g.ttl * HOUR }));
      await env.DB.batch(batch);
      await stopTyping('group');
      return reply({ ok: true });
    }
    if (op === 'gset' || op === 'gclear') {
      if (!(await isAdmin())) return bad('ADMIN_ONLY', 403);
      const g = await groupState();
      if (op === 'gclear') await env.DB.batch([db('DELETE FROM chat_group'), saveGroup({ ...g, resetAt: 0 }), db('DELETE FROM chat_mute'), db('DELETE FROM chat_hits')]);
      if (op === 'gset') {
        if (input.mode !== undefined) { if (!['all', 'admin'].includes(input.mode)) return bad('MODE'); g.mode = input.mode; }
        if (input.hours !== undefined) {
          const hours = Number(input.hours);
          if (!TTL_CHOICES.includes(hours)) return bad('TTL');
          g.ttl = hours;
          if (g.resetAt) g.resetAt = now + hours * HOUR;
        }
        await saveGroup(g).run();
      }
      return reply({ ok: true });
    }

    if (!other || other === me || !(await profile(other))) return bad('USER');
    let opened = false;
    if (!(await friendsWith(other)) && !(await adminThread())) {
      if (!(await isAdmin())) return bad('NOT_FRIEND', 403);
      opened = true;
    }
    await db("INSERT OR IGNORE INTO chat_friends (a,b,status,by_uid) VALUES (?,?,'ok',?)", a, b, me).run();
    // pesan admin disimpan 7 hari supaya sempat dibaca
    if (opened) await db("UPDATE chat_friends SET status='admin', ttl=168 WHERE a=? AND b=?", a, b).run();
    const f = await db('SELECT * FROM chat_friends WHERE a=? AND b=?', a, b).first();
    await expire(f);
    if (op === 'clear') {
      await env.DB.batch([db('DELETE FROM chat_msgs WHERE a=? AND b=?', a, b), db('UPDATE chat_friends SET reset_at=0, read_a=0, read_b=0, del_a=0, del_b=0 WHERE a=? AND b=?', a, b)]);
      return reply({ ok: true });
    }
    if (op === 'ttl') {
      const hours = Number(input.hours);
      if (!TTL_CHOICES.includes(hours)) return bad('TTL');
      await db('UPDATE chat_friends SET ttl=?, reset_at=CASE WHEN reset_at=0 THEN 0 ELSE ? END WHERE a=? AND b=?', hours, now + hours * HOUR, a, b).run();
      return reply({ ok: true });
    }
    if (op === 'react') return react(`${a}|${b}`, await db('SELECT id, at FROM chat_msgs WHERE id=? AND a=? AND b=?', Number(input.id) || 0, a, b).first());
    if (op === 'del') {
      await db('DELETE FROM chat_msgs WHERE id=? AND a=? AND b=? AND sender=?', Number(input.id) || 0, a, b, me).run();
      return reply({ ok: true });
    }
    if (op === 'info') {
      const m = await db('SELECT at, got_at, seen_at FROM chat_msgs WHERE id=? AND a=? AND b=? AND sender=?', Number(input.id) || 0, a, b, me).first();
      if (!m) return bad('NOT_FOUND', 404);
      return reply({ at: m.at, got: m.got_at || m.seen_at || 0, seen: m.seen_at || 0, reactions: await reactors(`${a}|${b}`, Number(input.id), m.at) });
    }
    if (op === 'send') {
      const text = String(input.text || '').trim().slice(0, await chatLimit());
      if (!text) return bad('EMPTY');
      if (!(await isAdmin())) { const until = await spamGuard(env, me, text); if (until) return bad(`MUTED:${until}`, 429); }
      const recent = await db('SELECT COUNT(*) AS n FROM chat_msgs WHERE a=? AND b=? AND sender=? AND at>?', a, b, me, now - 60000).first();
      if (recent.n >= 25) return bad('SLOW_DOWN', 429);
      await env.DB.batch([
        db('INSERT INTO chat_msgs (a,b,sender,text,at,reply_to,quote) VALUES (?,?,?,?,?,?,?)', a, b, me, text, now, ...(await quoteOf(await db('SELECT id, sender, text FROM chat_msgs WHERE id=? AND a=? AND b=?', Number(input.reply) || 0, a, b).first()))),
        db('UPDATE chat_friends SET reset_at=CASE WHEN reset_at=0 THEN ? ELSE reset_at END WHERE a=? AND b=?', now + f.ttl * HOUR, a, b),
        // simpan hanya 100 pesan terakhir tiap pasangan
        db('DELETE FROM chat_msgs WHERE a=? AND b=? AND id <= (SELECT id FROM chat_msgs WHERE a=? AND b=? ORDER BY id DESC LIMIT 1 OFFSET 100)', a, b, a, b),
        // sapu chat lain yang sudah lewat waktu supaya penyimpanan tidak menumpuk
        db('DELETE FROM chat_msgs WHERE at < ?', now - 168 * HOUR),
        db('DELETE FROM chat_react WHERE msg_at < ?', now - 168 * HOUR)
      ]);
      await stopTyping(`${a}|${b}`);
      const who = await profile(me);
      ctx.waitUntil(push(env, other, { title: who?.username || 'StecyMaster', body: /^\[stiker:\d{1,3}\]$/.test(text) ? 'Stiker' : text.slice(0, 120), uid: me }));
      return reply({ ok: true });
    }
    return bad('NOT_FOUND', 404);
  } catch (e) {
    if (e.message === 'token') return bad('LOGIN', 401);
    console.error(e);
    return bad('INTERNAL', 500);
  }
}
