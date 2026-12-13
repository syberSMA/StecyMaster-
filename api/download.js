// File: api/download.js
// Proxy unduhan aman: menolak HTML error (404/410/expired) agar tidak pernah diunduh sebagai file.
import dns from 'dns/promises';
import {
  isPrivateOrLocalHostname,
  isPrivateIpAddress,
  isBinaryExpected,
  looksLikeDeadHtmlText,
  DEAD_LINK_USER_MESSAGE
} from '../link-policy.js';

const ALLOWED_HOSTS = new Set([
  'files.catbox.moe',
  'i.ibb.co',
  'i.ibb.co.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
  'dropbox.com',
  'dl.dropboxusercontent.com',
  'www.dropbox.com',
  'mediafire.com',
  'www.mediafire.com',
  'drive.google.com',
  'docs.google.com',
  'drive.usercontent.google.com',
  'firebasestorage.googleapis.com',
  'stetecymasterfire.firebasestorage.app',
  'public.blob.vercel-storage.com',
  'pixeldrain.com',
  // Host lama tetap bisa dicek proxy untuk mengembalikan status LINK_DEAD (410) yang jelas ke aplikasi
  'tmpfiles.org',
  'litter.catbox.moe',
  'litterbox.catbox.moe',
  'gofile.io',
  'store1.gofile.io',
  'store2.gofile.io',
  'store3.gofile.io',
  'store4.gofile.io',
  'store5.gofile.io'
]);

const MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE = /^download\d*\.mediafire\.com$/i;
const VERCEL_BLOB_SUBDOMAIN_RE = /^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i;

function isAllowedDownloadHost(hostname) {
  const h = (hostname || '').toLowerCase();
  if (ALLOWED_HOSTS.has(h)) return true;
  if (MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE.test(h)) return true;
  if (VERCEL_BLOB_SUBDOMAIN_RE.test(h)) return true;
  return false;
}

const RATE_LIMIT_MAP = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_REQ_PER_MIN = 30;

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = RATE_LIMIT_MAP.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    RATE_LIMIT_MAP.set(ip, { start: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_REQ_PER_MIN;
}

function sanitizeFilename(rawName) {
  let clean = (rawName || 'download_stecymaster.zip')
    .replace(/[\r\n"\\/]/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  if (!clean) clean = 'download_stecymaster.zip';
  if (!clean.includes('.')) clean += '.zip';
  return clean;
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const MEDIAFIRE_HEADERS = {
  'User-Agent': BROWSER_UA,
  'Referer': 'https://www.mediafire.com/',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8'
};

async function markItemBrokenInDb(itemId, reason) {
  const dbUrl = process.env.FIREBASE_DATABASE_URL || 'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';
  const dbSecret = process.env.FIREBASE_DB_SECRET || '';
  if (!itemId || !dbSecret) return;
  try {
    const cleanId = String(itemId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) return;
    await fetch(`${dbUrl}/items_public/${cleanId}.json?auth=${encodeURIComponent(dbSecret)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        linkStatus: 'broken',
        linkLastError: String(reason || 'HTTP 404/410').slice(0, 180),
        linkCheckedAt: Date.now()
      })
    });
  } catch {}
}

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw';
const DOWNLOAD_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 jam per user per item

async function verifyUserUidFromRequest(req) {
  const authHeader = req.headers.authorization || '';
  let idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken && typeof req.query?.token === 'string') {
    idToken = req.query.token.trim();
  }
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
    return data?.users?.[0]?.localId || null;
  } catch {
    return null;
  }
}

async function recordVerifiedDownload(req, itemId) {
  const dbUrl = process.env.FIREBASE_DATABASE_URL || 'https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app';
  const dbSecret = process.env.FIREBASE_DB_SECRET || '';
  if (!itemId || !dbSecret) return;

  const cleanId = String(itemId).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) return;

  const uid = await verifyUserUidFromRequest(req);
  if (!uid) return; // Hanya hitung unduhan dari akun terverifikasi

  const authQ = `?auth=${encodeURIComponent(dbSecret)}`;
  const isStatic = cleanId.startsWith('git_');

  try {
    // 1. Abaikan unduhan oleh pemilik item sendiri
    if (!isStatic) {
      const ownerRes = await fetch(`${dbUrl}/items_public/${cleanId}/uid.json${authQ}`);
      if (ownerRes.ok) {
        const ownerUid = await ownerRes.json();
        if (ownerUid && String(ownerUid) === String(uid)) return;
      }
    }

    // 2. Cek deduplikasi 24 jam di downloads/{itemId}/{uid}
    const dedupUrl = `${dbUrl}/downloads/${cleanId}/${encodeURIComponent(uid)}.json${authQ}`;
    const prevRes = await fetch(dedupUrl);
    const now = Date.now();
    if (prevRes.ok) {
      const prevVal = await prevRes.json();
      const prevTs = typeof prevVal === 'number' ? prevVal : Number(prevVal?.at || 0);
      if (prevTs && (now - prevTs < DOWNLOAD_DEDUP_WINDOW_MS)) {
        return; // Sudah dihitung dalam 24 jam terakhir
      }
    }

    // 3. Catat timestamp unduhan baru & naikkan downloadCount di sisi server
    await fetch(dedupUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: now })
    });

    const countPath = isStatic
      ? `${dbUrl}/downloads_static/${cleanId}/downloadCount.json${authQ}`
      : `${dbUrl}/items_public/${cleanId}/downloadCount.json${authQ}`;

    const curRes = await fetch(countPath);
    const curVal = curRes.ok ? (Number(await curRes.json()) || 0) : 0;
    await fetch(countPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(curVal + 1)
    });
  } catch {}
}

async function resolveMediaFireDirectUrl(pageUrl, signal) {
  const pageRes = await fetch(pageUrl, {
    signal,
    redirect: 'follow',
    headers: MEDIAFIRE_HEADERS
  });

  if (pageRes.status === 404 || pageRes.status === 410) {
    const e = new Error('File MediaFire tidak ditemukan atau sudah dihapus.');
    e.code = 'LINK_DEAD';
    e.httpStatus = pageRes.status;
    throw e;
  }

  const html = await pageRes.text();
  if (!pageRes.ok) {
    throw new Error('Gagal membuka halaman MediaFire (HTTP ' + pageRes.status + ')');
  }

  if (looksLikeDeadHtmlText(html.slice(0, 1800))) {
    const e = new Error('File MediaFire sudah dihapus atau tidak tersedia.');
    e.code = 'LINK_DEAD';
    e.httpStatus = 410;
    throw e;
  }

  const finalLandedUrl = pageRes.url || '';
  if (finalLandedUrl) {
    try {
      const landedHost = new URL(finalLandedUrl).hostname;
      if (MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE.test(landedHost)) {
        return finalLandedUrl;
      }
    } catch {}
  }

  const normalizedHtml = html.replace(/\\\//g, '/');
  const directMatch = normalizedHtml.match(/https?:\/\/download\d*\.mediafire\.com\/[^"'\s<>)]+/i);
  if (directMatch && directMatch[0]) {
    return directMatch[0].replace(/^http:\/\//i, 'https://').replace(/&amp;/g, '&');
  }

  const scrambledMatch = normalizedHtml.match(/data-scrambled-url=["']([A-Za-z0-9+/=]+)["']/i);
  if (scrambledMatch && scrambledMatch[1]) {
    try {
      const decodedUrl = Buffer.from(scrambledMatch[1], 'base64').toString('utf8').trim();
      if (/^https?:\/\/download\d*\.mediafire\.com\//i.test(decodedUrl)) {
        return decodedUrl.replace(/^http:\/\//i, 'https://');
      }
    } catch {}
  }

  const btnHrefMatch =
    normalizedHtml.match(/id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i) ||
    normalizedHtml.match(/href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i);
  if (btnHrefMatch && btnHrefMatch[1] && btnHrefMatch[1].startsWith('http')) {
    return btnHrefMatch[1].replace(/^http:\/\//i, 'https://').replace(/&amp;/g, '&');
  }

  const e = new Error('Link file asli MediaFire tidak ditemukan (file mungkin dihapus).');
  e.code = 'LINK_DEAD';
  e.httpStatus = 404;
  throw e;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: 'Terlalu banyak permintaan unduhan. Coba lagi sebentar.' });
  }

  const { url, name, itemId } = req.query;
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  const invalidLiteral =
    !trimmedUrl ||
    trimmedUrl === '#' ||
    trimmedUrl.toLowerCase() === 'undefined' ||
    trimmedUrl.toLowerCase() === 'null';
  if (invalidLiteral || trimmedUrl.length > 2048) {
    return res.status(400).json({ code: 'LINK_DEAD', error: 'File tidak tersedia: URL unduhan kosong atau tidak valid.' });
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    return res.status(400).json({ code: 'LINK_DEAD', error: 'File tidak tersedia: Format URL tidak valid.' });
  }

  if (itemId && typeof itemId === 'string') {
    const cleanId = itemId.trim();
    if (!cleanId || cleanId.toLowerCase() === 'undefined' || cleanId.toLowerCase() === 'null') {
      return res.status(404).json({ code: 'LINK_DEAD', error: 'Item tidak ditemukan atau tidak valid.' });
    }
  }

  if (parsedUrl.protocol !== 'https:') {
    return res.status(400).json({ error: 'Hanya URL HTTPS yang diizinkan' });
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (isPrivateOrLocalHostname(hostname) || !isAllowedDownloadHost(hostname)) {
    return res.status(403).json({ error: 'Sumber URL tidak diizinkan oleh kebijakan keamanan' });
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isPrivateIpAddress(rec.address)) {
        return res.status(403).json({ error: 'IP tujuan tidak diizinkan.' });
      }
    }
  } catch {}

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 180000);

  try {
    let targetFileUrl = parsedUrl.toString();

    if (hostname === 'www.mediafire.com' || hostname === 'mediafire.com') {
      targetFileUrl = await resolveMediaFireDirectUrl(targetFileUrl, controller.signal);
      const resolvedParsed = new URL(targetFileUrl);
      if (
        resolvedParsed.protocol !== 'https:' ||
        isPrivateOrLocalHostname(resolvedParsed.hostname) ||
        !isAllowedDownloadHost(resolvedParsed.hostname)
      ) {
        clearTimeout(timeoutId);
        return res.status(403).json({ error: 'Host hasil ekstrak MediaFire tidak diizinkan' });
      }
    }

    const response = await fetch(targetFileUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': '*/*'
      }
    });

    // Tangani 404 / 410 secara eksplisit sebagai LINK_DEAD (jangan kirim halaman HTML error)
    if (response.status === 404 || response.status === 410 || response.status === 451) {
      clearTimeout(timeoutId);
      await markItemBrokenInDb(itemId, `Upstream HTTP ${response.status}`);
      return res.status(410).json({
        code: 'LINK_DEAD',
        upstreamStatus: response.status,
        error: DEAD_LINK_USER_MESSAGE
      });
    }

    if (!response.ok) {
      clearTimeout(timeoutId);
      return res.status(502).json({
        error: 'Gagal mengambil file dari sumber (HTTP ' + response.status + ')',
        upstreamStatus: response.status
      });
    }

    const resolvedPathname = (() => {
      try { return new URL(targetFileUrl).pathname; } catch { return parsedUrl.pathname; }
    })();
    const rawSegment = (typeof name === 'string' && name.trim())
      ? name.trim()
      : (decodeURIComponent(resolvedPathname.split('/').pop() || '') || 'download_stecymaster.zip');
    const filename = sanitizeFilename(rawSegment);

    const upstreamContentType = (response.headers.get('content-type') || '').toLowerCase();
    const expectsBinary = isBinaryExpected(filename) || isBinaryExpected(targetFileUrl);
    if (upstreamContentType.includes('text/html') && (expectsBinary || !filename.toLowerCase().endsWith('.html'))) {
      clearTimeout(timeoutId);
      await markItemBrokenInDb(itemId, 'Sumber mengembalikan halaman HTML bukan file binary');
      return res.status(410).json({
        code: 'LINK_DEAD',
        error: DEAD_LINK_USER_MESSAGE,
        detail: 'Sumber mengembalikan halaman HTML error, bukan file unduhan.'
      });
    }

    const upstreamLength = response.headers.get('content-length');
    if (upstreamLength !== null && Number(upstreamLength) === 0) {
      clearTimeout(timeoutId);
      await markItemBrokenInDb(itemId, 'File kosong 0 byte');
      return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
    }

    const lowerFn = filename.toLowerCase();
    let properMime = 'application/octet-stream';
    if (lowerFn.endsWith('.apk')) properMime = 'application/vnd.android.package-archive';
    else if (lowerFn.endsWith('.zip') || lowerFn.endsWith('.mcpack') || lowerFn.endsWith('.mcworld') || lowerFn.endsWith('.mcaddon')) properMime = 'application/zip';
    else if (lowerFn.endsWith('.js')) properMime = 'application/javascript; charset=utf-8';
    else if (lowerFn.endsWith('.png')) properMime = 'image/png';
    else if (lowerFn.endsWith('.jpg') || lowerFn.endsWith('.jpeg')) properMime = 'image/jpeg';
    else if (lowerFn.endsWith('.webp')) properMime = 'image/webp';

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
        // Baca chunk pertama dulu sebelum flush header agar bisa mendeteksi halaman HTML 404/expired!
        const firstRead = await reader.read();
        if (firstRead.done || !firstRead.value || firstRead.value.length === 0) {
          clearTimeout(timeoutId);
          await markItemBrokenInDb(itemId, 'Stream file kosong');
          return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
        }

        const headStr = Buffer.from(firstRead.value.slice(0, 512)).toString('utf8').trim();
        const headLower = headStr.toLowerCase();
        const isHtmlChunk =
          (headLower.startsWith('<!doctype html') || headLower.startsWith('<html') || looksLikeDeadHtmlText(headStr)) &&
          !lowerFn.endsWith('.html');

        if (isHtmlChunk) {
          try { await reader.cancel(); } catch {}
          clearTimeout(timeoutId);
          await markItemBrokenInDb(itemId, 'Isi file berupa halaman HTML error/expired');
          return res.status(410).json({
            code: 'LINK_DEAD',
            error: DEAD_LINK_USER_MESSAGE,
            detail: 'File kedaluwarsa atau halaman HTML error terdeteksi.'
          });
        }

        res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
        res.setHeader('Content-Type', properMime);
        if (upstreamLength) res.setHeader('Content-Length', String(upstreamLength));
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');
        res.setHeader('X-Accel-Buffering', 'no');
        res.status(200);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        recordVerifiedDownload(req, itemId).catch(() => {});
        res.write(Buffer.from(firstRead.value));
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            const ok = res.write(Buffer.from(value));
            if (!ok) {
              await new Promise((resolve) => res.once('drain', resolve));
            }
          }
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      clearTimeout(timeoutId);
      return res.end();
    } else {
      const arrayBuf = await response.arrayBuffer();
      const fileBuffer = Buffer.from(arrayBuf);
      const headStr = fileBuffer.subarray(0, 512).toString('utf8').trim();
      const headLower = headStr.toLowerCase();
      if (
        fileBuffer.length === 0 ||
        ((headLower.startsWith('<!doctype html') || headLower.startsWith('<html') || looksLikeDeadHtmlText(headStr)) &&
          !lowerFn.endsWith('.html'))
      ) {
        clearTimeout(timeoutId);
        await markItemBrokenInDb(itemId, 'Respon bukan file binary asli');
        return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
      }
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.setHeader('Content-Type', properMime);
      res.setHeader('Content-Length', String(fileBuffer.length));
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');
      clearTimeout(timeoutId);
      await recordVerifiedDownload(req, itemId);
      return res.status(200).send(fileBuffer);
    }
  } catch (error) {
    clearTimeout(timeoutId);
    if (error && error.code === 'LINK_DEAD') {
      await markItemBrokenInDb(itemId, error.message);
      return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
    }
    return res.status(500).json({ error: error.message || 'Terjadi kesalahan saat memproses unduhan.' });
  }
}
