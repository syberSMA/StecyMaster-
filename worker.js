// File: worker.js
// Entrypoint Cloudflare Workers with Static Assets untuk StecyMaster
// Menangani /api/download & /api/check-link, lalu meneruskan file statis ke env.ASSETS

import { handleDownloadRequest } from './functions/api/download.js';
import { handleCheckLinkRequest } from './functions/api/check-link.js';
import { handleImport } from './import-api.js';
import { handleDb } from './db-api.js';
import { handleChat } from './chat-api.js';
import { handleRedeem } from './redeem-api.js';
import { handleReset } from './auth-mail.js';

// Versi aplikasi Android, diambil dari artikel rilis APK yang dibuat admin
async function apkReleases(env) {
  try {
    const { results } = await env.DB.prepare("SELECT data FROM records WHERE node='articles'").all();
    return results.map((r) => JSON.parse(r.data)).filter((a) => a?.apk?.code > 0 && /^https:\/\//.test(a.apk.url || '')).sort((a, b) => b.apk.code - a.apk.code);
  } catch (e) {
    console.error(e);
    return [];
  }
}

// Halaman file MediaFire (bukan link download*.mediafire.com yang sudah langsung)
const isMediaFirePage = (u) => /(^|\.)mediafire\.com$/.test(u.hostname) && !/^download\d*\./.test(u.hostname);
const APK_AGENT = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36';

// Cari link file di balik halaman MediaFire. null kalau MediaFire menolak server.
async function mediaFireDirect(pageUrl, origin) {
  try {
    const request = new Request(`${origin}/api/download?resolve=1&url=${encodeURIComponent(pageUrl)}`);
    const found = await (await handleDownloadRequest(request)).json();
    return found.ok && found.mode === 'direct' && /^https?:\/\//.test(found.url) ? new URL(found.url) : null;
  } catch (e) {
    console.error(e);
    return null;
  }
}

// Isi file APK dari sumbernya (KV, aset situs, atau hosting luar). null kalau yang datang bukan file.
async function openApkSource(env, source, ownHost) {
  if (source.host === ownHost && source.pathname.startsWith('/media/pub/')) {
    const body = await env.FILES.get(source.pathname.slice(7), 'stream');
    return body ? { body, length: 0 } : null;
  }
  const res = source.host === ownHost
    ? await env.ASSETS.fetch(new Request(source))
    : await fetch(source, { redirect: 'follow', headers: { 'User-Agent': APK_AGENT } });
  if (!res.ok || (res.headers.get('content-type') || '').startsWith('text/html')) return null;
  const length = res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0;
  return { body: res.body, length };
}

// APK dilewatkan lewat domain sendiri supaya nama file rapi dan hosting aslinya tidak diblokir di HP
async function handleApkFile(request, env, url) {
  const releases = await apkReleases(env);
  const code = Number(url.searchParams.get('v'));
  const release = releases.find((a) => a.apk.code === code) || releases[0];
  if (!release) return new Response('Belum ada rilis APK', { status: 404 });

  const link = release.apk.url;
  let source = new URL(link);
  const fromMediaFire = isMediaFirePage(source);
  // src=1 dikirim aplikasi: HP mengambil sendiri file MediaFire, lebih jarang ditolak daripada server
  if (fromMediaFire && url.searchParams.get('src') === '1') return Response.redirect(link, 302);

  try {
    if (fromMediaFire) source = (await mediaFireDirect(link, url.origin)) || source;
    const file = await openApkSource(env, source, url.host);
    if (file) {
      const name = `StecyMaster-${String(release.apk.version || '').replace(/[^0-9A-Za-z.]/g, '') || release.apk.code}.apk`;
      // FixedLengthStream menjaga Content-Length supaya persentase unduhan tetap tampil
      const body = file.length > 0 && globalThis.FixedLengthStream ? file.body.pipeThrough(new FixedLengthStream(file.length)) : file.body;
      return new Response(body, {
        headers: {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': `attachment; filename="${name}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
  } catch (e) {
    console.error(e);
  }
  return Response.redirect(link, 302);
}

async function handleAppVersion(env, origin) {
  const releases = await apkReleases(env);
  const latest = releases[0];
  const forced = releases.find((a) => a.apk.force);
  return Response.json({
    minVersion: forced ? forced.apk.code : 0,
    latestVersion: latest ? latest.apk.code : 0,
    url: latest ? `${origin.replace(/^http:/, 'https:')}/api/app/apk?v=${latest.apk.code}` : '',
    message: latest ? `Versi ${latest.apk.version} sudah tersedia. Download lalu pasang kapan saja.` : ''
  }, { headers: { 'Cache-Control': 'no-store' } });
}

const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Halaman kecil berisi judul + gambar untuk preview di WhatsApp dll, lalu membuka itemnya
async function sharePage(env, url, kind, id) {
  let data = {};
  try {
    const table = kind === 'i' ? 'items' : 'records';
    const row = await env.DB.prepare(`SELECT data FROM ${table} WHERE node=? AND id=?`).bind(kind === 'i' ? 'items_public' : 'articles', id).first();
    data = JSON.parse(row.data) || {};
  } catch {}
  const target = `/?${kind === 'i' ? 'item' : 'article'}=${id}`;
  const title = data.title || 'StecyMaster';
  const desc = String(data.desc_short || data.desc_id || data.description || 'Mod, texture, map, dan server MCPE').replace(/\s+/g, ' ').slice(0, 160);
  const src = String(data.url_img || data.coverImageUrl || '');
  const img = src.startsWith('/') ? url.origin + src : /^https:/.test(src) ? src : `${url.origin}/icons/icon.png`;
  return new Response(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="StecyMaster"><meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}"><meta property="og:image" content="${esc(img)}"><meta property="og:url" content="${esc(url.origin + url.pathname)}">
<meta name="twitter:card" content="summary_large_image"><meta http-equiv="refresh" content="0;url=${target}"></head>
<body><script>location.replace(${JSON.stringify(target)})</script><a href="${target}">Buka di StecyMaster</a></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/app/version') {
      return handleAppVersion(env, url.origin);
    }
    if (url.pathname.startsWith('/api/redeem/')) {
      return handleRedeem(request, env);
    }
    if (url.pathname === '/api/auth/reset') {
      return handleReset(request, env);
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
    if (url.pathname === '/api/app/apk') return handleApkFile(request, env, url);
    if (url.pathname.startsWith('/api/import/')) {
      return handleImport(request, env);
    }
    if (url.pathname.startsWith('/api/db/')) {
      return handleDb(request, env);
    }
    const share = url.pathname.match(/^\/(i|a)\/([A-Za-z0-9_-]{1,80})\/?$/);
    if (share) return sharePage(env, url, share[1], share[2]);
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
