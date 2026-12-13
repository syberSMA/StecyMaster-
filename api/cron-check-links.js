// File: api/cron-check-links.js
// Pemeriksaan kesehatan link aman untuk Vercel Free Tier (< 8 detik per request).
// Mendukung batch 5 link per request (paralelisme 3, timeout 4 detik/link, HEAD -> GET Range: bytes=0-0).
// Selalu membalas JSON (Content-Type: application/json) dan tidak pernah crash tanpa JSON.
import dns from 'dns/promises';
import {
  isPrivateOrLocalHostname,
  isPrivateIpAddress,
  isTempHostUrl,
  isUnverifiableHost,
  looksLikeDeadHtmlText
} from '../link-policy.js';

const FIREBASE_DB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';
const FIREBASE_API_KEY =
  process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';

const MAX_ITEMS_PER_REQUEST = 5;
const MAX_CONCURRENCY = 3;
const LINK_TIMEOUT_MS = 4000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const RATE_MAP = new Map();
function checkRate(ip) {
  const now = Date.now();
  const rec = RATE_MAP.get(ip);
  if (!rec || now - rec.t > 60000) {
    RATE_MAP.set(ip, { t: now, c: 1 });
    return true;
  }
  rec.c += 1;
  return rec.c <= 60;
}

function sendJson(res, status, payload) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).send(JSON.stringify(payload));
}

async function verifyAdminIdToken(idToken) {
  if (!idToken) return false;
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
    if (!res.ok) return false;
    const data = await res.json();
    const uid = data?.users?.[0]?.localId;
    if (!uid) return false;
    const dbSecret = process.env.FIREBASE_DB_SECRET || '';
    const authParam = dbSecret ? `?auth=${encodeURIComponent(dbSecret)}` : '';
    const admRes = await fetch(`${FIREBASE_DB_URL}/admins/${encodeURIComponent(uid)}.json${authParam}`);
    if (!admRes.ok) return false;
    const isAdm = await admRes.json();
    return isAdm === true;
  } catch {
    return false;
  }
}

async function probeSingleLinkSafe(rawUrl) {
  const urlStr = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!urlStr || !urlStr.startsWith('http')) {
    return { status: 'unverifiable', reason: 'Bukan URL HTTP(S)' };
  }
  if (isTempHostUrl(urlStr)) {
    return { status: 'broken', reason: 'Hosting sementara (diblokir)' };
  }
  if (isUnverifiableHost(urlStr)) {
    return { status: 'unverifiable', reason: 'Host tidak dapat diverifikasi otomatis' };
  }

  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { status: 'broken', reason: 'Format URL tidak valid' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { status: 'broken', reason: 'Protokol tidak didukung' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHostname(host)) {
    return { status: 'broken', reason: 'Host privat/lokal diblokir (SSRF)' };
  }
  try {
    const records = await dns.lookup(host, { all: true });
    for (const r of records) {
      if (isPrivateIpAddress(r.address)) {
        return { status: 'broken', reason: 'IP privat diblokir (SSRF)' };
      }
    }
  } catch {
    return { status: 'unverifiable', reason: 'DNS tidak merespons' };
  }

  const runFetch = async (method, extraHeaders = {}) => {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), LINK_TIMEOUT_MS);
    try {
      return await fetch(urlStr, {
        method,
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': BROWSER_UA, ...extraHeaders }
      });
    } finally {
      clearTimeout(tid);
    }
  };

  try {
    let resp = await runFetch('HEAD');
    // Fallback GET dengan Range: bytes=0-0 bila HEAD ditolak (405/403/501)
    if (resp.status === 405 || resp.status === 403 || resp.status === 501) {
      resp = await runFetch('GET', { Range: 'bytes=0-0' });
    }

    if (resp.status === 404 || resp.status === 410 || resp.status === 451) {
      return { status: 'broken', reason: `HTTP ${resp.status}` };
    }
    if (resp.status >= 200 && resp.status < 400) {
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') && resp.body) {
        try {
          const sample = (await resp.text()).slice(0, 600);
          if (looksLikeDeadHtmlText(sample)) {
            return { status: 'broken', reason: 'Halaman HTML error / file dihapus' };
          }
        } catch {}
      }
      return { status: 'active', reason: `HTTP ${resp.status}` };
    }
    return { status: 'unverifiable', reason: `HTTP ${resp.status}` };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { status: 'unverifiable', reason: 'Timeout (> 4 detik)' };
    }
    return { status: 'unverifiable', reason: 'Gagal terhubung ke host' };
  }
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      try {
        results[cur] = await worker(items[cur]);
      } catch (e) {
        results[cur] = {
          id: items[cur]?.id || '',
          status: 'unverifiable',
          reason: 'Gagal memeriksa link'
        };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  try {
    if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'Method tidak diizinkan.' });
    }

    const xff = req.headers['x-forwarded-for'];
    const ip = typeof xff === 'string' && xff ? xff.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
    if (!checkRate(ip)) {
      return sendJson(res, 429, { ok: false, error: 'Terlalu banyak permintaan pemeriksaan. Tunggu sebentar.' });
    }

    const cronSecret = process.env.CRON_SECRET || '';
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const isVercelCron = Boolean(req.headers['x-vercel-cron']) || (cronSecret && bearer === cronSecret);
    const isAdminUser = isVercelCron ? true : await verifyAdminIdToken(bearer);

    if (!isAdminUser) {
      return sendJson(res, 401, { ok: false, error: 'Akses ditolak: hanya Admin yang dapat menjalankan pemeriksaan.' });
    }

    let body = {};
    if (req.method === 'POST') {
      try {
        body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Payload JSON tidak valid.' });
      }
    }

    let batchItems = [];
    if (Array.isArray(body.items) && body.items.length > 0) {
      batchItems = body.items.slice(0, MAX_ITEMS_PER_REQUEST).map((it) => ({
        id: String(it?.id || ''),
        url_file: String(it?.url_file || '')
      }));
    } else {
      // Mode Cron otomatis: ambil maksimal 5 item terlama yang belum dicek
      const pubRes = await fetch(`${FIREBASE_DB_URL}/items_public.json`);
      if (!pubRes.ok) {
        return sendJson(res, 502, { ok: false, error: 'Gagal membaca daftar item dari database.' });
      }
      const pubObj = (await pubRes.json()) || {};
      batchItems = Object.entries(pubObj)
        .filter(([, v]) => v && typeof v === 'object' && String(v.category || '').toLowerCase() !== 'server' && typeof v.url_file === 'string' && v.url_file.startsWith('http'))
        .sort((a, b) => (Number(a[1].linkCheckedAt) || 0) - (Number(b[1].linkCheckedAt) || 0))
        .slice(0, MAX_ITEMS_PER_REQUEST)
        .map(([id, v]) => ({ id, url_file: v.url_file }));
    }

    const results = await runWithConcurrency(batchItems, MAX_CONCURRENCY, async (item) => {
      const probe = await probeSingleLinkSafe(item.url_file);
      return {
        id: item.id,
        status: probe.status,
        reason: probe.reason
      };
    });

    const summary = {
      ok: true,
      checked: results.length,
      active: results.filter((r) => r.status === 'active').length,
      unverifiable: results.filter((r) => r.status === 'unverifiable').length,
      failing: results.filter((r) => r.status === 'broken').length,
      results
    };
    return sendJson(res, 200, summary);
  } catch (err) {
    console.error('[api/cron-check-links] Unhandled error:', err);
    return sendJson(res, 500, { ok: false, error: 'Terjadi kesalahan internal saat memeriksa link.' });
  }
}
