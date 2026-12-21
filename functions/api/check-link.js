// File: functions/api/check-link.js
// Cloudflare Pages Function untuk memeriksa link HTTP(S) di Form Upload/Edit
// Data URL selalu dikecualikan total.

import { handleDownloadRequest } from './download.js';

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Cache-Control': 'no-store'
    }
  });
}

async function checkSingle(reqOrigin, rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  if (s.toLowerCase().startsWith('data:') || s.startsWith('file://') || s.startsWith('blob://')) {
    return { ok: true, status: 'stored', label: 'File tersimpan langsung' };
  }
  const syntheticReq = new Request(
    `${reqOrigin}/api/download?resolve=1&url=${encodeURIComponent(s)}`,
    { method: 'GET' }
  );
  const res = await handleDownloadRequest(syntheticReq);
  const data = await res.json().catch(() => null);
  if (!data) return { ok: true, status: 'unverifiable', label: 'Tidak dapat diverifikasi' };
  if (data.code === 'LINK_EXPIRED' && data.hostType === 'temp_host') {
    return { ok: false, status: 'blocked_temp_host', reason: data.error };
  }
  if (!data.ok && (data.code === 'FILE_NOT_FOUND' || data.code === 'LINK_EXPIRED')) {
    return { ok: false, status: 'broken', reason: data.error, code: data.code };
  }
  if (!data.ok) {
    return { ok: true, status: 'unverifiable', reason: data.error, code: data.code };
  }
  return {
    ok: true,
    status: 'active',
    mode: data.mode,
    hostType: data.hostType,
    filename: data.filename || '',
    size: data.size || null
  };
}

export async function handleCheckLinkRequest(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return jsonResp({ ok: false, error: 'Method not allowed' }, 405);
  try {
    const body = await request.json();
    const origin = new URL(request.url).origin;
    const [fileRes, imgRes] = await Promise.all([
      body?.fileUrl ? checkSingle(origin, body.fileUrl) : Promise.resolve(null),
      body?.imgUrl ? checkSingle(origin, body.imgUrl) : Promise.resolve(null)
    ]);
    return jsonResp({ ok: true, file: fileRes, image: imgRes }, 200);
  } catch {
    return jsonResp({ ok: false, error: 'Payload tidak valid' }, 400);
  }
}

export async function onRequest(context) {
  return handleCheckLinkRequest(context.request);
}
