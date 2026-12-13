// File: api/mirror-file.js
// Admin-only endpoint untuk menyalin ("Amankan file") dari URL asal ke storage permanen sendiri.
// Keamanan: verifikasi Firebase Auth ID token + status Admin di RTDB, proteksi SSRF (DNS & IP privat),
// batas ukuran (maks 90MB), timeout, serta tolak 404/HTML error.

import dns from 'dns/promises';
import {
  isPrivateOrLocalHostname,
  isPrivateIpAddress,
  isBinaryExpected,
  looksLikeDeadHtmlText,
  MAX_MIRROR_BYTES
} from '../link-policy.js';

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';
const FIREBASE_DB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

async function verifyAdminFromRequest(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw Object.assign(new Error('Token autentikasi Admin diperlukan.'), { status: 401 });
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    throw Object.assign(new Error('Token autentikasi kosong.'), { status: 401 });
  }

  // 1. Verifikasi ID token ke Firebase Identity Toolkit
  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    }
  );
  if (!lookupRes.ok) {
    throw Object.assign(new Error('Sesi login tidak valid atau kedaluwarsa.'), { status: 401 });
  }
  const lookupData = await lookupRes.json();
  const uid = lookupData?.users?.[0]?.localId;
  if (!uid) {
    throw Object.assign(new Error('UID pengguna tidak ditemukan.'), { status: 401 });
  }

  // 2. Cek hak Admin pada Firebase RTDB (admins/{uid} atau profiles/{uid}/role)
  const [admRes, roleRes] = await Promise.all([
    fetch(`${FIREBASE_DB_URL}/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`),
    fetch(`${FIREBASE_DB_URL}/profiles/${encodeURIComponent(uid)}/role.json?auth=${encodeURIComponent(idToken)}`)
  ]);
  const isAdmFlag = admRes.ok ? (await admRes.json()) === true : false;
  const roleVal = roleRes.ok ? String((await roleRes.json()) || '').toLowerCase() : '';
  if (!isAdmFlag && roleVal !== 'admin' && roleVal !== 'dev') {
    throw Object.assign(new Error('Akses ditolak: hanya Admin yang dapat mengamankan file.'), { status: 403 });
  }
  return { uid, idToken };
}

async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw Object.assign(new Error('URL sumber tidak valid.'), { status: 400 });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new Error('Hanya URL http/https yang diizinkan.'), { status: 400 });
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHostname(host)) {
    throw Object.assign(new Error('Host lokal/privat diblokir demi keamanan (SSRF).'), { status: 403 });
  }
  const records = await dns.lookup(host, { all: true });
  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw Object.assign(new Error('Alamat IP privat diblokir demi keamanan (SSRF).'), { status: 403 });
    }
  }
  return parsed;
}

function sanitizeMirrorFilename(rawName, fallbackUrl) {
  const urlPart = (() => {
    try {
      return decodeURIComponent(new URL(fallbackUrl).pathname.split('/').pop() || '');
    } catch {
      return '';
    }
  })();
  let clean = (rawName || urlPart || 'stecymaster_file.zip')
    .replace(/[\r\n"\\/]/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 100);
  if (!clean) clean = 'stecymaster_file.zip';
  if (!clean.includes('.')) clean += '.zip';
  return clean;
}

async function uploadToPermanentStorage(buffer, filename, contentType) {
  // Prioritas 1: Vercel Blob (storage sendiri di Vercel — set BLOB_READ_WRITE_TOKEN di Vercel Env)
  const blobToken = process.env.BLOB_READ_WRITE_TOKEN;
  if (blobToken) {
    const keyPath = `stecymaster-mirror/${Date.now()}_${filename}`;
    const blobRes = await fetch(`https://blob.vercel-storage.com/${encodeURIComponent(keyPath)}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${blobToken}`,
        'x-content-type': contentType || 'application/octet-stream',
        'x-add-random-suffix': '1'
      },
      body: buffer
    });
    if (blobRes.ok) {
      const json = await blobRes.json();
      if (json && json.url && json.url.startsWith('https://')) {
        return { url: json.url, provider: 'vercel-blob' };
      }
    }
  }

  // Prioritas 2: Firebase Storage bucket sendiri (jika FIREBASE_STORAGE_BUCKET + token diatur)
  const fbBucket = process.env.FIREBASE_STORAGE_BUCKET;
  const fbStorageToken = process.env.FIREBASE_STORAGE_TOKEN;
  if (fbBucket && fbStorageToken) {
    const objName = `mirrored_items/${Date.now()}_${filename}`;
    const fbRes = await fetch(
      `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(fbBucket)}/o?uploadType=media&name=${encodeURIComponent(objName)}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${fbStorageToken}`,
          'Content-Type': contentType || 'application/octet-stream'
        },
        body: buffer
      }
    );
    if (fbRes.ok) {
      const meta = await fbRes.json();
      const dlToken = meta?.downloadTokens || '';
      const dlUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(fbBucket)}/o/${encodeURIComponent(objName)}?alt=media${dlToken ? '&token=' + encodeURIComponent(dlToken) : ''}`;
      return { url: dlUrl, provider: 'firebase-storage' };
    }
  }

  // Prioritas 3: Catbox permanen (files.catbox.moe — permanen, BUKAN litterbox sementara)
  const fd = new FormData();
  fd.append('reqtype', 'fileupload');
  if (process.env.CATBOX_USERHASH) {
    fd.append('userhash', process.env.CATBOX_USERHASH);
  }
  fd.append('fileToUpload', new Blob([buffer], { type: contentType || 'application/octet-stream' }), filename);

  const cbRes = await fetch('https://catbox.moe/user/api.php', {
    method: 'POST',
    body: fd
  });
  const cbText = (await cbRes.text()).trim();
  if (cbRes.ok && cbText.startsWith('https://files.catbox.moe/')) {
    return { url: cbText, provider: 'catbox-permanent' };
  }

  throw new Error('Gagal menyimpan salinan file ke storage permanen: ' + cbText.slice(0, 120));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method tidak diizinkan.' });

  try {
    await verifyAdminFromRequest(req);

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const sourceUrl = String(body.sourceUrl || '').trim();
    const suggestedName = String(body.filename || '').trim();

    const parsed = await assertSafePublicUrl(sourceUrl);
    const filename = sanitizeMirrorFilename(suggestedName, parsed.toString());

    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 55000);

    try {
      const upstream = await fetch(parsed.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*' }
      });

      if (upstream.status === 404 || upstream.status === 410) {
        clearTimeout(tid);
        return res.status(410).json({ error: `File asal sudah mati/kedaluwarsa (HTTP ${upstream.status}).` });
      }
      if (!upstream.ok) {
        clearTimeout(tid);
        return res.status(502).json({ error: `Gagal mengunduh file asal (HTTP ${upstream.status}).` });
      }

      const contentType = (upstream.headers.get('content-type') || 'application/octet-stream').toLowerCase();
      if (contentType.includes('text/html') && (isBinaryExpected(filename) || !filename.endsWith('.html'))) {
        clearTimeout(tid);
        return res.status(400).json({ error: 'URL asal mengembalikan halaman HTML, bukan file langsung.' });
      }

      const clHeader = upstream.headers.get('content-length');
      if (clHeader && Number(clHeader) > MAX_MIRROR_BYTES) {
        clearTimeout(tid);
        return res.status(413).json({ error: 'Ukuran file melebihi batas maksimum 90MB.' });
      }

      // Baca stream dengan batas ukuran ketat agar tidak kehabisan memori
      const chunks = [];
      let totalBytes = 0;
      if (upstream.body && typeof upstream.body.getReader === 'function') {
        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.length;
          if (totalBytes > MAX_MIRROR_BYTES) {
            try { await reader.cancel(); } catch {}
            clearTimeout(tid);
            return res.status(413).json({ error: 'Ukuran file melebihi batas maksimum 90MB.' });
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const ab = await upstream.arrayBuffer();
        if (ab.byteLength > MAX_MIRROR_BYTES) {
          clearTimeout(tid);
          return res.status(413).json({ error: 'Ukuran file melebihi batas maksimum 90MB.' });
        }
        chunks.push(Buffer.from(ab));
        totalBytes = ab.byteLength;
      }

      clearTimeout(tid);
      if (totalBytes === 0) {
        return res.status(400).json({ error: 'File asal kosong (0 byte).' });
      }

      const fullBuffer = Buffer.concat(chunks);
      const headText = fullBuffer.subarray(0, 512).toString('utf8').trim();
      if (
        (headText.toLowerCase().startsWith('<!doctype html') ||
          headText.toLowerCase().startsWith('<html') ||
          looksLikeDeadHtmlText(headText)) &&
        !filename.toLowerCase().endsWith('.html')
      ) {
        return res.status(400).json({ error: 'Isi file asal berupa halaman error HTML / kedaluwarsa.' });
      }

      const stored = await uploadToPermanentStorage(fullBuffer, filename, contentType);
      return res.status(200).json({
        ok: true,
        mirroredUrl: stored.url,
        originalUrl: sourceUrl,
        storageProvider: stored.provider,
        sizeBytes: totalBytes
      });
    } finally {
      clearTimeout(tid);
    }
  } catch (err) {
    const code = err?.status || 500;
    return res.status(code).json({ error: err?.message || 'Gagal mengamankan file.' });
  }
}
