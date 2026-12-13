// File: api/track-download.js
// Endpoint serverless untuk mencatat jumlah unduhan per item secara aman di sisi server.
// Berlaku untuk SEMUA jenis download (link eksternal, proxy, APK, data URL).
// Aturan: hanya user login terverifikasi, semua user termasuk pemilik dihitung,
// deduplikasi 1x per user per item per 24 jam di downloads/{itemId}/{uid}.

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';
const FIREBASE_DB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';

const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const RATE_MAP = new Map();

function checkRate(ip) {
  const now = Date.now();
  const rec = RATE_MAP.get(ip);
  if (!rec || now - rec.t > 60000) {
    RATE_MAP.set(ip, { t: now, c: 1 });
    return true;
  }
  rec.c += 1;
  return rec.c <= 40;
}

async function verifyIdToken(idToken) {
  if (!idToken) return null;
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data?.users?.[0]?.localId || null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method tidak diizinkan.' });

  const xff = req.headers['x-forwarded-for'];
  const ip = typeof xff === 'string' && xff ? xff.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
  if (!checkRate(ip)) {
    return res.status(429).json({ error: 'Terlalu banyak permintaan.' });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const uid = await verifyIdToken(idToken);
    if (!uid) {
      return res.status(401).json({ error: 'Autentikasi diperlukan untuk mencatat unduhan.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const cleanId = String(body.itemId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      return res.status(400).json({ error: 'itemId tidak valid.' });
    }

    const dbSecret = process.env.FIREBASE_DB_SECRET || '';
    if (!dbSecret) {
      return res.status(503).json({
        error: 'FIREBASE_DB_SECRET belum diatur di Environment Variables Vercel.'
      });
    }

    const authQ = `?auth=${encodeURIComponent(dbSecret)}`;
    const isStatic = cleanId.startsWith('git_');

    // Pastikan item ada jika item dinamis
    if (!isStatic) {
      const existsRes = await fetch(`${FIREBASE_DB_URL}/items_public/${cleanId}/title.json${authQ}`);
      const titleVal = existsRes.ok ? await existsRes.json() : null;
      if (!titleVal) {
        return res.status(404).json({ error: 'Item tidak ditemukan.' });
      }
    }

    const countPath = isStatic
      ? `${FIREBASE_DB_URL}/downloads_static/${cleanId}/downloadCount.json${authQ}`
      : `${FIREBASE_DB_URL}/items_public/${cleanId}/downloadCount.json${authQ}`;

    // Cek deduplikasi 24 jam per user per item (termasuk pemilik item tetap dihitung)
    const dedupUrl = `${FIREBASE_DB_URL}/downloads/${cleanId}/${encodeURIComponent(uid)}.json${authQ}`;
    const prevRes = await fetch(dedupUrl);
    const now = Date.now();
    if (prevRes.ok) {
      const prevVal = await prevRes.json();
      const prevTs = typeof prevVal === 'number' ? prevVal : Number(prevVal?.at || 0);
      if (prevTs && now - prevTs < DEDUP_WINDOW_MS) {
        const curRes = await fetch(countPath);
        const curVal = curRes.ok ? (Number(await curRes.json()) || 0) : 0;
        return res.status(200).json({
          ok: true,
          counted: false,
          reason: 'already_counted_24h',
          downloadCount: curVal
        });
      }
    }

    // Catat marker deduplikasi 24 jam
    await fetch(dedupUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: now })
    });

    // Atomic ServerValue.increment(1) di Realtime Database REST API
    const incTarget = isStatic
      ? `${FIREBASE_DB_URL}/downloads_static/${cleanId}.json${authQ}`
      : `${FIREBASE_DB_URL}/items_public/${cleanId}.json${authQ}`;

    const incRes = await fetch(incTarget, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        downloadCount: { '.sv': { increment: 1 } }
      })
    });

    if (!incRes.ok) {
      const errTxt = await incRes.text();
      return res.status(502).json({ error: 'Gagal memperbarui downloadCount: ' + errTxt.slice(0, 120) });
    }

    const afterRes = await fetch(countPath);
    const latestCount = afterRes.ok ? (Number(await afterRes.json()) || 1) : 1;

    return res.status(200).json({
      ok: true,
      counted: true,
      downloadCount: latestCount
    });
  } catch (err) {
    return res.status(500).json({ error: 'Terjadi kesalahan saat mencatat unduhan.' });
  }
}
