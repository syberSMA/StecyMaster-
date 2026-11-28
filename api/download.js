// File: api/download.js
const ALLOWED_HOSTS = new Set([
  'files.catbox.moe',
  'litter.catbox.moe',
  'i.ibb.co',
  'i.ibb.co.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
  'dropbox.com',
  'dl.dropboxusercontent.com',
  'www.dropbox.com'
]);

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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: "Terlalu banyak permintaan unduhan. Coba lagi sebentar." });
  }

  const { url, name } = req.query;
  if (!url || typeof url !== 'string' || url.length > 2048) {
    return res.status(400).json({ error: "URL tidak valid" });
  }

  let parsedUrl;
  try { parsedUrl = new URL(url); } catch {
    return res.status(400).json({ error: "Format URL tidak valid" });
  }

  if (parsedUrl.protocol !== 'https:') {
    return res.status(400).json({ error: "Hanya URL HTTPS yang diizinkan" });
  }

  if (isBlockedHostname(parsedUrl.hostname) || !ALLOWED_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    return res.status(403).json({ error: "Sumber URL tidak diizinkan oleh kebijakan keamanan" });
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    const response = await fetch(parsedUrl.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StecyMasterProxy/1.0)' }
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      return res.status(502).json({ error: 'Gagal mengambil file dari sumber: ' + response.status });
    }

    const rawSegment = (typeof name === 'string' && name.trim()) ? name.trim() : (parsedUrl.pathname.split('/').pop() || 'download_stecymaster.zip');
    const filename = sanitizeFilename(decodeURIComponent(rawSegment));

    const arrayBuf = await response.arrayBuffer();
    const fileBuffer = Buffer.from(arrayBuf);

    res.setHeader("Content-Disposition", `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(fileBuffer.length));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');

    return res.status(200).send(fileBuffer);
  } catch (error) {
    return res.status(500).json({ error: "Terjadi kesalahan saat memproses unduhan." });
  }
      }
