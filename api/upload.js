// File: api/upload.js
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4.5mb'
    }
  }
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { fileName = 'file.bin', dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      return res.status(400).json({ error: 'Payload file tidak valid' });
    }

    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) {
      return res.status(400).json({ error: 'Format base64 tidak valid' });
    }

    const meta = dataUrl.substring(5, commaIdx);
    const mime = meta.split(';')[0] || 'application/octet-stream';
    const base64Data = dataUrl.substring(commaIdx + 1);
    const buffer = Buffer.from(base64Data, 'base64');

    const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'upload.bin';
    const blob = new Blob([buffer], { type: mime });
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', blob, safeName);

    const catboxRes = await fetch('https://catbox.moe/user/api.php', {
      method: 'POST',
      body: form
    });
    const textUrl = (await catboxRes.text() || '').trim();
    if (catboxRes.ok && textUrl.startsWith('https://')) {
      return res.status(200).json({ url: textUrl });
    }

    // Fallback to Litterbox
    const litForm = new FormData();
    litForm.append('reqtype', 'fileupload');
    litForm.append('time', '72h');
    litForm.append('fileToUpload', blob, safeName);
    const litRes = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
      method: 'POST',
      body: litForm
    });
    const litUrl = (await litRes.text() || '').trim();
    if (litRes.ok && litUrl.startsWith('https://')) {
      return res.status(200).json({ url: litUrl });
    }

    return res.status(502).json({ error: 'Gagal mengunggah ke server file' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server upload error' });
  }
}
