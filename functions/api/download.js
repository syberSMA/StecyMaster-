// File: functions/api/download.js
// Cloudflare Pages Function untuk resolve & proxy file kecil (< 4 MB) StecyMaster
// - Hanya menerima http/https ke host publik (anti-SSRF)
// - Batas waktu pendek (7 detik)
// - Mode ?resolve=1 mengembalikan JSON kecil { ok, mode, url, filename, size, hostType, error, code }
// - File besar (>= 4 MB) TIDAK pernah disalurkan lewat Function -> diarahkan langsung ke browser

const MAX_PROXY_BYTES = 4 * 1024 * 1024; // ~4 MB
const FETCH_TIMEOUT_MS = 7000;
const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

const TEMP_HOST_LIST = [
  'tmpfiles.org',
  'litterbox.catbox.moe',
  'file.io',
  '0x0.st',
  'transfer.sh',
  'gofile.io',
  'uguu.se',
  'anonfiles.com',
  'bayfiles.com',
  'temp.sh',
  'bashupload.com',
  'filebin.net'
];

const MANUAL_TAB_HOSTS = [
  'mega.nz',
  'mega.co.nz',
  'terabox.com',
  '1024terabox.com',
  'teraboxapp.com',
  'linkvertise.com',
  'work.ink',
  'adf.ly',
  'sfl.gl',
  'safelinku.com',
  'shrinkme.io',
  'ouo.io',
  'pixeldrain.com'
];

const MIME_BY_EXT = {
  js: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  apk: 'application/vnd.android.package-archive',
  zip: 'application/zip',
  modpkg: 'application/octet-stream',
  mcpack: 'application/octet-stream',
  mcworld: 'application/octet-stream',
  mcaddon: 'application/octet-stream',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
};

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
    ...extra
  };
}

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
  });
}

function isPrivateOrBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || !h.includes('.')) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }
  // IPv4 private/loopback/link-local
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  // IPv6 private/link-local
  if (h.includes(':')) {
    if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h === '::' || h === '::1') {
      return true;
    }
  }
  return false;
}

function parsePublicHttpUrl(raw) {
  try {
    const s = String(raw || '').trim();
    if (!s || s.toLowerCase().startsWith('data:')) return null;
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.port && u.port !== '80' && u.port !== '443') return null;
    if (isPrivateOrBlockedHost(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

function hostMatches(hostname, list) {
  const h = String(hostname || '').toLowerCase();
  return list.some(d => h === d || h.endsWith('.' + d));
}

function sanitizeFileName(rawName, fallbackExt = '') {
  let clean = String(rawName || '')
    .replace(/[\x00-\x1f\r\n"\\/:*?<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const ext = String(fallbackExt || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) clean = ext ? `download_stecymaster.${ext}` : 'download_stecymaster.bin';
  if (ext && !clean.toLowerCase().endsWith('.' + ext)) {
    // Hindari ekstensi berubah menjadi .zip/.html bila ekstensi asli sudah ditentukan
    clean = clean.replace(/\.(html?|php|aspx?)$/i, '');
    if (!clean.toLowerCase().endsWith('.' + ext)) {
      clean = `${clean}.${ext}`;
    }
  }
  return clean;
}

function extractFilenameFromHeaders(headers, fallbackUrl = '') {
  const cd = headers.get('content-disposition') || '';
  const mStar = cd.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (mStar && mStar[1]) {
    try { return decodeURIComponent(mStar[1].trim().replace(/^["']|["']$/g, '')); } catch {}
  }
  const mStd = cd.match(/filename\s*=\s*"([^"]+)"/i) || cd.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (mStd && mStd[1]) {
    return mStd[1].trim().replace(/^["']|["']$/g, '');
  }
  try {
    const u = new URL(fallbackUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    for (let i = segs.length - 1; i >= 0; i--) {
      const dec = decodeURIComponent(segs[i]).trim();
      if (dec && dec.includes('.') && !['download', 'file', 'view'].includes(dec.toLowerCase())) {
        return dec;
      }
    }
  } catch {}
  return '';
}

async function timedFetch(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      redirect: 'follow',
      ...options,
      headers: {
        'User-Agent': BROWSER_UA,
        ...(options.headers || {})
      },
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(tid);
  }
}

function isKnownDirectHost(u) {
  const h = u.hostname.toLowerCase();
  if (h === 'files.catbox.moe' || h === 'raw.githubusercontent.com' || h === 'objects.githubusercontent.com' || h === 'codeload.github.com') {
    return true;
  }
  if (h === 'github.com' && /\/releases\/download\//i.test(u.pathname)) {
    return true;
  }
  if (/^download\d+\.mediafire\.com$/i.test(h)) {
    return true;
  }
  return false;
}

function extractGoogleDriveId(u) {
  const pathMatch = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/) ||
    u.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
  if (pathMatch) return pathMatch[1];
  const qId = u.searchParams.get('id');
  if (qId && /^[a-zA-Z0-9_-]{10,}$/.test(qId)) return qId;
  return null;
}

function toDropboxDirectUrl(u) {
  const next = new URL(u.toString());
  next.searchParams.set('dl', '1');
  return next.toString();
}

function parseMediaFireHtml(html, fallbackUrl) {
  const low = html.toLowerCase();
  if (
    low.includes('invalid or deleted file') ||
    low.includes('file removed for violation') ||
    low.includes('dangerous file blocked') ||
    low.includes('the key you provided for file access was invalid') ||
    low.includes('this file is no longer available')
  ) {
    return { error: 'File tidak ditemukan atau sudah dihapus di MediaFire', code: 'FILE_NOT_FOUND' };
  }
  if (low.includes('just a moment...') || low.includes('cf-browser-verification') || low.includes('attention required! | cloudflare')) {
    return { error: 'Host menolak unduhan otomatis (proteksi anti-bot)', code: 'HOST_BLOCKED' };
  }

  let directUrl = '';
  const patterns = [
    /<a[^>]+id=["']downloadButton["'][^>]+href=["'](https?:\/\/[^"']+)["']/i,
    /<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]+id=["']downloadButton["']/i,
    /aria-label=["']Download file["'][^>]+href=["'](https?:\/\/[^"']+)["']/i,
    /href=["'](https?:\/\/download\d*\.mediafire\.com\/[^"']+)["']/i
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      directUrl = m[1].replace(/&amp;/g, '&');
      break;
    }
  }

  // Fallback data-scrambled-url (base64) milik MediaFire
  if (!directUrl) {
    const scr = html.match(/data-scrambled-url=["']([A-Za-z0-9+/=]+)["']/i);
    if (scr && scr[1]) {
      try {
        const decoded = atob(scr[1]);
        if (/^https?:\/\//i.test(decoded)) directUrl = decoded;
      } catch {}
    }
  }

  if (!directUrl) {
    return { error: 'Host menolak unduhan otomatis atau tombol unduh tidak ditemukan', code: 'HOST_BLOCKED' };
  }

  let filename = '';
  const fnMatch =
    html.match(/<div[^>]+class=["'][^"']*dl-btn-label[^"']*["'][^>]*title=["']([^"']+)["']/i) ||
    html.match(/<div[^>]+class=["'][^"']*filename[^"']*["'][^>]*>([^<]+)<\/div>/i) ||
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (fnMatch && fnMatch[1]) {
    filename = fnMatch[1].trim();
  }
  if (!filename) {
    filename = extractFilenameFromHeaders(new Headers(), directUrl || fallbackUrl);
  }

  let sizeText = null;
  const szMatch = html.match(/Download\s*\(([^)]+)\)/i) || html.match(/File size:\s*<span>([^<]+)<\/span>/i);
  if (szMatch && szMatch[1]) sizeText = szMatch[1].trim();

  return { ok: true, url: directUrl, filename, sizeText };
}

async function probeDirectUrl(targetUrl) {
  let res = await timedFetch(targetUrl, { method: 'HEAD' });
  if (res.status === 405 || res.status === 403 || res.status === 501) {
    res = await timedFetch(targetUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' }
    });
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  let size = parseInt(res.headers.get('content-length') || '0', 10) || 0;
  const cr = res.headers.get('content-range') || '';
  const crMatch = cr.match(/\/(\d+)$/);
  if (crMatch) size = parseInt(crMatch[1], 10) || size;
  const filename = extractFilenameFromHeaders(res.headers, res.url || targetUrl);
  return { status: res.status, ok: res.ok, contentType: ct, size: size > 0 ? size : null, filename, finalUrl: res.url || targetUrl };
}

async function resolveDownloadTarget(parsedUrl, hintName = '', hintExt = '') {
  const rawUrl = parsedUrl.toString();
  const host = parsedUrl.hostname.toLowerCase();

  // 1. Blokir hosting sementara
  if (hostMatches(host, TEMP_HOST_LIST)) {
    return {
      ok: false,
      code: 'LINK_EXPIRED',
      hostType: 'temp_host',
      url: rawUrl,
      error: 'Link kedaluwarsa (hosting sementara tidak didukung)'
    };
  }

  // 2. Host yang tidak bisa diselesaikan otomatis (MEGA, Terabox, dll.) -> buka tab baru
  if (hostMatches(host, MANUAL_TAB_HOSTS)) {
    return {
      ok: true,
      mode: 'manual_tab',
      hostType: host.includes('mega.') ? 'mega' : 'manual_host',
      url: rawUrl,
      filename: hintName || extractFilenameFromHeaders(new Headers(), rawUrl),
      size: null,
      hint: 'Host ini memerlukan unduhan langsung di halaman aslinya. Halaman dibuka di tab baru.'
    };
  }

  // 3. Link langsung yang dikenal (Catbox, GitHub Raw, GitHub Releases)
  if (isKnownDirectHost(parsedUrl)) {
    try {
      const p = await probeDirectUrl(rawUrl);
      if (p.status === 410) {
        return { ok: false, code: 'LINK_EXPIRED', hostType: 'direct', url: rawUrl, error: 'Link kedaluwarsa' };
      }
      if (p.status === 404) {
        return { ok: false, code: 'FILE_NOT_FOUND', hostType: 'direct', url: rawUrl, error: 'File tidak ditemukan' };
      }
      if (p.status === 403 || p.status === 429) {
        return { ok: false, code: 'HOST_BLOCKED', hostType: 'direct', url: rawUrl, error: 'Host menolak unduhan otomatis' };
      }
      return {
        ok: true,
        mode: 'direct',
        hostType: 'direct',
        url: rawUrl,
        filename: p.filename || hintName || '',
        size: p.size
      };
    } catch {
      // Bila probe timeout/error jaringan sesaat, tetap kembalikan link langsung agar browser bisa mencoba langsung
      return {
        ok: true,
        mode: 'direct',
        hostType: 'direct',
        url: rawUrl,
        filename: hintName || '',
        size: null
      };
    }
  }

  // 4. MediaFire -> ekstrak link tombol unduh asli
  if (host === 'mediafire.com' || host.endsWith('.mediafire.com')) {
    try {
      const res = await timedFetch(rawUrl, { method: 'GET', headers: { Accept: 'text/html,*/*' } });
      if (res.status === 410) {
        return { ok: false, code: 'LINK_EXPIRED', hostType: 'mediafire', url: rawUrl, error: 'Link kedaluwarsa' };
      }
      if (res.status === 404) {
        return { ok: false, code: 'FILE_NOT_FOUND', hostType: 'mediafire', url: rawUrl, error: 'File tidak ditemukan di MediaFire' };
      }
      if (res.status === 403 || res.status === 429) {
        return { ok: false, code: 'HOST_BLOCKED', hostType: 'mediafire', url: rawUrl, error: 'Host menolak unduhan otomatis' };
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('text/html') && res.ok) {
        const size = parseInt(res.headers.get('content-length') || '0', 10) || null;
        return {
          ok: true,
          mode: 'direct',
          hostType: 'mediafire',
          url: res.url || rawUrl,
          filename: extractFilenameFromHeaders(res.headers, res.url || rawUrl) || hintName,
          size
        };
      }
      const html = await res.text();
      const parsed = parseMediaFireHtml(html, rawUrl);
      if (!parsed.ok) {
        return { ok: false, code: parsed.code || 'HOST_BLOCKED', hostType: 'mediafire', url: rawUrl, error: parsed.error };
      }
      const resolvedUrlObj = parsePublicHttpUrl(parsed.url);
      if (!resolvedUrlObj) {
        return { ok: false, code: 'HOST_BLOCKED', hostType: 'mediafire', url: rawUrl, error: 'URL hasil MediaFire tidak valid' };
      }
      return {
        ok: true,
        mode: 'direct',
        hostType: 'mediafire',
        url: resolvedUrlObj.toString(),
        filename: parsed.filename || hintName || '',
        size: parsed.sizeText || null
      };
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      return {
        ok: false,
        code: isAbort ? 'TIMEOUT' : 'HOST_BLOCKED',
        hostType: 'mediafire',
        url: rawUrl,
        error: isAbort ? 'Batas waktu koneksi habis saat membuka MediaFire' : 'Host menolak unduhan otomatis'
      };
    }
  }

  // 5. Google Drive -> uc?export=download&id=ID
  if (host === 'drive.google.com' || host === 'docs.google.com' || host === 'drive.usercontent.google.com') {
    const fileId = extractGoogleDriveId(parsedUrl);
    if (!fileId) {
      return {
        ok: true,
        mode: 'manual_tab',
        hostType: 'gdrive',
        url: rawUrl,
        filename: hintName || '',
        size: null,
        hint: 'Format link Google Drive tidak memuat ID file. Halaman dibuka di tab baru.'
      };
    }
    const directUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
    try {
      const p = await probeDirectUrl(directUrl);
      if (p.status === 404) {
        return { ok: false, code: 'FILE_NOT_FOUND', hostType: 'gdrive', url: rawUrl, error: 'File tidak ditemukan di Google Drive' };
      }
      if (p.status === 403 || p.status === 401) {
        return { ok: false, code: 'HOST_BLOCKED', hostType: 'gdrive', url: rawUrl, error: 'File Google Drive dikunci privat atau melebihi kuota unduh' };
      }
      return {
        ok: true,
        mode: 'direct',
        hostType: 'gdrive',
        url: directUrl,
        filename: p.filename || hintName || '',
        size: p.size
      };
    } catch {
      return {
        ok: true,
        mode: 'direct',
        hostType: 'gdrive',
        url: directUrl,
        filename: hintName || '',
        size: null
      };
    }
  }

  // 6. Dropbox -> dl=1
  if (host === 'dropbox.com' || host.endsWith('.dropbox.com') || host === 'dl.dropboxusercontent.com') {
    const directUrl = toDropboxDirectUrl(parsedUrl);
    try {
      const p = await probeDirectUrl(directUrl);
      if (p.status === 404) {
        return { ok: false, code: 'FILE_NOT_FOUND', hostType: 'dropbox', url: rawUrl, error: 'File tidak ditemukan di Dropbox' };
      }
      if (p.status === 410) {
        return { ok: false, code: 'LINK_EXPIRED', hostType: 'dropbox', url: rawUrl, error: 'Link Dropbox sudah kedaluwarsa' };
      }
      return {
        ok: true,
        mode: 'direct',
        hostType: 'dropbox',
        url: directUrl,
        filename: p.filename || hintName || '',
        size: p.size
      };
    } catch {
      return {
        ok: true,
        mode: 'direct',
        hostType: 'dropbox',
        url: directUrl,
        filename: hintName || '',
        size: null
      };
    }
  }

  // 7. Host HTTP/HTTPS umum lainnya -> probe cepat
  try {
    const p = await probeDirectUrl(rawUrl);
    if (p.status === 410) {
      return { ok: false, code: 'LINK_EXPIRED', hostType: 'other', url: rawUrl, error: 'Link kedaluwarsa' };
    }
    if (p.status === 404) {
      return { ok: false, code: 'FILE_NOT_FOUND', hostType: 'other', url: rawUrl, error: 'File tidak ditemukan' };
    }
    if (p.status === 403 || p.status === 429) {
      return { ok: false, code: 'HOST_BLOCKED', hostType: 'other', url: rawUrl, error: 'Host menolak unduhan otomatis' };
    }
    if (p.contentType.includes('text/html') && String(hintExt || '').toLowerCase() !== 'html') {
      return {
        ok: true,
        mode: 'manual_tab',
        hostType: 'webpage',
        url: rawUrl,
        filename: hintName || '',
        size: null,
        hint: 'Link ini mengarah ke halaman web hosting. Halaman dibuka di tab baru agar Anda bisa menekan tombol unduh.'
      };
    }
    return {
      ok: true,
      mode: 'direct',
      hostType: 'other_direct',
      url: p.finalUrl || rawUrl,
      filename: p.filename || hintName || '',
      size: p.size
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'HOST_BLOCKED',
      hostType: 'other',
      url: rawUrl,
      error: isAbort ? 'Batas waktu pemeriksaan link habis' : 'Host menolak unduhan otomatis'
    };
  }
}

export async function handleDownloadRequest(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResp({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Metode tidak diizinkan' }, 405);
  }

  const reqUrl = new URL(request.url);
  const rawTarget = (reqUrl.searchParams.get('url') || '').trim();
  const isResolveMode = reqUrl.searchParams.get('resolve') === '1';
  const hintName = (reqUrl.searchParams.get('name') || '').trim();
  const hintExt = (reqUrl.searchParams.get('ext') || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

  const parsedUrl = parsePublicHttpUrl(rawTarget);
  if (!parsedUrl) {
    return jsonResp({ ok: false, code: 'INVALID_URL', error: 'URL harus berupa http/https ke host publik yang valid' }, 400);
  }

  // MODE 1: RESOLVE (JSON kecil {url, filename, size}, TIDAK menyalurkan file)
  if (isResolveMode) {
    const result = await resolveDownloadTarget(parsedUrl, hintName, hintExt);
    return jsonResp(result, 200);
  }

  // MODE 2: PROXY HEADER KHUSUS HANYA UNTUK FILE KECIL (< 4 MB)
  const resolved = await resolveDownloadTarget(parsedUrl, hintName, hintExt);
  if (!resolved.ok) {
    const status = resolved.code === 'FILE_NOT_FOUND' ? 404 : (resolved.code === 'LINK_EXPIRED' ? 410 : 502);
    return jsonResp(resolved, status);
  }
  if (resolved.mode === 'manual_tab') {
    return jsonResp(resolved, 200);
  }
  if (typeof resolved.size === 'number' && resolved.size > MAX_PROXY_BYTES) {
    return jsonResp({
      ok: false,
      code: 'TOO_LARGE_FOR_PROXY',
      directUrl: resolved.url,
      filename: resolved.filename,
      size: resolved.size,
      error: 'File terlalu besar untuk proxy, buka langsung di browser'
    }, 413);
  }

  const finalTargetUrl = parsePublicHttpUrl(resolved.url);
  if (!finalTargetUrl) {
    return jsonResp({ ok: false, code: 'INVALID_URL', error: 'URL tujuan tidak valid' }, 400);
  }

  try {
    const upstream = await timedFetch(finalTargetUrl.toString(), { method: 'GET' }, FETCH_TIMEOUT_MS);
    if (upstream.status === 410) {
      return jsonResp({ ok: false, code: 'LINK_EXPIRED', error: 'Link kedaluwarsa' }, 410);
    }
    if (upstream.status === 404) {
      return jsonResp({ ok: false, code: 'FILE_NOT_FOUND', error: 'File tidak ditemukan' }, 404);
    }
    if (upstream.status === 403 || upstream.status === 429) {
      return jsonResp({ ok: false, code: 'HOST_BLOCKED', error: 'Host menolak unduhan otomatis' }, 403);
    }
    if (!upstream.ok) {
      return jsonResp({ ok: false, code: 'UPSTREAM_ERROR', error: `Server file bermasalah (HTTP ${upstream.status})` }, 502);
    }

    const cl = parseInt(upstream.headers.get('content-length') || '0', 10) || 0;
    if (cl > MAX_PROXY_BYTES) {
      return jsonResp({
        ok: false,
        code: 'TOO_LARGE_FOR_PROXY',
        directUrl: finalTargetUrl.toString(),
        size: cl,
        error: 'File terlalu besar untuk proxy, buka langsung di browser'
      }, 413);
    }

    const upstreamCt = (upstream.headers.get('content-type') || '').toLowerCase();
    if (upstreamCt.includes('text/html') && hintExt !== 'html') {
      return jsonResp({ ok: false, code: 'HOST_BLOCKED', error: 'Host mengembalikan halaman HTML, bukan file' }, 502);
    }

    // Baca dengan batas keras 4 MB agar Function tidak pernah mem-proxy file besar
    const reader = upstream.body ? upstream.body.getReader() : null;
    if (!reader) {
      return jsonResp({ ok: false, code: 'EMPTY_BODY', error: 'File kosong' }, 502);
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PROXY_BYTES) {
        try { await reader.cancel(); } catch {}
        return jsonResp({
          ok: false,
          code: 'TOO_LARGE_FOR_PROXY',
          directUrl: finalTargetUrl.toString(),
          error: 'File terlalu besar untuk proxy, buka langsung di browser'
        }, 413);
      }
      chunks.push(value);
    }

    const outBuf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      outBuf.set(c, offset);
      offset += c.byteLength;
    }

    const safeName = sanitizeFileName(hintName || resolved.filename || extractFilenameFromHeaders(upstream.headers, finalTargetUrl.toString()), hintExt);
    const outMime = MIME_BY_EXT[hintExt] || 'application/octet-stream';

    return new Response(outBuf, {
      status: 200,
      headers: corsHeaders({
        'Content-Type': outMime,
        'Content-Length': String(total),
        'Content-Disposition': `attachment; filename="${safeName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
        'X-Content-Type-Options': 'nosniff'
      })
    });
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return jsonResp({
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'HOST_BLOCKED',
      error: isAbort ? 'Batas waktu unduhan habis' : 'Gagal menghubungi server file'
    }, 504);
  }
}

export async function onRequest(context) {
  return handleDownloadRequest(context.request);
}
