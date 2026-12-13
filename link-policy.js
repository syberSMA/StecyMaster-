// File: link-policy.js
// Konfigurasi terpusat kebijakan domain hosting (dipakai bersama oleh frontend & backend API).
// Cukup edit daftar di file ini untuk menambah atau menghapus domain hosting sementara.

export const TEMP_HOST_BLOCKLIST = [
  'tmpfiles.org',
  'file.io',
  'transfer.sh',
  'temp.sh',
  '0x0.st',
  'litterbox.catbox.moe',
  'litter.catbox.moe',
  'gofile.io',
  'wetransfer.com',
  'we.tl',
  'anonfiles.com',
  'anonfiles.me',
  'bayfiles.com',
  'letsupload.cc',
  'megaupload.nz',
  'myfile.is',
  'openload.cc',
  'rapidshare.nu',
  'share-online.is',
  'upvid.cc',
  'vshare.is',
  'filechan.org',
  'hotfile.io',
  'lolabits.se',
  'uguu.se',
  'tmp.ninja',
  'bashupload.com',
  'filebin.net',
  'tempsend.com',
  'send.vis.ee',
  'send.firefox.com',
  'wormhole.app',
  'swisstransfer.com',
  'sendgb.com',
  'filedropper.com',
  'zippyshare.com'
];

// Host permanen yang sering memblokir pengecekan HEAD/Range otomatis (bot protection/halaman preview)
// sehingga tidak boleh ditolak otomatis sebagai link mati saat submit/review.
export const UNVERIFIABLE_CHECK_HOSTS = [
  'mediafire.com',
  'drive.google.com',
  'docs.google.com',
  'dropbox.com',
  'mega.nz',
  'onedrive.live.com',
  '1drv.ms'
];

export const TEMP_HOST_ERROR_MESSAGE =
  'Link ini berasal dari hosting sementara dan akan kedaluwarsa. Gunakan hosting permanen (misalnya Mediafire, Google Drive, Catbox permanen, GitHub) atau unggah file langsung dari perangkat.';

export const DEAD_LINK_USER_MESSAGE =
  'Link download item ini sedang bermasalah. Admin sudah diberi tahu.';

export const BINARY_EXTENSIONS = new Set([
  'zip', 'apk', 'js', 'mcpack', 'mcworld', 'mcaddon',
  'rar', '7z', 'phar', 'jar', 'bin', 'tar', 'gz'
]);

export const DEAD_HTML_PATTERNS = [
  /404\s*not\s*found/i,
  /file\s*expired/i,
  /temporary\s+file\s+hosting/i,
  /file\s+(has\s+been\s+)?(deleted|removed|expired)/i,
  /this\s+page\s+doesn'?t\s+exist/i,
  /no\s+longer\s+available/i,
  /invalid\s+or\s+deleted\s+file/i,
  /file\s+not\s+found/i
];

export const REPORT_DEAD_THRESHOLD = 2;
export const CRON_FAIL_THRESHOLD = 3;
export const MAX_MIRROR_BYTES = 90 * 1024 * 1024; // 90MB sesuai batas APK

export function normalizeHostname(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('data:')) return '';
  try {
    return new URL(trimmed).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function getTempHostMatch(rawUrl) {
  const host = normalizeHostname(rawUrl);
  if (!host) return null;
  for (const domain of TEMP_HOST_BLOCKLIST) {
    if (host === domain || host.endsWith('.' + domain)) {
      return domain;
    }
  }
  return null;
}

export function isTempHostUrl(rawUrl) {
  return Boolean(getTempHostMatch(rawUrl));
}

export function isUnverifiableHost(rawUrlOrHost) {
  const host = rawUrlOrHost && rawUrlOrHost.includes('://')
    ? normalizeHostname(rawUrlOrHost)
    : String(rawUrlOrHost || '').toLowerCase().replace(/^www\./, '');
  if (!host) return false;
  return UNVERIFIABLE_CHECK_HOSTS.some(d => host === d || host.endsWith('.' + d));
}

export function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '[::1]'
  ) {
    return true;
  }
  return isPrivateIpAddress(h);
}

export function isPrivateIpAddress(ip) {
  const s = String(ip || '').toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!s) return true;
  // IPv4 private, loopback, link-local, CGNAT, multicast
  if (/^127\./.test(s)) return true;
  if (/^10\./.test(s)) return true;
  if (/^192\.168\./.test(s)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(s)) return true;
  if (/^169\.254\./.test(s)) return true;
  if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(s)) return true;
  if (/^0\./.test(s)) return true;
  // IPv6 loopback / ULA / link-local / IPv4-mapped
  if (s === '::1' || s === '::') return true;
  if (s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80:') || s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') || s.startsWith('::ffff:192.168.')) {
    return true;
  }
  return false;
}

export function extractExtFromUrlOrName(urlOrName) {
  if (typeof urlOrName !== 'string') return '';
  const clean = urlOrName.split('?')[0].split('#')[0];
  const seg = clean.split('/').pop() || '';
  if (!seg.includes('.')) return '';
  return (seg.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isBinaryExpected(urlOrName) {
  const ext = extractExtFromUrlOrName(urlOrName);
  return ext ? BINARY_EXTENSIONS.has(ext) : false;
}

export function looksLikeDeadHtmlText(textSnippet) {
  if (!textSnippet || typeof textSnippet !== 'string') return false;
  return DEAD_HTML_PATTERNS.some(re => re.test(textSnippet));
}
