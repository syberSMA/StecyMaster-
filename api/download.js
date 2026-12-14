// File: api/download.js
// Proxy unduhan aman v12: menentukan header Content-Type & Content-Disposition sendiri berdasarkan ekstensi asli,
// tidak pernah mengubah .js / .modpkg / .mcpack menjadi .zip, dan menolak HTML error (404/410/expired).
import dns from 'dns/promises';
import {
  isPrivateOrLocalHostname,
  isPrivateIpAddress,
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
const MAX_DOWNLOAD_BYTES = 120 * 1024 * 1024; // 120 MB

const MIME_BY_EXT = {
  js: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  apk: 'application/vnd.android.package-archive',
  zip: 'application/zip',
  rar: 'application/octet-stream',
  '7z': 'application/octet-stream',
  modpkg: 'application/octet-stream',
  mcpack: 'application/octet-stream',
  mcworld: 'application/octet-stream',
  mcaddon: 'application/octet-stream',
  mcmeta: 'application/json; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bin: 'application/octet-stream'
};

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

function normalizeExt(rawExt) {
  const clean = String(rawExt || '').trim().toLowerCase().replace(/^\.+/, '').replace(/[^a-z0-9]/g, '');
  if (!clean || clean.length > 10) return '';
  return clean;
}

function extractFilenameFromUrlPath(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = decodeURIComponent(segments[i]).trim();
      const lower = seg.toLowerCase();
      if (!seg || lower === 'file' || lower === 'download' || lower === 'view') continue;
      if (seg.includes('.')) return seg;
    }
    return segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : '';
  } catch {
    return '';
  }
}

function parseContentDispositionFilename(headerVal) {
  if (!headerVal || typeof headerVal !== 'string') return '';
  const utf8Match = headerVal.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try { return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, '')); } catch {}
  }
  const plainMatch = headerVal.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
  const raw = plainMatch ? (plainMatch[1] || plainMatch[2] || '') : '';
  return raw.trim().replace(/^["']|["']$/g, '');
}

function buildSafeDownloadFilename(requestedName, requestedExt, resolvedUrl, upstreamDisposition) {
  const dispName = parseContentDispositionFilename(upstreamDisposition);
  const urlName = extractFilenameFromUrlPath(resolvedUrl);

  const getExtOf = (fn) => {
    const s = String(fn || '').trim();
    const idx = s.lastIndexOf('.');
    if (idx <= 0 || idx === s.length - 1) return '';
    return normalizeExt(s.slice(idx + 1));
  };

  const ext =
    normalizeExt(requestedExt) ||
    getExtOf(requestedName) ||
    getExtOf(dispName) ||
    getExtOf(urlName);

  let baseSource = (requestedName && String(requestedName).trim())
    || dispName
    || urlName
    || 'download_stecymaster';

  // Lepaskan ekstensi lama dari base jika ada agar tidak menjadi dobel (misal file.js.js atau file.js.zip)
  const dotIdx = baseSource.lastIndexOf('.');
  if (dotIdx > 0) {
    const existingExt = normalizeExt(baseSource.slice(dotIdx + 1));
    if (existingExt && existingExt.length <= 10) {
      baseSource = baseSource.slice(0, dotIdx);
    }
  }

  let safeBase = baseSource
    .replace(/[\r\n"\\/:*?<>|]/g, '_')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 96);

  if (!safeBase) safeBase = 'download_stecymaster';

  // Jangan pernah menambahkan .zip secara paksa jika bukan file zip!
  const finalFilename = ext ? `${safeBase}.${ext}` : safeBase;
  const asciiHeaderFilename = finalFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';

  return {
    filename: finalFilename,
    asciiHeaderFilename,
    ext,
    mime
  };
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

function isErrorHtmlPayload(headStr, upstreamContentType, ext) {
  if (ext === 'html' || ext === 'htm') return false;
  const trimmed = String(headStr || '').trim().toLowerCase();
  if (trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html') || trimmed.startsWith('<head')) {
    return true;
  }
  if (upstreamContentType.includes('text/html') && looksLikeDeadHtmlText(trimmed)) {
    return true;
  }
  return false;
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

  const { url, name, ext: reqExt, itemId } = req.query;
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

    const upstreamLength = response.headers.get('content-length');
    if (upstreamLength !== null) {
      const numLen = Number(upstreamLength);
      if (numLen === 0) {
        clearTimeout(timeoutId);
        await markItemBrokenInDb(itemId, 'File kosong 0 byte');
        return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
      }
      if (numLen > MAX_DOWNLOAD_BYTES) {
        clearTimeout(timeoutId);
        return res.status(413).json({ error: 'Ukuran file melebihi batas proxy (120 MB).' });
      }
    }

    const upstreamContentType = (response.headers.get('content-type') || '').toLowerCase();
    const upstreamDisposition = response.headers.get('content-disposition') || '';
    const { filename, asciiHeaderFilename, ext, mime } = buildSafeDownloadFilename(
      typeof name === 'string' ? name : '',
      typeof reqExt === 'string' ? reqExt : '',
      response.url || targetFileUrl,
      upstreamDisposition
    );

    if (upstreamContentType.includes('text/html') && ext !== 'html' && ext !== 'htm') {
      clearTimeout(timeoutId);
      await markItemBrokenInDb(itemId, 'Sumber mengembalikan halaman HTML bukan file unduhan');
      return res.status(410).json({
        code: 'LINK_DEAD',
        error: DEAD_LINK_USER_MESSAGE,
        detail: 'Sumber mengembalikan halaman HTML error, bukan file unduhan.'
      });
    }

    const applyOwnDownloadHeaders = (lenHeader) => {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiHeaderFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
      );
      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (lenHeader) res.setHeader('Content-Length', String(lenHeader));
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition, Content-Type');
      res.setHeader('X-Accel-Buffering', 'no');
    };

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
        const firstRead = await reader.read();
        if (firstRead.done || !firstRead.value || firstRead.value.length === 0) {
          clearTimeout(timeoutId);
          await markItemBrokenInDb(itemId, 'Stream file kosong');
          return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
        }

        const headStr = Buffer.from(firstRead.value.slice(0, 512)).toString('utf8');
        if (isErrorHtmlPayload(headStr, upstreamContentType, ext)) {
          try { await reader.cancel(); } catch {}
          clearTimeout(timeoutId);
          await markItemBrokenInDb(itemId, 'Isi file berupa halaman HTML error/expired');
          return res.status(410).json({
            code: 'LINK_DEAD',
            error: DEAD_LINK_USER_MESSAGE,
            detail: 'File kedaluwarsa atau halaman HTML error terdeteksi.'
          });
        }

        applyOwnDownloadHeaders(upstreamLength);
        res.status(200);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        let totalStreamed = firstRead.value.length;
        res.write(Buffer.from(firstRead.value));
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            totalStreamed += value.length;
            if (totalStreamed > MAX_DOWNLOAD_BYTES) {
              try { await reader.cancel(); } catch {}
              break;
            }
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
      const headStr = fileBuffer.subarray(0, 512).toString('utf8');
      if (fileBuffer.length === 0 || isErrorHtmlPayload(headStr, upstreamContentType, ext)) {
        clearTimeout(timeoutId);
        await markItemBrokenInDb(itemId, 'Respon bukan file unduhan asli');
        return res.status(410).json({ code: 'LINK_DEAD', error: DEAD_LINK_USER_MESSAGE });
      }
      if (fileBuffer.length > MAX_DOWNLOAD_BYTES) {
        clearTimeout(timeoutId);
        return res.status(413).json({ error: 'Ukuran file melebihi batas proxy (120 MB).' });
      }
      applyOwnDownloadHeaders(fileBuffer.length);
      clearTimeout(timeoutId);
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
