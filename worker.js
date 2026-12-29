// File: worker.js
// Entrypoint Cloudflare Workers with Static Assets untuk StecyMaster
// Menangani /api/download & /api/check-link, lalu meneruskan file statis ke env.ASSETS

import { handleDownloadRequest } from './functions/api/download.js';
import { handleCheckLinkRequest } from './functions/api/check-link.js';
import { handleImport } from './import-api.js';
import { handleDb } from './db-api.js';
import { handleChat } from './chat-api.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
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
      const { value, metadata } = await env.FILES.getWithMetadata(url.pathname.slice(7), 'stream');
      if (!value) return new Response('Not Found', { status: 404 });
      return new Response(value, {
        headers: {
          'Content-Type': metadata?.type || 'application/octet-stream',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox"
        }
      });
    }
    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
