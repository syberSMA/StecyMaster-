// File: worker.js
// Entrypoint Cloudflare Workers with Static Assets untuk StecyMaster
// Menangani /api/download & /api/check-link, lalu meneruskan file statis ke env.ASSETS

import { handleDownloadRequest } from './functions/api/download.js';
import { handleCheckLinkRequest } from './functions/api/check-link.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/download') {
      return handleDownloadRequest(request);
    }
    if (url.pathname === '/api/check-link') {
      return handleCheckLinkRequest(request);
    }
    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
