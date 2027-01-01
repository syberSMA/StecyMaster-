// File: worker.js
// Entrypoint Cloudflare Workers with Static Assets untuk StecyMaster
// Menangani /api/download & /api/check-link, lalu meneruskan file statis ke env.ASSETS

import { handleDownloadRequest } from './functions/api/download.js';
import { handleCheckLinkRequest } from './functions/api/check-link.js';
import { handleImport } from './import-api.js';
import { handleDb } from './db-api.js';
import { handleChat } from './chat-api.js';

// Versi aplikasi Android, diambil dari artikel rilis APK yang dibuat admin
async function handleAppVersion(env) {
  let releases = [];
  try {
    const { results } = await env.DB.prepare("SELECT data FROM records WHERE node='articles'").all();
    releases = results.map((r) => JSON.parse(r.data)).filter((a) => a?.apk?.code > 0 && /^https:\/\//.test(a.apk.url || ''));
  } catch (e) {
    console.error(e);
  }
  releases.sort((a, b) => b.apk.code - a.apk.code);
  const latest = releases[0];
  const forced = releases.find((a) => a.apk.force);
  return Response.json({
    minVersion: forced ? forced.apk.code : 0,
    latestVersion: latest ? latest.apk.code : 0,
    url: latest ? latest.apk.url : '',
    message: latest ? `Versi ${latest.apk.version} sudah tersedia. ${forced && forced.apk.code === latest.apk.code ? 'Pasang untuk lanjut.' : 'Pasang untuk dapat yang terbaru.'}` : ''
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/app/version') {
      return handleAppVersion(env);
    }
    if (url.pathname.startsWith('/api/chat/')) {
      return handleChat(request, env, ctx);
    }
    if (url.pathname === '/api/download') {
      return handleDownloadRequest(request);
    }
    if (url.pathname === '/api/check-link') {
      return handleCheckLinkRequest(request);
    }
    if (url.pathname.startsWith('/api/import/')) {
      return handleImport(request, env);
    }
    if (url.pathname.startsWith('/api/db/')) {
      return handleDb(request, env);
    }
    // Gambar publik dari KV (file privat sengaja belum dibuka)
    if (url.pathname.startsWith('/media/pub/')) {
      const edge = request.method === 'GET' && !request.headers.has('range') ? globalThis.caches?.default : null;
      const saved = edge && await edge.match(request.url);
      if (saved) return saved;
      const { value, metadata } = await env.FILES.getWithMetadata(url.pathname.slice(7), 'stream');
      if (!value) return new Response('Not Found', { status: 404 });
      const res = new Response(value, {
        headers: {
          'Content-Type': metadata?.type || 'application/octet-stream',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox"
        }
      });
      if (edge) ctx.waitUntil(edge.put(request.url, res.clone()).catch(() => {}));
      return res;
    }
    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
