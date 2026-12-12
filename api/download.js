// File: api/download.js
const ALLOWED_HOSTS = new Set([
  'files.catbox.moe',
  'litter.catbox.moe',
  'tmpfiles.org',
  'gofile.io',
  'store1.gofile.io',
  'store2.gofile.io',
  'store3.gofile.io',
  'store4.gofile.io',
  'store5.gofile.io',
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
  'www.mediafire.com'
]);

const MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE = /^download\d*\.mediafire\.com$/i;

function isAllowedDownloadHost(hostname) {
  const h = (hostname || '').toLowerCase();
  if (ALLOWED_HOSTS.has(h)) return true;
  if (MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE.test(h)) return true;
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

function isBlockedHostname(hostname) {
  const h = (hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '127.0.0.1' || h === '0.0.0.0' || h === '::1') return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

function sanitizeFilename(rawName) {
  let clean = (rawName || "download_stecymaster.zip")
    .replace(/[\r\n"\\/]/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);
  if (!clean) clean = "download_stecymaster.zip";
  if (!clean.includes('.')) clean += '.zip';
  return clean;
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const MEDIAFIRE_HEADERS = {
  'User-Agent': BROWSER_UA,
  'Referer': 'https://www.mediafire.com/',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8'
};

async function resolveMediaFireDirectUrl(pageUrl, signal) {
  console.log('[MediaFire Debug] Fetching page:', pageUrl);
  const pageRes = await fetch(pageUrl, {
    signal,
    redirect: 'follow',
    headers: MEDIAFIRE_HEADERS
  });

  const html = await pageRes.text();
  const preview200 = html.slice(0, 200).replace(/\s+/g, ' ');
  console.log('[MediaFire Debug] Status:', pageRes.status, '| Final URL:', pageRes.url, '| HTML[0..200]:', preview200);

  if (!pageRes.ok) {
    throw new Error('Gagal membuka halaman MediaFire (HTTP ' + pageRes.status + ')');
  }

  // Jika MediaFire langsung redirect ke binary file
  const finalLandedUrl = pageRes.url || '';
  if (finalLandedUrl) {
    try {
      const landedHost = new URL(finalLandedUrl).hostname;
      if (MEDIAFIRE_DOWNLOAD_SUBDOMAIN_RE.test(landedHost)) {
        console.log('[MediaFire Debug] Resolved via redirect:', finalLandedUrl);
        return finalLandedUrl;
      }
    } catch {}
  }

  const normalizedHtml = html.replace(/\\\//g, '/');

  // 1. Cari link download langsung MediaFire (download*.mediafire.com/...)
  const directMatch = normalizedHtml.match(/https?:\/\/download\d*\.mediafire\.com\/[^"'\s<>)]+/i);
  if (directMatch && directMatch[0]) {
    return directMatch[0].replace(/^http:\/\//i, 'https://').replace(/&amp;/g, '&');
  }

  // 2. Cek atribut data-scrambled-url (Base64) pada tombol download MediaFire
  const scrambledMatch = normalizedHtml.match(/data-scrambled-url=["']([A-Za-z0-9+/=]+)["']/i);
  if (scrambledMatch && scrambledMatch[1]) {
    try {
      const decodedUrl = Buffer.from(scrambledMatch[1], 'base64').toString('utf8').trim();
      if (/^https?:\/\/download\d*\.mediafire\.com\//i.test(decodedUrl)) {
        return decodedUrl.replace(/^http:\/\//i, 'https://');
      }
    } catch {}
  }

  // 3. Fallback pola href pada tombol downloadButton MediaFire
  const btnHrefMatch = normalizedHtml.match(/id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i) ||
                       normalizedHtml.match(/href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i);
  if (btnHrefMatch && btnHrefMatch[1] && btnHrefMatch[1].startsWith('http')) {
    return btnHrefMatch[1].replace(/^http:\/\//i, 'https://').replace(/&amp;/g, '&');
  }

  throw new Error('Link file asli MediaFire tidak ditemukan (file mungkin dihapus atau butuh verifikasi manual).');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: "Terlalu banyak permintaan unduhan. Coba lagi sebentar." });
  }

  const { url, name, itemId } = req.query;
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  const invalidLiteral = !trimmedUrl || trimmedUrl === '#' || trimmedUrl.toLowerCase() === 'undefined' || trimmedUrl.toLowerCase() === 'null';
  if (invalidLiteral || trimmedUrl.length > 2048) {
    return res.status(400).json({ error: "File tidak tersedia: URL unduhan kosong atau tidak valid." });
  }

  let parsedUrl;
  try { parsedUrl = new URL(trimmedUrl); } catch {
    return res.status(400).json({ error: "File tidak tersedia: Format URL tidak valid." });
  }

  if (itemId && typeof itemId === 'string') {
    const cleanId = itemId.trim();
    if (!cleanId || cleanId.toLowerCase() === 'undefined' || cleanId.toLowerCase() === 'null') {
      return res.status(404).json({ error: "Item tidak ditemukan atau tidak valid." });
    }
  }

  if (parsedUrl.protocol !== 'https:') {
    return res.status(400).json({ error: "Hanya URL HTTPS yang diizinkan" });
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (isBlockedHostname(hostname) || !isAllowedDownloadHost(hostname)) {
    return res.status(403).json({ error: "Sumber URL tidak diizinkan oleh kebijakan keamanan" });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 180000);

  try {
    let targetFileUrl = parsedUrl.toString();

    // Jika URL mengarah ke halaman MediaFire (www.mediafire.com / mediafire.com), scrape direct file URL di server
    if (hostname === 'www.mediafire.com' || hostname === 'mediafire.com') {
      targetFileUrl = await resolveMediaFireDirectUrl(targetFileUrl, controller.signal);
      const resolvedParsed = new URL(targetFileUrl);
      if (resolvedParsed.protocol !== 'https:' || isBlockedHostname(resolvedParsed.hostname) || !isAllowedDownloadHost(resolvedParsed.hostname)) {
        clearTimeout(timeoutId);
        return res.status(403).json({ error: "Host hasil ekstrak MediaFire tidak diizinkan" });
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

    if (!response.ok) {
      clearTimeout(timeoutId);
      return res.status(502).json({ error: 'Gagal mengambil file dari sumber: ' + response.status });
    }

    const upstreamContentType = (response.headers.get('content-type') || '').toLowerCase();
    if (upstreamContentType.includes('text/html') && !(name && String(name).toLowerCase().endsWith('.html'))) {
      clearTimeout(timeoutId);
      return res.status(502).json({ error: 'Sumber mengembalikan halaman HTML, bukan file binary.' });
    }

    const resolvedPathname = (() => {
      try { return new URL(targetFileUrl).pathname; } catch { return parsedUrl.pathname; }
    })();
    const rawSegment = (typeof name === 'string' && name.trim())
      ? name.trim()
      : (decodeURIComponent(resolvedPathname.split('/').pop() || '') || 'download_stecymaster.zip');
    const filename = sanitizeFilename(rawSegment);

    const upstreamLength = response.headers.get('content-length');
    if (upstreamLength !== null && Number(upstreamLength) === 0) {
      clearTimeout(timeoutId);
      return res.status(404).json({ error: 'File tidak tersedia atau kosong (0 byte).' });
    }
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    const lowerFn = filename.toLowerCase();
    let properMime = 'application/octet-stream';
    if (lowerFn.endsWith('.apk')) properMime = 'application/vnd.android.package-archive';
    else if (lowerFn.endsWith('.zip') || lowerFn.endsWith('.mcpack') || lowerFn.endsWith('.mcworld') || lowerFn.endsWith('.mcaddon')) properMime = 'application/zip';
    else if (lowerFn.endsWith('.js')) properMime = 'application/javascript; charset=utf-8';
    else if (lowerFn.endsWith('.png')) properMime = 'image/png';
    else if (lowerFn.endsWith('.jpg') || lowerFn.endsWith('.jpeg')) properMime = 'image/jpeg';
    else if (lowerFn.endsWith('.webp')) properMime = 'image/webp';
    res.setHeader('Content-Type', properMime);
    if (upstreamLength) {
      res.setHeader('Content-Length', String(upstreamLength));
    }
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');
    res.status(200);

    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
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
      if (!upstreamLength) {
        res.setHeader('Content-Length', String(fileBuffer.length));
      }
      clearTimeout(timeoutId);
      return res.send(fileBuffer);
    }
  } catch (error) {
    clearTimeout(timeoutId);
    return res.status(500).json({ error: error.message || "Terjadi kesalahan saat memproses unduhan." });
  }
}
