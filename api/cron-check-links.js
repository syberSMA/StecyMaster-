
// File: api/cron-check-links.js
// Pemeriksaan kesehatan link berkala (Vercel Cron harian atau dipicu manual oleh Admin).
// Fitur: batas jumlah item per eksekusi (BATCH_LIMIT), jeda antar permintaan (DELAY_MS),
// 3x gagal berturut-turut -> status 'dead' (tidak menghapus item) + notifikasi otomatis ke uploader.

import { probeSingleLink } from './check-link.js';
import { CRON_FAIL_THRESHOLD, isTempHostUrl } from '../link-policy.js';

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';
const FIREBASE_DB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';

const BATCH_LIMIT = Number(process.env.LINK_CRON_BATCH_LIMIT || 20);
const DELAY_MS = Number(process.env.LINK_CRON_DELAY_MS || 600);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function authorizeCronOrAdmin(req) {
  const authHeader = req.headers.authorization || '';
  const cronSecret = process.env.CRON_SECRET || '';

  // 1. Dipanggil oleh Vercel Cron (Header: Authorization: Bearer <CRON_SECRET>)
  if (cronSecret && authHeader === `Bearer ${cronSecret}`) {
    return { mode: 'cron', dbAuthParam: process.env.FIREBASE_DB_SECRET ? `?auth=${encodeURIComponent(process.env.FIREBASE_DB_SECRET)}` : '' };
  }

  // 2. Dipicu manual oleh Admin yang sedang login (Bearer <Firebase ID Token>)
  if (authHeader.startsWith('Bearer ')) {
    const idToken = authHeader.slice(7).trim();
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
    if (lookupRes.ok) {
      const data = await lookupRes.json();
      const uid = data?.users?.[0]?.localId;
      if (uid) {
        const [admRes, roleRes] = await Promise.all([
          fetch(`${FIREBASE_DB_URL}/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`),
          fetch(`${FIREBASE_DB_URL}/profiles/${encodeURIComponent(uid)}/role.json?auth=${encodeURIComponent(idToken)}`)
        ]);
        const isAdm = admRes.ok && (await admRes.json()) === true;
        const role = roleRes.ok ? String((await roleRes.json()) || '').toLowerCase() : '';
        if (isAdm || role === 'admin' || role === 'dev') {
          return { mode: 'admin', dbAuthParam: `?auth=${encodeURIComponent(idToken)}` };
        }
      }
    }
  }

  throw Object.assign(new Error('Unauthorized: hanya Vercel Cron atau Admin yang diizinkan.'), { status: 401 });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const authCtx = await authorizeCronOrAdmin(req);
    const itemsRes = await fetch(`${FIREBASE_DB_URL}/items_public.json${authCtx.dbAuthParam}`);
    if (!itemsRes.ok) {
      return res.status(502).json({ error: 'Gagal membaca koleksi items_public dari Firebase.' });
    }
    const rawItems = (await itemsRes.json()) || {};

    // Pilih kandidat non-Server yang memiliki URL http(s), diurutkan dari yang paling lama belum dicek
    const candidates = Object.entries(rawItems)
      .filter(([, it]) => {
        if (!it || typeof it !== 'object') return false;
        if (String(it.category || '').toLowerCase() === 'server') return false;
        const u = String(it.url_file || '').trim();
        return u.startsWith('http://') || u.startsWith('https://');
      })
      .sort((a, b) => (Number(a[1].linkCheckedAt) || 0) - (Number(b[1].linkCheckedAt) || 0))
      .slice(0, BATCH_LIMIT);

    const summary = {
      checked: 0,
      active: 0,
      unverifiable: 0,
      failing: 0,
      markedDead: 0,
      notifiedUploaders: 0,
      details: []
    };

    for (const [itemId, item] of candidates) {
      const now = Date.now();
      const prevFails = Number(item.linkFailCount) || 0;
      const prevStatus = String(item.linkStatus || 'active');

      // Jalankan probe ringan (HEAD / Range 0-511, timeout 8s)
      const result = await probeSingleLink(item.url_file, 'file', 8000);
      summary.checked += 1;

      const patch = { linkCheckedAt: now };
      let shouldNotifyUploader = false;

      if (result.status === 'active') {
        patch.linkStatus = 'active';
        patch.linkFailCount = 0;
        patch.linkLastError = null;
        summary.active += 1;
      } else if (result.status === 'unverifiable') {
        patch.linkStatus = prevStatus === 'dead' ? 'dead' : 'unverifiable';
        summary.unverifiable += 1;
      } else {
        // Gagal (broken 404/410/expired atau blocked_temp_host)
        const nextFails = prevFails + 1;
        patch.linkFailCount = nextFails;
        patch.linkLastError = result.reason || 'Link bermasalah';

        if (nextFails >= CRON_FAIL_THRESHOLD) {
          patch.linkStatus = 'dead';
          summary.markedDead += 1;
          if (prevStatus !== 'dead' && item.uid) {
            shouldNotifyUploader = true;
          }
        } else {
          patch.linkStatus = isTempHostUrl(item.url_file) ? 'broken' : (prevStatus === 'dead' ? 'dead' : 'broken');
          summary.failing += 1;
        }
      }

      // Simpan update status link ke Firebase (TIDAK menghapus item)
      await fetch(`${FIREBASE_DB_URL}/items_public/${encodeURIComponent(itemId)}.json${authCtx.dbAuthParam}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });

      // Kirim notifikasi ke uploader jika baru saja ditetapkan berstatus 'dead'
      if (shouldNotifyUploader && item.uid) {
        const notifRes = await fetch(
          `${FIREBASE_DB_URL}/notifications/${encodeURIComponent(item.uid)}.json${authCtx.dbAuthParam}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'link_dead',
              itemId: itemId,
              title: item.title || 'Item',
              reason: `Link download item "${item.title || 'Item'}" tidak dapat diakses. Mohon perbarui link.`,
              time: now,
              read: false
            })
          }
        );
        if (notifRes.ok) summary.notifiedUploaders += 1;
      }

      summary.details.push({
        id: itemId,
        title: item.title || '',
        status: patch.linkStatus,
        failCount: patch.linkFailCount ?? prevFails,
        reason: result.reason || ''
      });

      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }

    return res.status(200).json({ ok: true, ...summary });
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Gagal menjalankan cron pemeriksaan link.' });
  }
}
