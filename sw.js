// File: sw.js
// Service Worker StecyMaster v27:
// - Stale-While-Revalidate untuk aset statis & file berversi (?v=...) -> muat instan, anti-lag!
// - Network-First dengan batas waktu 2.5 detik untuk navigasi HTML (tidak pernah menggantung)
// - Pemasangan aman (Promise.allSettled) agar satu file gagal tidak membatalkan instalasi SW
// - Tidak pernah meng-cache API (/api/*), ping server eksternal, atau Firebase Auth/RTDB
const CACHE_NAME = 'stecymaster-static-v27';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/link-policy.js',
  '/data-static.js',
  '/manifest.json',
  '/icons/icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(STATIC_ASSETS.map((url) => cache.add(url).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function fetchWithTimeout(req, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('SW_FETCH_TIMEOUT'));
      }
    }, timeoutMs);
    fetch(req)
      .then((res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Jangan pernah cache API, proxy download, ping status, atau Firebase realtime/auth
  if (
    url.pathname.startsWith('/api/') ||
    url.searchParams.has('ping') ||
    url.hostname.includes('firebase') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('mcsrvstat.us') ||
    url.hostname.includes('mcstatus.io')
  ) {
    return;
  }

  // Navigasi HTML: Network-First dengan batas waktu 2.5 detik -> fallback cache (anti layar putih)
  if (url.origin === self.location.origin && (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html'))) {
    event.respondWith(
      fetchWithTimeout(req, 2500)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('/index.html')))
    );
    return;
  }

  // File JS/CSS & aset statis milik origin sendiri: Stale-While-Revalidate (cepat & tetap segar)
  if (url.origin === self.location.origin) {
    const isVersionedAsset = url.searchParams.has('v');
    event.respondWith(
      caches.match(req).then((cached) => {
        const netPromise = fetchWithTimeout(req, isVersionedAsset ? 5000 : 3500)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || netPromise;
      })
    );
  }
});
