// Email reset password buatan sendiri, dikirim lewat Gmail StecyMaster.
// Butuh 2 secret di Cloudflare: FIREBASE_SA (isi file JSON service account) dan GMAIL_APP_PASSWORD.
// Kalau belum diisi, web otomatis memakai email bawaan Firebase.
const SITE = 'https://stecy-master.web.id';
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const enc = new TextEncoder();
const b64 = (bytes) => { let s = ''; for (const x of new Uint8Array(bytes)) s += String.fromCharCode(x); return btoa(s); };
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text64 = (s) => b64(enc.encode(s));
const lines = (s) => s.replace(/.{1,76}/g, '$&\r\n');

async function googleToken(env) {
  const sa = JSON.parse(env.FIREBASE_SA);
  const now = Math.floor(Date.now() / 1000);
  const aud = env.TEST_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(enc.encode(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/identitytoolkit', aud, iat: now, exp: now + 3000 })));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + claim));
  const res = await fetch(aud, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64url(sig)}` }) });
  const out = await res.json();
  if (!out.access_token) throw new Error('TOKEN ' + JSON.stringify(out));
  return out.access_token;
}

// null = email tidak terdaftar
async function resetLink(env, email) {
  const res = await fetch(env.TEST_OOB_URL || 'https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (await googleToken(env)), 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestType: 'PASSWORD_RESET', email, returnOobLink: true })
  });
  const out = await res.json();
  if (out.oobLink) return `${SITE}/reset?oobCode=${encodeURIComponent(new URL(out.oobLink).searchParams.get('oobCode'))}`;
  if (String(out.error?.message).startsWith('EMAIL_NOT_FOUND')) return null;
  throw new Error('OOB ' + JSON.stringify(out));
}

const page = (email, link) => `<!doctype html><html lang="id"><body style="margin:0;background:#f1eee6;font-family:Arial,Helvetica,sans-serif;color:#17171a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1eee6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:2px solid #17171a;border-radius:14px;overflow:hidden">
<tr><td><img src="${SITE}/email-banner.png" width="516" alt="StecyMaster" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="padding:24px 24px 8px">
<h1 style="margin:0 0 12px;font-size:21px">Atur ulang password kamu</h1>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Halo! Ada permintaan ganti password untuk akun StecyMaster <b>${email}</b>. Tekan tombol di bawah untuk membuat password baru.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#ff8c00;border:2px solid #17171a;border-radius:10px"><a href="${link}" style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:bold;color:#17171a;text-decoration:none">Buat Password Baru</a></td></tr></table>
<p style="margin:18px 0 0;font-size:13px;line-height:1.6;color:#555">Link ini hanya bisa dipakai sekali dan akan kedaluwarsa. Kalau bukan kamu yang minta, abaikan email ini, password kamu tidak berubah.</p>
<p style="margin:14px 0 0;font-size:12px;line-height:1.5;color:#777;word-break:break-all">Tombol tidak jalan? Salin link ini:<br><a href="${link}" style="color:#0066cc">${link}</a></p>
</td></tr>
<tr><td style="padding:16px 24px 22px;border-top:1px solid #e5e2da;font-size:12px;color:#777">Tim StecyMaster &middot; Butuh bantuan? Balas email ini.<br>Kami tidak pernah meminta password kamu lewat email atau chat.</td></tr>
</table></td></tr></table></body></html>`;

async function smtp(env, to, subject, html, plain) {
  const from = env.GMAIL_USER || 'cs.stecymaster@gmail.com';
  const { connect } = await import('cloudflare:sockets');
  const test = !!env.TEST_SMTP_PORT;
  const socket = connect({ hostname: test ? '127.0.0.1' : 'smtp.gmail.com', port: test ? Number(env.TEST_SMTP_PORT) : 465 }, { secureTransport: test ? 'off' : 'on' });
  const writer = socket.writable.getWriter(), reader = socket.readable.getReader(), dec = new TextDecoder();
  let buffer = '';
  const expect = async (code) => {
    // balasan SMTP bisa beberapa baris; baris terakhir berbentuk "250 teks"
    for (;;) {
      const found = buffer.match(/^(\d{3}) [^\n]*\n/m);
      if (found) {
        buffer = buffer.slice(found.index + found[0].length);
        if (found[1] !== code) throw new Error('SMTP ' + found[0].trim());
        return;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SMTP putus');
      buffer += dec.decode(value, { stream: true });
    }
  };
  const say = async (line, code) => { await writer.write(enc.encode(line + '\r\n')); await expect(code); };
  const part = (type, body) => `--sm\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(text64(body))}`;
  try {
    await expect('220');
    await say('EHLO stecy-master.web.id', '250');
    await say('AUTH PLAIN ' + text64(`\0${from}\0${env.GMAIL_APP_PASSWORD.replace(/\s/g, '')}`), '235');
    await say(`MAIL FROM:<${from}>`, '250');
    await say(`RCPT TO:<${to}>`, '250');
    await say('DATA', '354');
    await say(`From: StecyMaster <${from}>\r\nTo: <${to}>\r\nSubject: =?UTF-8?B?${text64(subject)}?=\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <${crypto.randomUUID()}@stecy-master.web.id>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="sm"\r\n\r\n${part('text/plain', plain)}${part('text/html', html)}--sm--\r\n.`, '250');
    await writer.write(enc.encode('QUIT\r\n'));
  } finally {
    await socket.close().catch(() => {});
  }
}

export async function handleReset(request, env) {
  if (request.method !== 'POST') return reply({ error: 'METHOD' }, 405);
  if (!env.FIREBASE_SA || !env.GMAIL_APP_PASSWORD) return reply({ error: 'BELUM_DIATUR' }, 501);
  try {
    const email = String((await request.json()).email || '').trim().toLowerCase();
    if (email.length > 120 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return reply({ error: 'EMAIL' }, 400);
    const now = Date.now(), ip = request.headers.get('CF-Connecting-IP') || '-';
    const db = (sql, ...a) => env.DB.prepare(sql).bind(...a);
    await db('CREATE TABLE IF NOT EXISTS mail_hits (k TEXT, at INTEGER)').run();
    await db('DELETE FROM mail_hits WHERE at<?', now - 86400000).run();
    // batas: 1 per menit dan 5 per hari per email, 10 per jam per IP, 300 per hari total
    const n = await db('SELECT SUM(k=? AND at>?) AS minute, SUM(k=?) AS day, SUM(k=? AND at>?) AS ip, SUM(k LIKE \'e:%\') AS total FROM mail_hits', 'e:' + email, now - 60000, 'e:' + email, 'i:' + ip, now - 3600000).first();
    if (n.minute >= 1 || n.day >= 5 || n.ip >= 10 || n.total >= 300) return reply({ error: 'TUNGGU' }, 429);
    await env.DB.batch([db('INSERT INTO mail_hits VALUES (?,?)', 'e:' + email, now), db('INSERT INTO mail_hits VALUES (?,?)', 'i:' + ip, now)]);
    const link = await resetLink(env, email);
    // jawaban sama untuk email yang tidak terdaftar, supaya daftar akun tidak bisa ditebak
    if (link) await smtp(env, email, 'Atur ulang password StecyMaster', page(email, link), `Atur ulang password akun StecyMaster (${email}):\n${link}\n\nKalau bukan kamu yang minta, abaikan email ini.`);
    return reply({ ok: true });
  } catch (e) {
    console.error(e);
    return reply({ error: 'GAGAL' }, 500);
  }
}
