// File: sw.js
// Service Worker StecyMaster v29:
// - Network-First (timeout 2.5 detik) untuk HTML, JS, dan CSS agar update GitHub/Cloudflare LANGSUNG tampil tanpa terjebak cache lama!
// - Cache-First hanya untuk ikon/gambar statis
// - Tidak pernah meng-cache /api/*, ping server, atau Firebase Auth/RTDB
const CACHE_NAME = 'stecymaster-static-v66';
const MEDIA_CACHE = 'stecymaster-media-v1'; // tidak ikut terhapus saat update
const STATIC_ASSETS = [
  '/',
  '/index.html',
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
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== MEDIA_CACHE && k !== 'stecymaster-data-v1').map((k) => caches.delete(k)))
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

  // Jangan pernah intercept /api/*, Firebase, atau external API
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

  if (url.origin !== self.location.origin) return;

  // Gambar dari penyimpanan: isinya tidak pernah berubah, cukup diunduh sekali
  if (url.pathname.startsWith('/media/pub/')) {
    if (req.headers.has('range') || req.destination === 'video') return;
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.status === 200) {
          cache.put(req, res.clone()).then(async () => {
            const keys = await cache.keys();
            await Promise.all(keys.slice(0, Math.max(0, keys.length - 400)).map((k) => cache.delete(k)));
          }).catch(() => {});
        }
        return res;
      })
    );
    return;
  }

  // HTML, JS, CSS: Network-First (2.5s timeout) -> selalu dapat update terbaru!
  const isAppCode = req.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css');

  if (isAppCode) {
    // Batas waktu hanya dipakai bila ada cadangan cache
    event.respondWith(
      caches.match(req).then((cached) => {
        const save = (res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        };
        if (cached) return fetchWithTimeout(req, 2500).then(save).catch(() => cached);
        return fetch(req).then(save);
      })
    );
    return;
  }

  // Gambar & aset ikon statis: Cache-First lalu network
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetchWithTimeout(req, 4000).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});

// Notifikasi pesan chat (tetap muncul saat web ditutup)
self.addEventListener('push', (event) => {
  let msg = {};
  try { msg = event.data.json(); } catch {}
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open.some((c) => c.visibilityState === 'visible' && c.focused)) return;
    await self.registration.showNotification(msg.title || 'StecyMaster', {
      body: msg.body || 'Pesan baru', icon: '/icons/icon.png', badge: '/icons/icon.png',
      tag: 'chat-' + (msg.uid || ''), renotify: true, data: { uid: msg.uid || '' }
    });
  })());
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const uid = event.notification.data?.uid || '';
  event.waitUntil((async () => {
    const [win] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (win) { await win.focus(); win.postMessage({ type: 'open-chat', uid }); return; }
    await self.clients.openWindow('/?chat=' + encodeURIComponent(uid));
  })());
});
