// File: api/admin-user.js
// Endpoint serverless Vercel untuk aksi privilese tinggi Admin (Banned / Unban / Hapus Total Akun Firebase Auth).
// Memverifikasi ID token pemanggil dan keberadaannya di /admins.
// Menggunakan Firebase Admin SDK bila FIREBASE_SERVICE_ACCOUNT tersedia di Environment Variables Vercel.
// Bila belum dikonfigurasi, mengembalikan { ok: false, configured: false } agar klien tetap menyelesaikan pembersihan RTDB.

const FIREBASE_DB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';
const FIREBASE_API_KEY =
  process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';

function sendJson(res, status, payload) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).send(JSON.stringify(payload));
}

function parseServiceAccount(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      parsed = JSON.parse(decoded);
    } catch {
      return null;
    }
  }
  if (parsed && typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

async function verifyCallerIsAdmin(idToken) {
  if (!idToken) return null;
  try {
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
    const uid = data?.users?.[0]?.localId;
    if (!uid) return null;
    const dbSecret = process.env.FIREBASE_DB_SECRET || '';
    const authQ = dbSecret ? `?auth=${encodeURIComponent(dbSecret)}` : '';
    const admRes = await fetch(`${FIREBASE_DB_URL}/admins/${encodeURIComponent(uid)}.json${authQ}`);
    if (!admRes.ok) return null;
    const isAdm = await admRes.json();
    return isAdm === true ? uid : null;
  } catch {
    return null;
  }
}

async function checkTargetIsAdmin(targetUid) {
  try {
    const dbSecret = process.env.FIREBASE_DB_SECRET || '';
    const authQ = dbSecret ? `?auth=${encodeURIComponent(dbSecret)}` : '';
    const r = await fetch(`${FIREBASE_DB_URL}/admins/${encodeURIComponent(targetUid)}.json${authQ}`);
    if (!r.ok) return false;
    return (await r.json()) === true;
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  try {
    if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method tidak diizinkan.' });

    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const callerUid = await verifyCallerIsAdmin(idToken);
    if (!callerUid) {
      return sendJson(res, 401, { ok: false, error: 'Akses ditolak: hanya Admin terverifikasi di /admins.' });
    }

    let body = {};
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Payload JSON tidak valid.' });
    }

    const action = String(body.action || '').trim();
    const targetUid = String(body.targetUid || '').trim();
    if (!targetUid || !['ban', 'unban', 'delete'].includes(action)) {
      return sendJson(res, 400, { ok: false, error: 'Parameter action atau targetUid tidak valid.' });
    }
    if (targetUid === callerUid) {
      return sendJson(res, 403, { ok: false, error: 'Tidak dapat memblokir atau menghapus akun sendiri.' });
    }
    if (await checkTargetIsAdmin(targetUid)) {
      return sendJson(res, 403, { ok: false, error: 'Tidak dapat memblokir atau menghapus akun Admin lain.' });
    }

    const serviceAccount = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT || '');
    if (!serviceAccount) {
      return sendJson(res, 501, {
        ok: false,
        configured: false,
        error: 'FIREBASE_SERVICE_ACCOUNT belum diatur di Environment Variables Vercel.'
      });
    }

    let adminSdk;
    try {
      adminSdk = (await import('firebase-admin')).default;
    } catch {
      return sendJson(res, 501, {
        ok: false,
        configured: false,
        error: 'Paket firebase-admin belum terpasang di package.json.'
      });
    }

    if (!adminSdk.apps.length) {
      adminSdk.initializeApp({
        credential: adminSdk.credential.cert(serviceAccount),
        databaseURL: FIREBASE_DB_URL
      });
    }

    if (action === 'ban') {
      await adminSdk.auth().updateUser(targetUid, { disabled: true });
      await adminSdk.auth().revokeRefreshTokens(targetUid);
      return sendJson(res, 200, { ok: true, configured: true, action: 'ban', targetUid });
    }
    if (action === 'unban') {
      await adminSdk.auth().updateUser(targetUid, { disabled: false });
      return sendJson(res, 200, { ok: true, configured: true, action: 'unban', targetUid });
    }
    if (action === 'delete') {
      try {
        await adminSdk.auth().revokeRefreshTokens(targetUid);
      } catch {}
      try {
        await adminSdk.auth().deleteUser(targetUid);
      } catch (delErr) {
        if (delErr?.code !== 'auth/user-not-found') throw delErr;
      }
      return sendJson(res, 200, { ok: true, configured: true, action: 'delete', targetUid });
    }

    return sendJson(res, 400, { ok: false, error: 'Aksi tidak dikenal.' });
  } catch (err) {
    console.error('[api/admin-user] Error:', err);
    return sendJson(res, 500, { ok: false, error: 'Terjadi kesalahan saat memproses akun di Firebase Auth.' });
  }
}
