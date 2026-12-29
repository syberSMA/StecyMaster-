// Sementara: menerima data pindahan. Hapus setelah migrasi selesai.
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS items (node TEXT, id TEXT, uid TEXT, category TEXT, created_at INTEGER, data TEXT, PRIMARY KEY (node, id))',
  'CREATE INDEX IF NOT EXISTS items_new ON items (node, created_at)',
  'CREATE INDEX IF NOT EXISTS items_cat ON items (node, category, created_at)',
  'CREATE INDEX IF NOT EXISTS items_uid ON items (node, uid)',
  'CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, data TEXT)',
  'CREATE TABLE IF NOT EXISTS comments (item_id TEXT, id TEXT, created_at INTEGER, data TEXT, PRIMARY KEY (item_id, id))',
  'CREATE TABLE IF NOT EXISTS records (node TEXT, id TEXT, data TEXT, PRIMARY KEY (node, id))'
];
const SQL = {
  items: 'INSERT OR REPLACE INTO items VALUES (?,?,?,?,?,?)',
  profiles: 'INSERT OR REPLACE INTO profiles VALUES (?,?)',
  comments: 'INSERT OR REPLACE INTO comments VALUES (?,?,?,?)',
  records: 'INSERT OR REPLACE INTO records VALUES (?,?,?)'
};
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleImport(request, env) {
  const key = env.IMPORT_KEY || '';
  if (key.length < 12) return new Response('Not Found', { status: 404 });
  if (request.headers.get('X-Import-Key') !== key) return json({ error: 'Kunci salah' }, 401);
  const url = new URL(request.url);
  try {
    if (url.pathname === '/api/import/init') {
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
      if (url.searchParams.get('replace') === '1') {
        const live = await env.DB.prepare("SELECT 1 FROM records WHERE node = '_meta' AND id = 'live'").first();
        if (live) return json({ error: 'Situs sudah menulis data baru, import ulang ditolak supaya tidak menimpa' }, 409);
        await env.DB.batch(Object.keys(SQL).map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
      }
      return json({ ok: true });
    }
    if (url.pathname === '/api/import/media' && request.method === 'PUT') {
      const name = url.searchParams.get('key') || '';
      if (!/^(pub|priv)\//.test(name)) return json({ error: 'key tidak valid' }, 400);
      const body = await request.arrayBuffer();
      const old = await env.FILES.getWithMetadata(name, 'stream');
      if (old.value) old.value.cancel();
      if (!old.value || old.metadata?.size !== body.byteLength) {
        await env.FILES.put(name, body, { metadata: { type: request.headers.get('Content-Type'), size: body.byteLength } });
      }
      return json({ ok: true });
    }
    if (url.pathname === '/api/import/rows' && request.method === 'POST') {
      const { table, rows } = await request.json();
      if (!SQL[table] || !Array.isArray(rows) || rows.length > 40) return json({ error: 'data tidak valid' }, 400);
      await env.DB.batch(rows.map((r) => env.DB.prepare(SQL[table]).bind(...r)));
      return json({ ok: true });
    }
    if (url.pathname === '/api/import/count') {
      const out = {};
      for (const t of Object.keys(SQL)) out[t] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}${t === 'records' ? " WHERE node != '_meta'" : ''}`).first()).n;
      return json(out);
    }
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
  return new Response('Not Found', { status: 404 });
}
