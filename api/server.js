// File: api/server.js
const dgram = require('dgram');

const RATE_LIMIT_MAP = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_PINGS_PER_MIN = 60;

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
  return entry.count <= MAX_PINGS_PER_MIN;
}

function isPrivateOrLocalHost(host) {
  const h = (host || '').trim().toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '127.0.0.1' || h === '0.0.0.0' || h === '::1') return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 's-maxage=15, stale-while-revalidate');
  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) return res.status(429).json({ error: 'Rate limit tercapai' });
  const { host, port = 19132 } = req.query;
  if (!host || typeof host !== 'string' || host.length > 255 || !/^[a-zA-Z0-9.-]+$/.test(host)) {
    return res.status(400).json({ error: "Host tidak valid" });
  }
  if (isPrivateOrLocalHost(host)) {
    return res.status(400).json({ error: "Host internal tidak diizinkan" });
  }
  const portNum = parseInt(port, 10);
  if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
    return res.status(400).json({ error: "Port tidak valid" });
  }
  try {
    let result = await attemptRakNetPing(host, portNum, 2000);
    return res.status(200).json(result);
  } catch (err) {
    try {
      let result = await attemptRakNetPing(host, portNum, 2000);
      return res.status(200).json(result);
    } catch (retryErr) {
      const errorMsg = retryErr.message === 'Timeout' ? 'Timeout' : 'Offline';
      return res.status(200).json({ online: false, host: host, port: portNum, error: errorMsg, last_checked: new Date().toISOString() });
    }
  }
}

function attemptRakNetPing(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4');
    let isResolved = false;
    const timer = setTimeout(() => { if (!isResolved) { isResolved = true; client.close(); reject(new Error('Timeout')); } }, timeoutMs);
    const startTime = Date.now();
    const magic = Buffer.from([0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78]);
    const timeBuf = Buffer.alloc(8);
    const pingPacket = Buffer.concat([Buffer.from([0x01]), timeBuf, magic, Buffer.alloc(8)]);
    client.on('message', (msg) => {
      if (isResolved) return;
      if (msg[0] === 0x1c) {
        isResolved = true; clearTimeout(timer); client.close();
        const latency = Date.now() - startTime;
        let offset = 33;
        if (msg.length > offset + 2) {
          const strLen = msg.readUInt16BE(offset); offset += 2;
          const serverStr = msg.toString('utf8', offset, offset + strLen);
          const parts = serverStr.split(';');
          resolve({
            online: true, host: host, port: port,
            players: { online: parseInt(parts[4], 10) || 0, max: parseInt(parts[5], 10) || 0 },
            version: parts[3] || 'Legacy', motd: (parts[1] || 'Minecraft PE Server').slice(0, 120),
            latency: latency, last_checked: new Date().toISOString()
          });
        } else { reject(new Error('Invalid Data')); }
      }
    });
    client.on('error', (err) => { if (!isResolved) { isResolved = true; clearTimeout(timer); client.close(); reject(err); } });
    client.send(pingPacket, 0, pingPacket.length, port, host, (err) => { if (err) { if (!isResolved) { isResolved = true; clearTimeout(timer); client.close(); reject(err); } } });
  });
                }
