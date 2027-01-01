// Kode redeem: admin membuat kode + batas klaim, satu akun satu kali. Hadiah: ring profil 2027.
import { verifyToken } from './db-api.js';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS redeem_codes (code TEXT PRIMARY KEY, max INTEGER, until INTEGER, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS redeem_claims (code TEXT, uid TEXT, at INTEGER, PRIMARY KEY (code, uid))',
  'CREATE TABLE IF NOT EXISTS redeem_tries (uid TEXT, at INTEGER)'
];
let ready = false;
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
// kode hadiah bawaan: 7 akun. Dibuat sekali saat pertama kali diklaim; kalau dihapus admin tidak muncul lagi.
const GIFT = { hash: '501bfbe4297ae7cdf30c62d49e68a7e92695344c9e9fb3085d1da85ef1f49519', max: 7 };
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const clean = (v) => String(v || '').trim().toUpperCase().slice(0, 24);

export async function handleRedeem(request, env) {
  try {
    if (request.method !== 'POST') return reply({ error: 'METHOD' }, 405);
    const auth = await verifyToken(request, env);
    if (!auth) return reply({ error: 'LOGIN' }, 401);
    if (!ready) { await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))); ready = true; }
    const db = (sql, ...a) => env.DB.prepare(sql).bind(...a);
    const me = auth.uid, now = Date.now();
    const op = new URL(request.url).pathname.split('/')[3];
    const input = await request.json().catch(() => ({}));
    const admin = (await db("SELECT data FROM records WHERE node='admins' AND id=?", me).first())?.data === 'true';

    if (op === 'claim') {
      const ban = await db("SELECT data FROM records WHERE node='banned' AND id=?", me).first();
      if (ban) { const b = JSON.parse(ban.data); if (!b.until || b.until > now) return reply({ error: 'BANNED' }, 403); }
      // tebak-tebakan kode dibatasi 8 kali per 10 menit
      await db('DELETE FROM redeem_tries WHERE at<?', now - 600000).run();
      if ((await db('SELECT COUNT(*) AS n FROM redeem_tries WHERE uid=?', me).first()).n >= 8) return reply({ error: 'TUNGGU' }, 429);
      await db('INSERT INTO redeem_tries VALUES (?,?)', me, now).run();
      const code = clean(input.code);
      if (await sha256(code) === GIFT.hash) {
        await env.DB.batch([
          db("INSERT OR IGNORE INTO redeem_codes SELECT ?,?,0,? WHERE NOT EXISTS (SELECT 1 FROM records WHERE node='_meta' AND id='gift2027')", code, GIFT.max, now),
          db("INSERT OR IGNORE INTO records (node,id,data) VALUES ('_meta','gift2027','true')")
        ]);
      }
      const row = await db('SELECT * FROM redeem_codes WHERE code=?', code).first();
      if (!row) return reply({ error: 'SALAH' }, 404);
      if (row.until && now > row.until) return reply({ error: 'BERAKHIR' }, 410);
      const saved = await db('SELECT data FROM profiles WHERE id=?', me).first();
      if (!saved) return reply({ error: 'PROFIL' }, 400);
      if (JSON.parse(saved.data).ring2027 === true) return reply({ error: 'SUDAH' }, 409);
      // satu perintah SQL, jadi dua orang yang klaim bersamaan tidak bisa melewati batas
      const done = await db('INSERT OR IGNORE INTO redeem_claims SELECT ?,?,? WHERE (SELECT COUNT(*) FROM redeem_claims WHERE code=?) < ?', code, me, now, code, row.max).run();
      if (!done.meta.changes && !(await db('SELECT 1 AS x FROM redeem_claims WHERE code=? AND uid=?', code, me).first())) return reply({ error: 'HABIS' }, 410);
      await db("UPDATE profiles SET data=json_set(data,'$.ring2027',json('true'),'$.ringOn','ny2027') WHERE id=?", me).run();
      return reply({ ok: true });
    }

    if (!admin) return reply({ error: 'ADMIN' }, 403);
    if (op === 'create') {
      const code = clean(input.code), max = Math.floor(Number(input.max)), days = Math.floor(Number(input.days) || 0);
      if (!/^[A-Z0-9-]{4,24}$/.test(code)) return reply({ error: 'FORMAT' }, 400);
      if (!(max >= 1 && max <= 100000)) return reply({ error: 'LIMIT' }, 400);
      await db('INSERT INTO redeem_codes VALUES (?,?,?,?) ON CONFLICT(code) DO UPDATE SET max=excluded.max, until=excluded.until', code, max, days > 0 ? now + days * 86400000 : 0, now).run();
    } else if (op === 'remove') {
      await db('DELETE FROM redeem_codes WHERE code=?', clean(input.code)).run();
    } else if (op !== 'list') return reply({ error: 'NOT_FOUND' }, 404);
    const { results } = await db('SELECT c.code, c.max, c.until, (SELECT COUNT(*) FROM redeem_claims x WHERE x.code=c.code) AS used FROM redeem_codes c ORDER BY c.created DESC').all();
    return reply({ codes: results });
  } catch (e) {
    console.error(e);
    return reply({ error: 'INTERNAL' }, 500);
  }
}
