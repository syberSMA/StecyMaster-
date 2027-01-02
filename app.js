import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import { getAuth, signInWithPopup, signInWithRedirect, getRedirectResult, sendPasswordResetEmail, sendEmailVerification, GoogleAuthProvider, onAuthStateChanged, signOut, setPersistence, browserLocalPersistence, signInWithEmailAndPassword, createUserWithEmailAndPassword, EmailAuthProvider, reauthenticateWithCredential, updatePassword } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import { getDatabase, ref, onValue, onChildAdded, onChildChanged, onChildRemoved, off, set, get, update, remove, push, runTransaction, serverTimestamp, query, orderByChild, limitToLast, endBefore, endAt, equalTo } from "./db-client.js";
import { staticItems } from "./data-static.js";
import {
  TEMP_HOST_BLOCKLIST,
  TEMP_HOST_ERROR_MESSAGE,
  DEAD_LINK_USER_MESSAGE,
  REPORT_DEAD_THRESHOLD,
  isTempHostUrl,
  getTempHostMatch,
  isUnverifiableHost,
  looksLikeDeadHtmlText
} from "./link-policy.js";

// ==========================================================
// GLOBAL TOP PROGRESS BAR & BUTTON SPINNER HELPERS
// ==========================================================
const TopLoader = (() => {
  let timer = null;
  let activeCount = 0;
  function getEls() {
    return {
      wrap: document.getElementById('global-top-progress'),
      bar: document.getElementById('global-top-progress-bar')
    };
  }
  function start() {
    activeCount++;
    const { wrap, bar } = getEls();
    if (!wrap || !bar) return;
    clearTimeout(timer);
    wrap.classList.add('active');
    bar.style.width = '28%';
    timer = setTimeout(() => { if (activeCount > 0) bar.style.width = '76%'; }, 220);
  }
  function done() {
    activeCount = Math.max(0, activeCount - 1);
    if (activeCount > 0) return;
    const { wrap, bar } = getEls();
    if (!wrap || !bar) return;
    clearTimeout(timer);
    bar.style.width = '100%';
    timer = setTimeout(() => {
      wrap.classList.remove('active');
      setTimeout(() => { if (activeCount === 0) bar.style.width = '0%'; }, 220);
    }, 180);
  }
  return { start, done };
})();
window.TopLoader = TopLoader;

function setButtonLoading(btnOrId, isLoading, loadingText = 'Memproses...') {
  const btn = typeof btnOrId === 'string' ? document.getElementById(btnOrId) : btnOrId;
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.origBtnHtml) btn.dataset.origBtnHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-loading-spinner" aria-hidden="true"></span><span>${escapeHtml(loadingText)}</span>`;
  } else {
    btn.disabled = false;
    if (btn.dataset.origBtnHtml) {
      btn.innerHTML = btn.dataset.origBtnHtml;
      delete btn.dataset.origBtnHtml;
    }
  }
}

// ==========================================================
// SHARED FILE EXTENSION & MIME HELPERS (POINT 1)
// ==========================================================
const UPLOAD_EXTS = ['zip', 'modpkg', 'js'];
// APK hanya untuk kategori MCPE and Craftman, dan hanya lewat link
const extsFor = (cat) => cat === 'MCPE and Craftman' ? [...UPLOAD_EXTS, 'apk'] : UPLOAD_EXTS;
const fileExtOf = (name) => String(name || '').split(/[?#]/)[0].split('.').pop().toLowerCase();
const EXT_MESSAGE = 'Format ditolak. Hanya file .zip, .modpkg, atau .js.';
const FORCE_PROXY_EXTENSIONS = new Set(['js', 'json', 'txt', 'modpkg', 'mcpack', 'mcworld', 'mcaddon']);
const CLIENT_MIME_BY_EXT = {
  js: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  apk: 'application/vnd.android.package-archive',
  zip: 'application/zip',
  modpkg: 'application/octet-stream',
  mcpack: 'application/octet-stream',
  mcworld: 'application/octet-stream',
  mcaddon: 'application/octet-stream',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
};

function isDataUrl(rawUrl) {
  return typeof rawUrl === 'string' && rawUrl.trim().toLowerCase().startsWith('data:');
}
function isHttpLink(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const s = rawUrl.trim().toLowerCase();
  return s.startsWith('http://') || s.startsWith('https://');
}
function isDirectStoredFile(rawUrl) {
  return isDataUrl(rawUrl) || isStoredFileRefUrl(rawUrl);
}
function safeIsTempHostUrl(rawUrl) {
  if (!isHttpLink(rawUrl)) return false;
  return isTempHostUrl(rawUrl);
}
function safeGetTempHostMatch(rawUrl) {
  if (!isHttpLink(rawUrl)) return null;
  return getTempHostMatch(rawUrl);
}
function extractExtFromDataUrlMime(dataUrl) {
  if (!isDataUrl(dataUrl)) return '';
  const m = dataUrl.trim().match(/^data:([^;,]+)/i);
  const mime = m ? m[1].trim().toLowerCase() : '';
  if (mime === 'application/javascript' || mime === 'text/javascript') return 'js';
  if (mime === 'application/json') return 'json';
  if (mime === 'text/plain') return 'txt';
  if (mime === 'application/vnd.android.package-archive') return 'apk';
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'zip';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return '';
}
function formatBytesLocalized(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return currentLang === 'id' ? '0 KB' : '0 KB';
  if (bytes >= 1024 * 1024) {
    const val = (bytes / (1024 * 1024)).toFixed(1);
    return (currentLang === 'id' ? val.replace('.', ',') : val) + ' MB';
  }
  const kb = Math.max(1, Math.round(bytes / 1024));
  if (kb >= 100) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    return (currentLang === 'id' ? mb.replace('.', ',') : mb) + ' MB';
  }
  return kb + ' KB';
}
async function decodeDataUrlToBlobNonBlocking(dataUrl, mappedMime = 'application/octet-stream') {
  if (!isDataUrl(dataUrl)) {
    const err = new Error('NOT_DATA_URL');
    err.code = 'CORRUPT_DATA_URL';
    throw err;
  }
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    const err = new Error('MALFORMED_DATA_URL');
    err.code = 'CORRUPT_DATA_URL';
    throw err;
  }
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const rawPayload = dataUrl.slice(commaIdx + 1);
  if (!rawPayload || rawPayload.trim().length === 0) {
    const err = new Error('EMPTY_DATA_URL');
    err.code = 'CORRUPT_DATA_URL';
    throw err;
  }
  if (!header.includes(';base64')) {
    try {
      const decodedText = decodeURIComponent(rawPayload);
      return new Blob([decodedText], { type: mappedMime });
    } catch {
      const err = new Error('CORRUPT_TEXT_DATA_URL');
      err.code = 'CORRUPT_DATA_URL';
      throw err;
    }
  }
  const b64 = rawPayload.replace(/\s+/g, '');
  if (b64.length < 4) {
    const err = new Error('CORRUPT_BASE64');
    err.code = 'CORRUPT_DATA_URL';
    throw err;
  }
  const CHUNK_LEN = 131072; // kelipatan 4 agar batas base64 selalu utuh
  const byteChunks = [];
  try {
    for (let offset = 0; offset < b64.length; offset += CHUNK_LEN) {
      const slice = b64.slice(offset, offset + CHUNK_LEN);
      const bin = atob(slice);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      byteChunks.push(bytes);
      if (offset + CHUNK_LEN < b64.length) {
        await new Promise(r => setTimeout(r, 0));
      }
    }
  } catch {
    const err = new Error('ATOB_DECODE_FAILED');
    err.code = 'CORRUPT_DATA_URL';
    throw err;
  }
  return new Blob(byteChunks, { type: mappedMime });
}

function normalizeFileExt(rawExt) {
  const c = String(rawExt || '').trim().toLowerCase().replace(/^\.+/, '').replace(/[^a-z0-9]/g, '');
  if (!c || c.length > 10) return '';
  return c;
}

function extractFileInfoFromUrlOrName(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return { fileName: '', fileExt: '' };
  let candidate = s;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const segs = u.pathname.split('/').filter(Boolean);
      candidate = '';
      for (let i = segs.length - 1; i >= 0; i--) {
        const dec = decodeURIComponent(segs[i]).trim();
        const low = dec.toLowerCase();
        if (!dec || low === 'file' || low === 'download' || low === 'view') continue;
        candidate = dec;
        if (dec.includes('.')) break;
      }
    } catch {
      candidate = '';
    }
  }
  const cleanName = candidate.replace(/[\r\n"\\/:*?<>|]/g, '_').trim();
  const dotIdx = cleanName.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleanName.length - 1) {
    const ext = normalizeFileExt(cleanName.slice(dotIdx + 1));
    if (ext && ext.length <= 10) {
      return { fileName: cleanName.slice(0, 120), fileExt: ext };
    }
  }
  return { fileName: cleanName.slice(0, 120), fileExt: '' };
}

function resolveItemDownloadInfo(item, rawUrl) {
  const isHttp = isHttpLink(rawUrl);
  const urlInfo = isHttp ? extractFileInfoFromUrlOrName(rawUrl) : { fileName: '', fileExt: '' };
  const itemExt = normalizeFileExt(item && item.fileExt);
  const itemNameInfo = extractFileInfoFromUrlOrName(item && item.fileName);
  const dataMimeExt = isDataUrl(rawUrl) ? extractExtFromDataUrlMime(rawUrl) : '';

  let ext = itemExt || itemNameInfo.fileExt || urlInfo.fileExt || dataMimeExt;
  if (!ext) {
    const catLower = String((item && item.category) || '').toLowerCase();
    if (catLower === 'mcpe and craftman') ext = 'apk';
    else if (catLower === 'mod') ext = 'js';
    else if (catLower === 'texture') ext = 'mcpack';
    else if (catLower === 'map') ext = 'mcworld';
    else ext = 'zip';
  }

  let baseSource = (item && item.fileName && String(item.fileName).trim())
    || (urlInfo.fileName && urlInfo.fileExt ? urlInfo.fileName : '')
    || (item && item.title)
    || 'download_stecymaster';

  const dIdx = baseSource.lastIndexOf('.');
  if (dIdx > 0) {
    const tailExt = normalizeFileExt(baseSource.slice(dIdx + 1));
    if (tailExt) baseSource = baseSource.slice(0, dIdx);
  }
  let safeBase = baseSource
    .replace(/[\x00-\x1f\r\n"\\/:*?<>|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '')
    .slice(0, 100);
  if (!safeBase) safeBase = 'download_stecymaster';

  return {
    downloadName: `${safeBase}.${ext}`,
    fileExt: ext
  };
}

const BROKEN_IMG_PLACEHOLDER = "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" fill="none">' +
  '<rect width="240" height="120" fill="#2A2D34"/>' +
  '<rect x="92" y="34" width="56" height="42" rx="6" stroke="#8E939E" stroke-width="3"/>' +
  '<circle cx="108" cy="48" r="5" fill="#8E939E"/>' +
  '<path d="M96 72L112 56L124 66L134 58L144 72" stroke="#8E939E" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>'
);
window.BROKEN_IMG_PLACEHOLDER = BROKEN_IMG_PLACEHOLDER;

const firebaseConfig = {
  apiKey: "AIzaSyDKAeiozNSKsrt2m91D0utim2VvddzE-cw",
  authDomain: "stetecymasterfire.firebaseapp.com",
  databaseURL: "https://stetecymasterfire-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "stetecymasterfire",
  storageBucket: "stetecymasterfire.firebasestorage.app",
  messagingSenderId: "636144676167",
  appId: "1:636144676167:web:a4c658d64778d5323b3062"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);


// ==========================================================
// ZERO-LATENCY WEB AUDIO SOUND ENGINE (TRUE CLICK ONLY, NO DRAG/SLIDE)
// ==========================================================
const SoundFX = (() => {
    let ctx = null;
    let enabled = localStorage.getItem('sfx_enabled') !== 'false';
    let downTarget = null;
    let downX = 0;
    let downY = 0;

    function getCtx() {
        if (!enabled) return null;
        if (!ctx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) ctx = new AudioCtx();
        }
        if (ctx && ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
        return ctx;
    }

    // Pre-warm/unlock AudioContext on initial touch/pointerdown without playing sound
    const warmCtx = () => {
        const c = getCtx();
        if (c && c.state === 'suspended') c.resume().catch(() => {});
    };

    const INTERACTIVE_SEL = 'button, .chip, .nav-item, .profile-menu-item, .theme-card, .lang-card, .sheet-option, .sidebar-section li, .badge-star, .detail-close-btn, .camera-btn';

    window.addEventListener('pointerdown', (e) => {
        warmCtx();
        const el = e.target.closest(INTERACTIVE_SEL);
        downTarget = el || null;
        downX = e.clientX;
        downY = e.clientY;
    }, { passive: true });

    window.addEventListener('pointermove', (e) => {
        if (!downTarget) return;
        const dx = Math.abs(e.clientX - downX);
        const dy = Math.abs(e.clientY - downY);
        // Cancel click sound if user is dragging/sliding/scrolling (> 10px)
        if (dx > 10 || dy > 10) {
            downTarget = null;
        }
    }, { passive: true });

    window.addEventListener('pointerup', (e) => {
        const startEl = downTarget;
        downTarget = null;
        if (!startEl) return;

        const upEl = e.target.closest(INTERACTIVE_SEL);
        if (!upEl || upEl !== startEl) return;

        // Ensure pointer was actually released inside the element's bounds
        const rect = startEl.getBoundingClientRect();
        if (
            e.clientX < rect.left || e.clientX > rect.right ||
            e.clientY < rect.top || e.clientY > rect.bottom
        ) {
            return;
        }

        triggerSoundForElement(startEl);
    }, { passive: true });

    function triggerSoundForElement(target) {
        const c = getCtx();
        if (!c) return;
        if (c.state === 'suspended') {
            c.resume().then(() => playSoundByType(c, target)).catch(() => {});
        } else {
            playSoundByType(c, target);
        }
    }

    function playSoundByType(c, target) {
        if (target.classList.contains('btn-star') || target.classList.contains('badge-star')) {
            playStarChime(c);
        } else if (target.classList.contains('btn-download-compact') || target.closest('#detail-action-container .btn-primary') || target.classList.contains('btn-primary')) {
            const txt = (target.innerText || '').toLowerCase();
            if (target.classList.contains('btn-download-compact') || txt.includes('unduh') || txt.includes('download')) {
                playDownloadPop(c);
            } else {
                playMcClick(c);
            }
        } else if (target.classList.contains('settings-accordion-header') || target.classList.contains('theme-card') || target.classList.contains('lang-card')) {
            playToggleTick(c);
        } else if (target.classList.contains('detail-close-btn') || target.classList.contains('btn-danger') || target.classList.contains('danger-menu')) {
            playBackPop(c);
        } else {
            playMcClick(c);
        }
    }

    // 1. Classic Minecraft PE UI Button Click (instant crisp transient)
    function playMcClick(c) {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(1020, now);
        osc.frequency.exponentialRampToValueAtTime(430, now + 0.028);

        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);

        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.032);
    }

    // 2. Star Vote Sound (Minecraft XP Orb chime)
    function playStarChime(c) {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(1318.5, now + 0.04);

        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);

        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.15);
    }

    // 3. Download Action Sound (MC Item Pop)
    function playDownloadPop(c) {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(350, now);
        osc.frequency.exponentialRampToValueAtTime(940, now + 0.065);

        gain.gain.setValueAtTime(0.16, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.072);

        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.075);
    }

    // 4. Toggle / Accordion / Switch Sound (Crisp mechanical tick)
    function playToggleTick(c) {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(640, now);
        osc.frequency.exponentialRampToValueAtTime(1120, now + 0.022);

        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.025);

        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.028);
    }

    // 5. Back / Close / Cancel Sound (Soft low pop)
    function playBackPop(c) {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(480, now);
        osc.frequency.exponentialRampToValueAtTime(220, now + 0.04);

        gain.gain.setValueAtTime(0.13, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);

        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.048);
    }

    return {
        mc: () => { const c = getCtx(); if (c) playMcClick(c); },
        star: () => { const c = getCtx(); if (c) playStarChime(c); },
        download: () => { const c = getCtx(); if (c) playDownloadPop(c); },
        toggle: () => { const c = getCtx(); if (c) playToggleTick(c); },
        back: () => { const c = getCtx(); if (c) playBackPop(c); },
        setEnabled: (v) => { enabled = !!v; localStorage.setItem('sfx_enabled', enabled ? 'true' : 'false'); },
        isEnabled: () => enabled
    };
})();
window.SoundFX = SoundFX;


// ==========================================================
// ARTIKEL & BERITA KOMUNITAS MCPE (0.14.3 - 0.15.10)
// ==========================================================
let customArticleCovers = JSON.parse(localStorage.getItem('stecy_article_covers') || '{}');

const mcpeArticlesData = [
  {
    id: "art_blocklauncher",
    title: "Apa itu BlockLauncher? Sejarah, Pembuat & Fungsinya",
    cover: "assets/articles/cover_blocklauncher.jpg",
    badge: "Launcher & ModPE",
    summary: "Mod loader klasik buatan Zhuowei Zhang untuk menjalankan skrip ModPE (.js), patch, dan texture pack di MCPE 0.14.3-0.15.10.",
    sourceLabel: "GitHub zhuowei/MCPELauncher",
    sourceUrl: "https://github.com/zhuowei/MCPELauncher",
    paragraphs: [
      "BlockLauncher adalah aplikasi mod loader pihak ketiga legendaris untuk Minecraft Pocket Edition (MCPE) di Android, termasuk versi klasik 0.14.3 dan 0.15.10.",
      "Dikembangkan oleh Zhuowei Zhang (kode sumber terbuka tersedia di repositori zhuowei/MCPELauncher), aplikasi ini memuat skrip ModPE (.js), patch biner, skin, serta texture pack tanpa perlu memodifikasi APK secara manual.",
      "Di komunitas MCPE lawas, BlockLauncher menjadi fondasi utama eksperimen mod skrip ringan dan kustomisasi antarmuka sebelum sistem add-on modern berkembang."
    ]
  },
  {
    id: "art_toolbox",
    title: "Toolbox for Minecraft PE: Fungsi & Peran di Komunitas",
    cover: "assets/articles/cover_toolbox.jpg",
    badge: "Utilitas MCPE",
    summary: "Aplikasi utilitas in-game di Android untuk MCPE 0.14.3-0.15.10 yang mempermudah pengujian fitur, navigasi dunia, dan mod.",
    sourceLabel: "Komunitas Modding MCPE 0.14.3 - 0.15.10",
    sourceUrl: "https://github.com/zhuowei/MCPELauncher",
    paragraphs: [
      "Toolbox for Minecraft PE banyak digunakan oleh pemain dan modder MCPE versi 0.14.3 hingga 0.15.10 sebagai menu utilitas praktis saat bermain di Android.",
      "Berbeda dari BlockLauncher yang berfokus pada mod loader skrip ModPE klasik, Toolbox menonjolkan panel utilitas cepat in-game untuk pengaturan item, navigasi dunia, dan pengujian fitur.",
      "Dalam komunitas MCPE lawas, Toolbox sering dimanfaatkan untuk menguji mod secara cepat, mempermudah eksplorasi, serta meracik modpack."
    ]
  },
  {
    id: "art_creators",
    title: "Kreator & Modder Aktif di Komunitas MCPE / Craftsman Klasik",
    cover: "assets/articles/cover_creators.jpg",
    badge: "Kreator & Modder",
    summary: "Profil kreator & modder aktif MCPE 0.14.3-0.15.10 & Craftsman: npc113, Bananagaming, stecymc, dika_mc0, dan Manuel Jr Navarro.",
    sourceLabel: "Kanal YouTube Resmi Kreator",
    sourceUrl: "https://www.youtube.com/@NPC113",
    creators: [
      {
        name: "npc113",
        handle: "@NPC113",
        meta: "1,06 rb subscriber • 44 video",
        avatar: "assets/articles/avatar_npc.png",
        desc: "Modder yang berfokus memodifikasi MCPE 0.14.3 dengan menambahkan berbagai fitur baru (animasi, mekanik, dan peningkatan client).",
        url: "https://www.youtube.com/@NPC113"
      },
      {
        name: "Bananagaming",
        handle: "@Bananamcpe",
        meta: "29,9 rb subscriber • 198 video",
        avatar: "assets/articles/avatar_banana.png",
        desc: "Kreator dan modder MCPE 0.14.x - 0.15.10 yang membagikan mod skrip/addon, showcase modpack, serta tutorial untuk MCPE dan Craftsman.",
        url: "https://www.youtube.com/@Bananamcpe"
      },
      {
        name: "stecymc",
        handle: "@stecymc",
        meta: "3,14 rb subscriber • 64 video",
        avatar: "assets/articles/avatar_stecy.png",
        desc: "Kreator konten, modder launcher/client, serta pengembang hub komunitas StecyMaster untuk MCPE 0.14.3-0.15.10 dan Craftsman.",
        url: "https://www.youtube.com/@stecymc"
      },
      {
        name: "dika_mc0",
        handle: "@dika_mc0",
        meta: "807 subscriber • 148 video",
        avatar: "assets/articles/avatar_dika.png",
        desc: "Kreator konten MCPE dan Craftsman yang membagikan video showcase mod, tekstur, mabar server, dan gameplay komunitas.",
        url: "https://www.youtube.com/@dika_mc0"
      },
      {
        name: "Manuel Jr Navarro",
        handle: "@ManuelJrNavarro",
        meta: "1,81 rb subscriber • 71 video",
        avatar: "assets/articles/avatar_manuel.png",
        desc: "Kreator konten MCPE klasik yang membagikan video review mod, map, tekstur, dan eksperimen gameplay Pocket Edition.",
        url: "https://www.youtube.com/@ManuelJrNavarro"
      }
    ],
    paragraphs: [
      "Komunitas penggemar MCPE versi 0.14.3 - 0.15.10 dan Craftsman tetap hidup berkat para modder dan kreator yang terus menghadirkan fitur baru, modpack, serta tutorial.",
      "Berikut daftar kreator & modder beserta fokus karya mereka dan tautan kanal YouTube resminya:"
    ]
  },
  {
    id: "art_why_active",
    title: "Mengapa Komunitas MCPE Versi Lama Masih Tetap Aktif Hingga Saat Ini?",
    cover: "assets/articles/cover_community_active.jpg",
    badge: "Opini & Komunitas",
    summary: "Ringan di semua HP Android, bebas modifikasi native/ModPE, dukungan server PocketMine klasik, dan daya tarik nostalgia.",
    sourceLabel: "Komunitas MCPE 0.14.3 - 0.15.10 & Craftsman",
    sourceUrl: "https://stecy-master.web.id/",
    paragraphs: [
      "Meskipun Minecraft Bedrock terus mendapatkan pembaruan besar, versi klasik seperti MCPE 0.14.3 dan 0.15.10 (beserta ekosistem Craftsman) tetap memiliki basis pemain dan modder yang aktif hingga sekarang.",
      "1. Sangat Ringan & Ramah Perangkat: Ukuran aplikasi yang kecil dan kebutuhan RAM yang rendah membuat MCPE versi lawas berjalan mulus di hampir semua smartphone Android tanpa lag.",
      "2. Kebebasan Modding & Native Hooking: Arsitektur MCPE 0.14.3 - 0.15.10 memungkinkan modder berkreasi bebas menggunakan skrip ModPE (.js), custom launcher, hingga modifikasi native C++/Substrate untuk menambahkan fitur baru seperti animasi dan HUD kustom.",
      "3. Ekosistem Server & Mabar Lokal/Online: Dukungan software server klasik seperti PocketMine-MP serta kemudahan mabar membuat komunitas server mini-game dan survival tetap hidup.",
      "4. Faktor Nostalgia & Komunitas Kreatif: Banyak pemain tumbuh bersama era MCPE klasik dan terus menjaga atmosfernya melalui berbagi tekstur, map, modpack, dan server komunitas."
    ]
  }
];

function getArticleCover(art) {
  return (customArticleCovers && customArticleCovers[art.id]) ? customArticleCovers[art.id] : art.cover;
}

window.openEditArticleCover = (articleId, event) => {
  if (event) event.stopPropagation();
  const art = mcpeArticlesData.find(a => a.id === articleId);
  if (!art) return;
  document.getElementById('edit-article-id').value = articleId;
  const lbl = document.getElementById('edit-article-title-label');
  if (lbl) lbl.innerText = art.title;
  const inp = document.getElementById('edit-article-cover-url');
  if (inp) inp.value = getArticleCover(art);
  window.openDialog('dialog-edit-article-cover');
};

function applyLocalFileToArticleCover(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const inp = document.getElementById('edit-article-cover-url');
    if (inp) inp.value = ev.target.result;
  };
  reader.readAsDataURL(file);
}

window.handleArticleCoverFileSelect = (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) applyLocalFileToArticleCover(f);
  e.target.value = '';
};

window.handleArticleCoverDrop = (e) => {
  e.preventDefault();
  if (e.currentTarget) e.currentTarget.style.borderColor = 'var(--border-color)';
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) applyLocalFileToArticleCover(f);
};

window.saveArticleCoverEdit = async () => {
  const artId = document.getElementById('edit-article-id').value;
  const newUrl = (document.getElementById('edit-article-cover-url')?.value || '').trim();
  if (!artId || !newUrl) {
    window.showModalAlert("Masukkan URL gambar atau pilih file terlebih dahulu.");
    return;
  }
  customArticleCovers[artId] = newUrl;
  localStorage.setItem('stecy_article_covers', JSON.stringify(customArticleCovers));
  try {
    if (isAdmin && adminModeActive) {
      await set(ref(db, `article_covers/${artId}`), newUrl);
    }
  } catch (e) {}
  window.closeDialog('dialog-edit-article-cover');
  renderItemsToUI();
  window.showModalAlert("Gambar sampul artikel berhasil diperbarui!");
};

let dynamicArticlesList = [];
let adminArticleCoverFileObj = null;
let editingArticleId = null;

async function reloadArticles() {
  articlesLoadedOnce = false;
  dynamicArticlesList = [];
  await loadArticlesAndCoversOnce().catch(() => {});
  renderAdminArticlesManageList();
}

function latestApkRelease() {
  return dynamicArticlesList.filter(a => a.apk?.url).sort((a, b) => b.apk.code - a.apk.code)[0] || null;
}

function fillArticleForm(art) {
  const put = (id, value) => { const el = document.getElementById(id); if (el) el.value = value ?? ''; };
  put('art-upload-title', art?.title); put('art-upload-desc', art?.description); put('art-upload-source', art?.source);
  put('art-apk-version', art?.apk?.version); put('art-apk-code', art?.apk?.code); put('art-apk-url', art?.apk?.url);
  const isApk = document.getElementById('art-is-apk'); if (isApk) isApk.checked = !!art?.apk;
  const force = document.getElementById('art-apk-force'); if (force) force.checked = !!art?.apk?.force;
  document.getElementById('art-apk-fields')?.classList.toggle('hidden', !art?.apk);
  const img = document.getElementById('art-upload-img-preview');
  if (img) { img.src = art?.coverImageUrl || ''; img.style.display = art?.coverImageUrl ? 'block' : 'none'; }
  const btn = document.getElementById('btn-submit-admin-article');
  if (btn) btn.innerText = art ? 'Simpan Perubahan' : 'Publikasikan Artikel';
}

function resetArticleForm() {
  editingArticleId = null;
  adminArticleCoverFileObj = null;
  fillArticleForm(null);
}

window.editAdminArticle = (articleId) => {
  const art = dynamicArticlesList.find(a => a.id === articleId);
  if (!art || !isAdmin || !adminModeActive) return;
  editingArticleId = articleId;
  adminArticleCoverFileObj = null;
  if (document.getElementById('admin-article-composer')?.classList.contains('hidden')) window.toggleAdminArticleComposer();
  fillArticleForm(art);
  document.getElementById('admin-article-composer')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
};

window.openApkRelease = async () => {
  await loadArticlesAndCoversOnce().catch(() => {});
  const art = latestApkRelease();
  if (art) window.openArticleReader(art.id);
  else window.showModalAlert(t('File aplikasi belum tersedia.', 'The app file is not available yet.'));
};

function applyAdminArticleCoverFile(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    window.showModalAlert('Pilih file gambar yang valid (JPG, PNG, WEBP).');
    return;
  }
  if (file.size > 6 * 1024 * 1024) {
    window.showModalAlert('Ukuran gambar maksimal 6MB.');
    return;
  }
  adminArticleCoverFileObj = file;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const prevImg = document.getElementById('art-upload-img-preview');
    const ph = document.getElementById('art-upload-img-placeholder');
    if (prevImg) {
      prevImg.src = ev.target.result;
      prevImg.style.display = 'block';
    }
    if (ph) {
      ph.innerHTML = `<strong style="color:var(--success);">✓ Gambar dipilih:</strong> ${escapeHtml(file.name)}`;
    }
  };
  reader.readAsDataURL(file);
}

window.handleAdminArticleCoverSelect = (e) => {
  const f = e.target && e.target.files && e.target.files[0];
  if (f) applyAdminArticleCoverFile(f);
  if (e && e.target) e.target.value = '';
};

window.handleAdminArticleCoverDrop = (e) => {
  e.preventDefault();
  if (e.currentTarget) e.currentTarget.style.borderColor = 'var(--border-color)';
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) applyAdminArticleCoverFile(f);
};

window.submitAdminArticle = async () => {
  if (!currentUser || !isAdmin || !adminModeActive) {
    window.showModalAlert('Akses ditolak: fitur ini khusus untuk Admin / Dev.');
    return;
  }
  if (!allowClientAction('submit_admin_article', 1500)) return;

  const title = sanitizePlainText(document.getElementById('art-upload-title')?.value || '', 160);
  const description = (document.getElementById('art-upload-desc')?.value || '')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .trim()
    .slice(0, 12000);
  const source = sanitizePlainText(document.getElementById('art-upload-source')?.value || '', 300);

  let apk = null;
  if (document.getElementById('art-is-apk')?.checked) {
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    apk = { version: val('art-apk-version').slice(0, 20), code: Math.floor(Number(val('art-apk-code')) || 0), url: val('art-apk-url').slice(0, 500), force: !!document.getElementById('art-apk-force')?.checked };
    if (!apk.version) return window.showModalAlert('Isi versi APK, contoh 3.4.6');
    if (apk.code < 1) return window.showModalAlert('Isi versionCode APK (angka di app/build.gradle).');
    if (!/^https:\/\/\S+\.apk(\/file)?(\?\S*)?$/i.test(apk.url)) return window.showModalAlert('Link APK harus link file .apk, contoh https://files.catbox.moe/abc123.apk atau link file MediaFire yang nama filenya .apk');
  }
  const editing = editingArticleId ? dynamicArticlesList.find(a => a.id === editingArticleId) : null;

  if (!adminArticleCoverFileObj && !editing) {
    window.showModalAlert('Gambar Preview wajib diunggah!');
    return;
  }
  if (!title) {
    window.showModalAlert('Judul Artikel wajib diisi!');
    return;
  }
  if (!description) {
    window.showModalAlert('Deskripsi / Isi Artikel wajib diisi!');
    return;
  }

  const btn = document.getElementById('btn-submit-admin-article');
  const origTxt = btn ? btn.innerText : 'Publikasikan Artikel';
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Mengupload Gambar... 0%';
  }

  try {
    const coverImageUrl = !adminArticleCoverFileObj ? editing.coverImageUrl : await uploadBinaryToFirebaseStorage(
      adminArticleCoverFileObj,
      'previews',
      adminArticleCoverFileObj.name || 'article_cover.jpg',
      (pct) => {
        if (btn) btn.innerText = `Mengupload Gambar... ${pct}%`;
      }
    );

    if (btn) btn.innerText = 'Menyimpan Artikel...';

    const payload = {
      title: title,
      description: description,
      coverImageUrl: coverImageUrl,
      source: source || '',
      authorUid: currentUser.uid,
      authorName: currentUsername || 'Admin',
      createdAt: serverTimestamp()
    };
    if (apk) payload.apk = apk;

    if (editing) await set(ref(db, `articles/${editing.id}`), { ...payload, authorUid: editing.authorUid || currentUser.uid, authorName: editing.authorName });
    else await push(ref(db, 'articles'), payload);

    // Reset form
    resetArticleForm();
    await reloadArticles();
    adminArticleCoverFileObj = null;
    const tEl = document.getElementById('art-upload-title'); if (tEl) tEl.value = '';
    const dEl = document.getElementById('art-upload-desc'); if (dEl) dEl.value = '';
    const sEl = document.getElementById('art-upload-source'); if (sEl) sEl.value = '';
    const pImg = document.getElementById('art-upload-img-preview');
    const ph = document.getElementById('art-upload-img-placeholder');
    if (pImg) { pImg.src = ''; pImg.style.display = 'none'; }
    if (ph) ph.innerHTML = '<strong style="color:var(--primary);">Ketuk untuk pilih gambar</strong> atau drop gambar di sini (JPG/PNG/WEBP)';

    window.showModalAlert(editing ? 'Perubahan disimpan.' : 'Artikel berhasil dipublikasikan!');
  } catch (err) {
    window.showModalAlert('Gagal mempublikasikan artikel: ' + (err && err.message ? err.message : 'Terjadi kesalahan'));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = origTxt;
    }
  }
};

window.deleteAdminArticle = (articleId, title, event) => {
  if (event) event.stopPropagation();
  if (!isAdmin || !adminModeActive) return;
  window.showModalConfirm(`Hapus artikel "${title}"?`, async () => {
    try {
      await remove(ref(db, `articles/${articleId}`));
      if (editingArticleId === articleId) resetArticleForm();
      await reloadArticles();
      window.showModalAlert('Artikel berhasil dihapus.');
    } catch (e) {
      window.showModalAlert('Gagal menghapus artikel: ' + e.message);
    }
  });
};

let currentArticleId = null;
let currentArticleCommentRef = null;

function renderSafeArticleProse(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { html += '</ul>'; inUl = false; }
    if (inOl) { html += '</ol>'; inOl = false; }
  };

  const linkifySafe = (escapedStr) => {
    return escapedStr.replace(/(https?:\/\/[^\s<>"'()]+)/gi, (m) => {
      return `<a href="${m}" target="_blank" rel="noopener noreferrer">${m}</a>`;
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeLists();
      continue;
    }
    if (line.startsWith('### ')) {
      closeLists();
      html += `<h3>${linkifySafe(escapeHtml(line.slice(4)))}</h3>`;
    } else if (line.startsWith('## ')) {
      closeLists();
      html += `<h2>${linkifySafe(escapeHtml(line.slice(3)))}</h2>`;
    } else if (line.startsWith('> ')) {
      closeLists();
      html += `<blockquote>${linkifySafe(escapeHtml(line.slice(2)))}</blockquote>`;
    } else if (/^[-*]\s+/.test(line)) {
      if (inOl) { html += '</ol>'; inOl = false; }
      if (!inUl) { html += '<ul>'; inUl = true; }
      html += `<li>${linkifySafe(escapeHtml(line.replace(/^[-*]\s+/, '')))}</li>`;
    } else if (/^\d+\.\s+/.test(line)) {
      const olMatch = line.match(/^(\d+)\.\s+(.*)$/);
      const itemNum = olMatch ? Math.max(1, parseInt(olMatch[1], 10)) : 1;
      const itemText = olMatch ? olMatch[2] : line.replace(/^\d+\.\s+/, '');
      if (inUl) { html += '</ul>'; inUl = false; }
      if (!inOl) { html += `<ol start="${itemNum}">`; inOl = true; }
      html += `<li value="${itemNum}">${linkifySafe(escapeHtml(itemText))}</li>`;
    } else {
      closeLists();
      html += `<p>${linkifySafe(escapeHtml(line))}</p>`;
    }
  }
  closeLists();
  return html;
}

// ---------- Kartu kreator tambahan + sumber (dikelola admin) ----------
let creatorExtra = { cards: {}, source: null };
let creatorExtraPromise = null;
const isHttpUrl = (u) => /^https?:\/\/\S+$/i.test(String(u || ''));
const creatorAvatar = (u) => (isHttpUrl(u) || /^(\/media\/|assets\/|data:image\/)/.test(String(u || '')) ? u : '');

function loadCreatorExtras(force) {
  if (!creatorExtraPromise || force) {
    creatorExtraPromise = Promise.all([get(ref(db, 'config/creatorCards')), get(ref(db, 'config/creatorSource'))])
      .then(([c, s]) => { creatorExtra = { cards: c.val() || {}, source: s.val() || null }; })
      .catch(() => { creatorExtraPromise = null; });
  }
  return creatorExtraPromise;
}

function allCreators(art) {
  const extra = Object.entries(creatorExtra.cards)
    .filter(([, c]) => c && c.name)
    .sort((x, y) => (x[1].createdAt || 0) - (y[1].createdAt || 0))
    .map(([id, c]) => ({ ...c, id, handle: (String(c.url || '').match(/@[\w.-]+/) || [''])[0] }));
  return [...(art.creators || []), ...extra];
}

function setArticleSource(art) {
  const link = document.getElementById('article-reader-source-link');
  if (!link) return;
  const custom = art.creators && creatorExtra.source;
  const label = custom ? custom.label : art.sourceLabel;
  const url = custom ? custom.url : art.sourceUrl;
  if (isHttpUrl(url)) { link.href = url; link.style.pointerEvents = 'auto'; } else { link.removeAttribute('href'); link.style.pointerEvents = 'none'; }
  link.textContent = url ? `${label || 'Sumber'} (${url})` : (label || '');
}

function renderCreatorCards(art) {
  const box = document.getElementById('article-creators');
  if (!box) return;
  const manage = isAdmin && adminModeActive;
  const small = 'width:auto; padding:4px 10px; font-size:11px;';
  box.innerHTML = `<div style="display:flex; flex-direction:column; gap:10px; margin-top:14px;">${allCreators(art).map(cr => `
    <div style="display:flex; align-items:center; gap:12px; padding:10px 12px; border-radius:6px; background:var(--elevated); border:var(--panel-border-sm);">
      ${creatorAvatar(cr.avatar) ? `<img src="${escapeHtml(cr.avatar)}" alt="" style="width:48px; height:48px; border-radius:50%; object-fit:cover; flex-shrink:0; border:2px solid var(--primary); background:#111;">` : `<span style="width:48px; height:48px; border-radius:50%; flex-shrink:0; border:2px solid var(--primary); background:#111; color:#fff; display:flex; align-items:center; justify-content:center; font-weight:700;">${escapeHtml(String(cr.name).charAt(0).toUpperCase())}</span>`}
      <div style="flex:1; min-width:0; overflow-wrap:anywhere;">
        <div style="font-weight:700; font-size:14px; color:var(--text-main);">${escapeHtml(cr.name)}${cr.handle ? ` <span style="font-size:11px; color:var(--text-muted); font-weight:500;">(${escapeHtml(cr.handle)})</span>` : ''}</div>
        ${cr.meta ? `<div style="font-size:11px; color:var(--primary); font-weight:600; margin-bottom:2px;">${escapeHtml(cr.meta)}</div>` : ''}
        <div style="font-size:12.5px; color:var(--text-muted); line-height:1.4; margin-bottom:6px;">${escapeHtml(cr.desc || '')}</div>
        ${isHttpUrl(cr.url) ? `<a href="${escapeHtml(cr.url)}" target="_blank" rel="noopener noreferrer" style="font-size:11.5px;">Kunjungi Channel YouTube →</a>` : ''}
        ${manage && cr.id ? `<div style="display:flex; gap:8px; margin-top:8px;"><button type="button" class="btn btn-secondary" style="${small}" data-edit="${escapeHtml(cr.id)}">Edit</button><button type="button" class="btn btn-danger" style="${small}" data-del="${escapeHtml(cr.id)}">Hapus</button></div>` : ''}
      </div>
    </div>`).join('')}</div>
    ${manage ? `<div style="display:flex; gap:8px; margin-top:10px;"><button type="button" class="btn btn-primary" style="flex:1;" data-add>Tambah Channel</button><button type="button" class="btn btn-secondary" style="flex:1;" data-source>Ganti Sumber</button></div>` : ''}`;

  const redraw = () => { renderCreatorCards(art); setArticleSource(art); };
  box.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.del) {
      const id = b.dataset.del;
      window.showModalConfirm('Hapus kartu channel ini?', async () => {
        try { await remove(ref(db, `config/creatorCards/${id}`)); delete creatorExtra.cards[id]; redraw(); window.showToast('Channel dihapus.', 'success'); }
        catch { window.showToast('Gagal menghapus channel.', 'error'); }
      });
    } else if (b.dataset.edit || 'add' in b.dataset) openCreatorForm(b.dataset.edit || '', redraw);
    else if ('source' in b.dataset) openSourceForm(art, redraw);
  };
}

function creatorSheet(title, fields, onSave) {
  const wrap = document.createElement('div');
  wrap.className = 'creator-overlay';
  wrap.innerHTML = `<form novalidate style="width:100%; max-width:380px; margin:auto; flex-shrink:0; background:var(--surface); border:var(--panel-border); border-radius:10px; padding:16px; display:flex; flex-direction:column; gap:10px;">
    <div style="font-weight:800; font-size:15px; color:var(--text-main);">${title}</div>
    ${fields.map(f => `<label style="display:flex; flex-direction:column; gap:4px; font-size:12px; font-weight:700; color:var(--text-main);">${f.label}
      ${f.type === 'textarea'
        ? `<textarea name="${f.name}" rows="3" maxlength="${f.max}" class="form-control" style="width:100%;">${escapeHtml(f.value || '')}</textarea>`
        : `<input name="${f.name}" type="${f.type || 'text'}" ${f.type === 'file' ? 'accept="image/*"' : `maxlength="${f.max}" value="${escapeHtml(f.value || '')}"`} class="form-control" style="width:100%;">`}</label>`).join('')}
    <div style="display:flex; gap:8px;"><button type="button" class="btn btn-secondary" style="flex:1;" data-cancel>Batal</button><button type="submit" class="btn btn-primary" style="flex:1;">Simpan</button></div>
  </form>`;
  const form = wrap.querySelector('form');
  const close = () => { if (!wrap.isConnected) return; wrap.remove(); ScrollLock.unlock('creator'); };
  wrap.querySelector('[data-cancel]').onclick = close;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const save = form.querySelector('[type="submit"]');
    save.disabled = true;
    try { if (await onSave(form.elements) !== false) close(); }
    catch (err) { console.error(err); window.showToast('Gagal menyimpan. Coba lagi.', 'error'); }
    save.disabled = false;
  };
  document.body.append(wrap);
  ScrollLock.lock('creator');
}

// Foto profil dikecilkan dulu supaya hemat penyimpanan
async function shrinkAvatar(file) {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.min(256, side);
  canvas.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

function openCreatorForm(id, done) {
  const old = creatorExtra.cards[id] || {};
  creatorSheet(id ? 'Edit Channel' : 'Tambah Channel', [
    { name: 'name', label: 'Nama', max: 60, value: old.name },
    { name: 'photo', label: id ? 'Foto profil (kosongkan jika tidak diganti)' : 'Foto profil', type: 'file' },
    { name: 'desc', label: 'Deskripsi', type: 'textarea', max: 300, value: old.desc },
    { name: 'url', label: 'Link profil channel', max: 300, value: old.url }
  ], async (f) => {
    const name = f.name.value.trim(), url = f.url.value.trim(), file = f.photo.files[0];
    if (!name || !isHttpUrl(url)) { window.showToast('Isi nama dan link yang diawali https://', 'error'); return false; }
    let avatar = old.avatar || '';
    if (file) avatar = await shrinkAvatar(file);
    const key = id || 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await set(ref(db, `config/creatorCards/${key}`), { name, avatar, desc: f.desc.value.trim(), url, createdAt: old.createdAt || Date.now() });
    await loadCreatorExtras(true);
    done();
    window.showToast('Channel disimpan.', 'success');
  });
}

function openSourceForm(art, done) {
  const cur = creatorExtra.source || { label: art.sourceLabel, url: art.sourceUrl };
  creatorSheet('Ganti Sumber', [
    { name: 'label', label: 'Nama sumber', max: 80, value: cur.label },
    { name: 'url', label: 'Link sumber', max: 300, value: cur.url }
  ], async (f) => {
    const label = f.label.value.trim(), url = f.url.value.trim();
    if (!label || !isHttpUrl(url)) { window.showToast('Isi nama sumber dan link yang diawali https://', 'error'); return false; }
    await set(ref(db, 'config/creatorSource'), { label, url });
    creatorExtra.source = { label, url };
    done();
    window.showToast('Sumber diperbarui.', 'success');
  });
}

window.openArticleReader = (articleId) => {
  const allArticles = [...dynamicArticlesList, ...mcpeArticlesData];
  const art = allArticles.find(a => a.id === articleId);
  if (!art) return;
  currentArticleId = articleId;

  const modal = document.getElementById('screen-article-container');
  const imgEl = document.getElementById('article-reader-img');
  const titleEl = document.getElementById('article-reader-title');
  const metaEl = document.getElementById('article-reader-meta');
  const bodyEl = document.getElementById('article-reader-body');
  const srcWrap = document.getElementById('article-reader-source-wrap');
  const srcLink = document.getElementById('article-reader-source-link');

  if (imgEl) imgEl.src = art.isDynamic ? art.coverImageUrl : getArticleCover(art);
  if (titleEl) titleEl.textContent = art.title || '';

  const rawBodyText = art.isDynamic
    ? String(art.description || '')
    : (art.paragraphs || []).join('\n\n');
  const wordCount = rawBodyText.trim().split(/\s+/).filter(Boolean).length;
  const readMins = Math.max(1, Math.round(wordCount / 180));

  const dateText = art.createdAt ? formatShortDateOnly(art.createdAt) : 'Arsip Komunitas';

  if (metaEl) {
    metaEl.innerHTML = `
      <span class="article-meta-item">${escapeHtml(dateText)}</span>
      <span class="article-meta-item">&bull; ${readMins} menit baca</span>
    `;
  }

  let bodyHtml = renderSafeArticleProse(rawBodyText);
  if (art.apk?.url) {
    const inApk = /StecyMasterApp/.test(navigator.userAgent);
    bodyHtml = `<div class="apk-card">
      <div><b>StecyMaster ${escapeHtml(art.apk.version || '')}</b><small>${t('Aplikasi Android', 'Android app')}</small></div>
      ${inApk
        ? `<p>${t('Kalau ada versi baru, aplikasi menampilkan pop up update sendiri.', 'The app shows its own update pop up when a new version is out.')}</p>`
        : `<a class="btn btn-primary" href="/api/app/apk?v=${Number(art.apk.code) || 0}" rel="noopener" download="StecyMaster-${escapeHtml(art.apk.version || '')}.apk">${t('Download APK', 'Download APK')}</a>`}
    </div>` + bodyHtml;
  }

  if (art.creators) bodyHtml += `<div id="article-creators"></div>`;

  if (bodyEl) bodyEl.innerHTML = bodyHtml;
  if (art.creators) { renderCreatorCards(art); loadCreatorExtras().then(() => { if (currentArticleId === art.id) { renderCreatorCards(art); setArticleSource(art); } }); }

  if (srcWrap && srcLink) {
    if (art.isDynamic) {
      const srcVal = (art.source || '').trim();
      if (srcVal) {
        srcWrap.style.display = 'block';
        if (/^https?:\/\//i.test(srcVal)) {
          srcLink.href = srcVal;
          srcLink.style.pointerEvents = 'auto';
          srcLink.textContent = srcVal;
        } else {
          srcLink.removeAttribute('href');
          srcLink.style.pointerEvents = 'none';
          srcLink.textContent = srcVal;
        }
      } else {
        srcWrap.style.display = 'none';
      }
    } else if (art.sourceUrl) {
      srcWrap.style.display = 'block';
      setArticleSource(art);
    } else {
      srcWrap.style.display = 'none';
    }
  }

  // Komentar Artikel
  const artFormWrap = document.getElementById('article-comment-form-wrap');
  const artLoginPrompt = document.getElementById('article-comment-login-prompt');
  if (currentUser) {
    if (artFormWrap) artFormWrap.classList.remove('hidden');
    if (artLoginPrompt) artLoginPrompt.classList.add('hidden');
  } else {
    if (artFormWrap) artFormWrap.classList.add('hidden');
    if (artLoginPrompt) artLoginPrompt.classList.remove('hidden');
  }
  loadArticleComments(articleId);

  if (modal) {
    if (activeScreenId !== 'screen-article-container') {
      articleReturnScreenId = activeScreenId || 'screen-home';
      articleReturnScrollY = window.scrollY || 0;
    }
    window.switchScreen('screen-article-container');
    window.scrollTo(0, 0);
    updateCommentInputMaxLength();
  }
};

let articleReturnScreenId = 'screen-home';
let articleReturnScrollY = 0;

window.closeArticleReader = () => {
  if (currentArticleCommentRef) {
    try { off(currentArticleCommentRef); } catch {}
    currentArticleCommentRef = null;
  }
  currentArticleId = null;
  window.cancelArticleReplyComment();
  const targetScreen = articleReturnScreenId || 'screen-home';
  const targetY = articleReturnScrollY || 0;
  window.switchScreen(targetScreen);
  requestAnimationFrame(() => window.scrollTo(0, targetY));
};

// Bagikan link: pakai menu bagikan HP, kalau tidak ada link disalin
async function shareLink(title, path) {
  const url = window.location.origin + path;
  if (window.AndroidBridge?.share) return window.AndroidBridge.share(title, url);
  if (navigator.share) {
    try { await navigator.share({ title, url }); return; }
    catch (e) { if (e?.name === 'AbortError') return; }
  }
  window.copyText(url);
}
window.shareItem = (id) => {
  const item = globalAllItems.find(i => String(i.id) === String(id));
  const path = String(id).startsWith('git_') ? '/?item=' : '/i/';
  return shareLink(item?.title || 'StecyMaster', path + encodeURIComponent(id));
};
window.shareCurrentItem = () => { if (currentDetailItemId) window.shareItem(currentDetailItemId); };
window.shareCurrentArticle = () => shareLink(document.getElementById('article-reader-title')?.textContent || 'Artikel StecyMaster', '/a/' + encodeURIComponent(currentArticleId || ''));

function loadArticleComments(articleId) {
  const listEl = document.getElementById('article-comments-list');
  if (!listEl) return;
  listEl.innerHTML = '<div class="sk-rows" aria-label="Memuat"><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div></div>';
  if (currentArticleCommentRef) {
    try { off(currentArticleCommentRef); } catch {}
  }
  const commentNode = 'article_' + String(articleId).replace(/[^a-zA-Z0-9_-]/g, '');
  currentArticleCommentRef = ref(db, `comments/${commentNode}`);
  onValue(currentArticleCommentRef, async (snap) => {
    const items = [];
    if (snap.exists()) {
      snap.forEach(c => {
        const v = c.val();
        if (v && typeof v === 'object') items.push({ id: c.key, ...v });
      });
    }
    await renderFlatCommentsInto(listEl, commentNode, items, true);
  });
}

window.postArticleComment = async () => {
  if (commentSending) return;
  if (!currentUser || !currentArticleId) return;
  const inputEl = document.getElementById('article-comment-input');
  if (!inputEl) return;
  const txt = sanitizePlainText(inputEl.value || '', getActiveCommentMaxLen());
  if (!txt) return;
  const now = Date.now();
  if (now - lastCommentTime < 8000) {
    window.showModalAlert('Tunggu beberapa detik sebelum berkomentar lagi.');
    return;
  }
  const commentNode = 'article_' + String(currentArticleId).replace(/[^a-zA-Z0-9_-]/g, '');
  const repSnap = activeArticleReplyTarget ? { ...activeArticleReplyTarget } : null;
  lockCommentSend(true);
  inputEl.value = '';
  inputEl.style.height = '';
  try {
    const payload = {
      uid: currentUser.uid,
      username: currentUsername || 'User',
      text: txt,
      createdAt: serverTimestamp(),
      parentId: repSnap ? repSnap.parentId : null
    };
    if (repSnap) {
      payload.replyToCommentId = repSnap.replyToCommentId || repSnap.parentId;
      payload.replyToUsername = repSnap.replyToUsername || '';
      expandedReplyRoots.add(repSnap.parentId);
    }
    const newRef = await push(ref(db, `comments/${commentNode}`), payload);
    lastCommentTime = now;
    window.updateCommentCounter('article-comment-input', 'article-comment-counter');
    window.cancelArticleReplyComment();
    if (newRef && newRef.key) setTimeout(() => window.scrollToAndHighlightComment(newRef.key), 250);
  } catch (e) {
    if (!inputEl.value) inputEl.value = txt;
    window.showModalAlert(muteMessage(e) || 'Gagal mengirim komentar artikel.');
  } finally {
    lockCommentSend(false);
  }
};

function renderArticlesTab(container) {
  container.classList.remove('grid-mode');
  container.classList.add('articles-grid-layout');
  let list = [...dynamicArticlesList, ...mcpeArticlesData];
  if (currentSearchQuery && currentSearchQuery.trim() !== '') {
    const q = currentSearchQuery.trim().toLowerCase();
    list = list.filter(a =>
      (a.title || '').toLowerCase().includes(q) ||
      (a.summary || a.description || '').toLowerCase().includes(q)
    );
  }
  if (list.length === 0) {
    container.innerHTML = `<p style="grid-column:1/-1; text-align:center; color: var(--text-muted); padding:20px;">Artikel tidak ditemukan.</p>`;
    return;
  }
  let html = '';
  list.forEach(art => {
    const coverSrc = art.isDynamic ? art.coverImageUrl : getArticleCover(art);
    const descText = art.isDynamic ? (art.description || '') : (art.summary || '');
    const miniCreatorsHtml = Array.isArray(art.creators)
      ? `<div class="article-creator-chip-row">${allCreators(art).filter(c => creatorAvatar(c.avatar)).slice(0, 8).map(c => `<img src="${escapeHtml(c.avatar)}" alt="" class="article-creator-mini-avatar" onerror="this.remove()">`).join('')}</div>`
      : '';

    let adminBtnHtml = '';
    if (isAdmin && adminModeActive) {
      if (art.isDynamic) {
        adminBtnHtml = `<button type="button" class="btn btn-danger" style="width:auto; padding:4px 8px; font-size:10px;" onclick="window.deleteAdminArticle('${art.id}', '${jsArg(art.title)}', event)">Hapus</button>`;
      } else {
        adminBtnHtml = `<button type="button" class="btn btn-secondary" style="width:auto; padding:4px 8px; font-size:10px;" onclick="window.openEditArticleCover('${art.id}', event)">Edit Foto</button>`;
      }
    }

    const sourceLineHtml = (art.isDynamic && art.source && art.source.trim() !== '')
      ? `<div style="font-size:10px; color:var(--text-muted); margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Sumber: ${escapeHtml(art.source.trim())}</div>`
      : '';

    html += `
      <article class="article-news-card" onclick="window.openArticleReader('${art.id}')">
        <div class="article-cover-wrap">
          <img src="${coverSrc}" alt="${escapeHtml(art.title)}" class="article-cover-img" loading="lazy" decoding="async">
        </div>
        <div class="article-news-body">
          <div><span class="card-meta cat-badge cat-artikel" style="font-size:10px; padding:2px 6px; margin:0;">${escapeHtml(art.badge || 'Artikel')}</span></div>
          <h3 class="article-news-title">${escapeHtml(art.title)}</h3>
          <p class="article-news-summary">${escapeHtml(descText)}</p>
          ${miniCreatorsHtml}
          ${sourceLineHtml}
          <div class="article-news-footer">
            <span>Baca →</span>
            ${adminBtnHtml}
          </div>
        </div>
      </article>`;
  });
  container.innerHTML = html;
  if (!creatorExtraPromise) loadCreatorExtras().then(() => {
    if (Object.keys(creatorExtra.cards).length && container.classList.contains('articles-grid-layout')) renderArticlesTab(container);
  });
}

// Global State
let currentUser = null;
let currentUsername = null;
let isAdmin = false;
let isSignUpMode = false;
let globalAllItems = [];
let currentCategoryFilter = 'Semua';
let currentSearchQuery = '';
let localImageBase64 = null;
let localFileBase64 = null;
let localImageFileObj = null;
let localDocFileObj = null;
let isReadingLocalImage = false;
let isReadingLocalFile = false;
let activeHalfPickerMode = null;
let currentRejectItem = null;
let currentDetailItemId = null;
let lastCommentTime = 0;
let adminModeActive = sessionStorage.getItem('adminMode') !== 'false';
let adminQueueMemory = {};
let currentCommentRef = null;
let feedbackImageBase64 = null;

// ==========================================
// TEMA MANGA (DEFAULT) & GELAP (Mode Warna)
// ==========================================
const _savedThemePref = localStorage.getItem('theme');
let currentTheme = 'manga';
const missingProfileUids = new Set();
const BADGE_EVENT_END = 1799683199000;

window.applyTheme = () => {
    const activeTheme = (currentTheme === 'dark') ? 'dark' : 'manga';
    document.documentElement.setAttribute('data-theme', activeTheme);
    document.body.classList.remove('light-theme', 'theme-manga', 'theme-dark');
    document.body.classList.add('theme-' + activeTheme);
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
        metaThemeColor.setAttribute('content', activeTheme === 'dark' ? '#1E2025' : '#F4F1EA');
    }

    const mangaCard = document.getElementById('theme-card-manga');
    const darkCard = document.getElementById('theme-card-dark');
    if (mangaCard && darkCard) {
        if (activeTheme === 'manga') {
            mangaCard.classList.add('active');
            darkCard.classList.remove('active');
        } else {
            darkCard.classList.add('active');
            mangaCard.classList.remove('active');
        }
    }
};


// Accordion helper for compact Profile Settings
window.toggleAccordion = (id) => {
    const card = document.getElementById(id);
    if (card) card.classList.toggle('open');
};

// Smooth Splash Screen dismissal (prevents double splash inside WebView / native APK)
let splashDismissed = false;
const isNativeWebViewEnv = (() => {
    try {
        const q = new URLSearchParams(window.location.search);
        if (q.get('webview') === '1' || q.get('nosplash') === '1') return true;
        const ua = (navigator.userAgent || '').toLowerCase();
        if (ua.includes('stecymasterwebview') || ua.includes('sketchware') || ua.includes('; wv)')) return true;
    } catch (e) {}
    return false;
})();

function hideSplashScreen() {
    if (splashDismissed) return;
    splashDismissed = true;
    const splash = document.getElementById('screen-splash');
    if (splash) {
        if (isNativeWebViewEnv) {
            splash.classList.add('hidden');
            splash.classList.add('splash-fade-out');
        } else {
            splash.classList.add('splash-fade-out');
            setTimeout(() => splash.classList.add('hidden'), 380);
        }
    }
}

// Splash diatur oleh bootstrapAuthAndApp()

window.setTheme = (mode) => {
    if (mode === 'dark') window.showToast(t('Tema gelap sedang dalam pengembangan. Cek kembali untuk info selanjutnya.', 'Dark theme is in development. Check back later.'), 'info');
    currentTheme = 'manga';
    localStorage.setItem('theme', currentTheme);
    window.applyTheme();
};

// ==========================================
// SISTEM TRANSLATE FULL UI (Bahasa)
// ==========================================
let currentLang = (localStorage.getItem('lang') === 'en') ? 'en' : 'id';

const uiTranslations = {
    id: {
        "info": "Informasi", "ok": "Oke", "confirm": "Konfirmasi", "cancel": "Batal", "sure": "Ya, Lanjutkan",
        "crop_banner": "Crop Banner Server", "crop_desc": "Sesuaikan area terang (Rasio 468x60).", "crop_save": "Crop & Simpan",
        "reject_item": "Tolak Item", "reject_reason": "Alasan penolakan (dikirim ke user).", "reject_placeholder": "Contoh: File rusak...", "reject_submit": "Tolak Item",
        "edit_item": "Edit Item", "edit_category_lbl": "Kategori:", "edit_title_lbl": "Judul / Nama Item:", "edit_desc_lbl": "Deskripsi Item:",
        "edit_server_ip_lbl": "IP Server*:", "edit_server_port_lbl": "Port*:", "edit_server_short_lbl": "Deskripsi Singkat Server (Maks 100 kar):",
        "edit_img_url": "URL Gambar Preview:", "edit_file_url": "URL File Download:", "edit_file_name_lbl": "Nama File Asli:", "edit_file_ext_lbl": "Ekstensi:",
        "save_update": "Simpan Perubahan", "btn_pick_file": "Pilih File", "btn_replace": "Ganti", "btn_remove": "Hapus", "btn_close": "Tutup", "btn_open_picker": "Buka Pemilih File", "btn_repick": "Pilih Ulang", "btn_use_url": "Gunakan Link URL", "bulk_on_behalf": "Atas nama:", "bulk_clear_drafts": "Hapus Semua Draf", "bulk_apply_all_title": "Terapkan ke Semua (Opsional)", "bulk_apply_all_desc": "Terapkan kategori, versi MCPE, atau akun uploader ke semua form yang belum diubah manual.", "bulk_apply_btn": "Terapkan ke Form Belum Diubah", "bulk_add_item": "+ Tambah Item", "bulk_pub_direct": "Langsung publik", "bulk_pub_pending": "Menunggu", "bulk_publish_all": "Upload Semua & Terbitkan", "bulk_inc_title": "Sebagian Form Belum Lengkap", "bulk_inc_continue": "Lanjutkan hanya yang siap", "bulk_inc_fix": "Perbaiki dulu", "stored_file_badge": "File tersimpan langsung", "dead_link_title": "Link Bermasalah", "btn_force_download": "Tetap Unduh", "btn_report_dead": "Laporkan Link Mati", "btn_clean_dataurl": "Bersihkan Laporan Data URL", "btn_test_link": "Uji Link", "btn_open_orig_link": "Buka Link Asli", "btn_translate": "Terjemahkan", "status_approved": "Disetujui", "status_pending": "Menunggu", "dl_err_expired": "Link kedaluwarsa", "dl_err_not_found": "File tidak ditemukan", "dl_err_busy": "Server file sedang sibuk",
        "loading_sys": "Memuat sistem...", "error_title": "Terjadi Kesalahan", "error_msg": "Gagal memuat akun, coba lagi.", "try_again": "Coba Lagi",
        "select_option": "Pilih Opsi", "by": "Oleh:", "description": "Deskripsi", "comments": "Komentar", "comment_placeholder": "Tulis komentar...", "send_comment": "Kirim",
        "login_comment_prompt": "Silakan masuk untuk memberikan komentar.", "loading_comments": "Memuat...", "nav_admin": "Panel Admin", "mode_admin": "Mode Admin",
        "nav_help": "Lapor Bug / Feedback", "nav_login": "Masuk / Daftar", "nav_logout": "Keluar", "login_title": "Masuk ke Akun", "no_account": "Belum punya akun?",
        "register_here": "Daftar di sini", "email_placeholder": "Alamat Email", "pass_placeholder": "Password (Min 8)", "btn_login": "Masuk", "or_via": "atau via",
        "login_google": "Masuk dengan Google", "create_user": "Buat Username", "user_rule": "Hanya huruf, angka, dan underscore (3-16 karakter).", "save_user": "Simpan Username",
        "search_placeholder": "Cari item...", "nav_home": "Beranda", "nav_upload": "Upload", "nav_inbox": "Kotak Masuk", "nav_profile": "Profil", "my_profile": "Profil Saya",
        "total_up": "Total Upload", "total_dl": "Total Download", "pinned_title": "Item Unggulan", "edit_dl_count_lbl": "Jumlah Download (Khusus Admin):", "menu_content": "Konten Saya", "menu_notif": "Notifikasi", "menu_settings": "Pengaturan Akun", "menu_logout": "Keluar Akun",
        "list_content": "Daftar Konten Saya", "no_content": "Belum ada konten.", "history_notif": "Riwayat Notifikasi", "edit_profile": "Edit Profil", "edit_bio": "Edit Bio (Maks 80 kar):",
        "save_bio": "Simpan Bio", "change_user": "Ganti Username (Batas 1x / 30 Hari):", "btn_change": "Ubah", "change_pass": "Ganti Password (Hanya via Email):",
        "old_pass": "Password Lama", "new_pass": "Password Baru (Min 8)", "confirm_pass": "Konfirmasi Password Baru", "update_pass": "Update Password",
        "title_upload": "Kirim Baru", "lbl_cat": "Kategori*", "lbl_title": "Judul Item*", "lbl_server_name": "Nama Server*", "lbl_server_loc": "Negara / Lokasi Server*",
        "lbl_version": "Versi MCPE*", "lbl_img": "Gambar Preview*", "url_img": "URL Gambar...", "lbl_file": "File Download / Mod*", "url_file": "URL File Download...", "btn_upload": "Upload Sekarang",
        "review_queue": "Antrean", "no_queue": "Tidak ada antrean.", "btn_download": "Unduh", "wa_channel": "Channel WhatsApp", "lang_title": "Bahasa", "theme_title": "Mode Warna", "copy_ip": "Salin IP", "updating": "Memperbarui...", "lbl_file_ext": "Ekstensi File Asli*"
    },
    en: {
        "info": "Information", "ok": "OK", "confirm": "Confirm", "cancel": "Cancel", "sure": "Yes, Continue",
        "crop_banner": "Crop Server Banner", "crop_desc": "Adjust bright area (Ratio 468x60).", "crop_save": "Crop & Save",
        "reject_item": "Reject Item", "reject_reason": "Reason for rejection (sent to user).", "reject_placeholder": "Example: Broken file...", "reject_submit": "Reject Item",
        "edit_item": "Edit Item", "edit_category_lbl": "Category:", "edit_title_lbl": "Item Title / Name:", "edit_desc_lbl": "Item Description:",
        "edit_server_ip_lbl": "Server IP*:", "edit_server_port_lbl": "Port*:", "edit_server_short_lbl": "Short Server Description (Max 100 chars):",
        "edit_img_url": "Preview Image URL:", "edit_file_url": "Download File URL:", "edit_file_name_lbl": "Original File Name:", "edit_file_ext_lbl": "Extension:",
        "save_update": "Save Changes", "btn_pick_file": "Choose File", "btn_replace": "Replace", "btn_remove": "Remove", "btn_close": "Close", "btn_open_picker": "Open File Picker", "btn_repick": "Re-select", "btn_use_url": "Use Download Link", "bulk_on_behalf": "On behalf of:", "bulk_clear_drafts": "Clear All Drafts", "bulk_apply_all_title": "Apply to All (Optional)", "bulk_apply_all_desc": "Apply category, MCPE version, or uploader account to all forms not manually edited.", "bulk_apply_btn": "Apply to Unmodified Forms", "bulk_add_item": "+ Add Item", "bulk_pub_direct": "Direct Publish", "bulk_pub_pending": "Pending", "bulk_publish_all": "Upload All & Publish", "bulk_inc_title": "Some Forms Incomplete", "bulk_inc_continue": "Continue with ready items only", "bulk_inc_fix": "Fix first", "stored_file_badge": "Directly stored file", "dead_link_title": "Broken Link", "btn_force_download": "Download Anyway", "btn_report_dead": "Report Dead Link", "btn_clean_dataurl": "Clean Data URL Reports", "btn_test_link": "Test Link", "btn_open_orig_link": "Open Original Link", "btn_translate": "Translate", "status_approved": "Approved", "status_pending": "Pending", "dl_err_expired": "Link expired", "dl_err_not_found": "File not found", "dl_err_busy": "File server is busy",
        "loading_sys": "Loading system...", "error_title": "An Error Occurred", "error_msg": "Failed to load account, try again.", "try_again": "Try Again",
        "select_option": "Select Option", "by": "By:", "description": "Description", "comments": "Comments", "comment_placeholder": "Write a comment...", "send_comment": "Send",
        "login_comment_prompt": "Please login to comment.", "loading_comments": "Loading...", "nav_admin": "Admin Panel", "mode_admin": "Admin Mode",
        "nav_help": "Bug Report / Feedback", "nav_login": "Login / Register", "nav_logout": "Logout", "login_title": "Login to Account", "no_account": "Don't have an account?",
        "register_here": "Register here", "email_placeholder": "Email Address", "pass_placeholder": "Password (Min 8)", "btn_login": "Login", "or_via": "or via",
        "login_google": "Login with Google", "create_user": "Create Username", "user_rule": "Letters, numbers, and underscores only (3-16 chars).", "save_user": "Save Username",
        "search_placeholder": "Search items...", "nav_home": "Home", "nav_upload": "Upload", "nav_inbox": "Inbox", "nav_profile": "Profile", "my_profile": "My Profile",
        "total_up": "Total Uploads", "total_dl": "Total Downloads", "pinned_title": "Featured Items", "edit_dl_count_lbl": "Download Count (Admin Only):", "menu_content": "My Content", "menu_notif": "Notifications", "menu_settings": "Account Settings", "menu_logout": "Logout",
        "list_content": "My Content List", "no_content": "No content yet.", "history_notif": "Notification History", "edit_profile": "Edit Profile", "edit_bio": "Edit Bio (Max 80 char):",
        "save_bio": "Save Bio", "change_user": "Change Username (Limit 1x / 30 Days):", "btn_change": "Change", "change_pass": "Change Password (Email only):",
        "old_pass": "Old Password", "new_pass": "New Password (Min 8)", "confirm_pass": "Confirm New Password", "update_pass": "Update Password",
        "title_upload": "Submit New", "lbl_cat": "Category*", "lbl_title": "Item Title*", "lbl_server_name": "Server Name*", "lbl_server_loc": "Country / Location*",
        "lbl_version": "MCPE Version*", "lbl_img": "Preview Image*", "url_img": "Image URL...", "lbl_file": "Download File / Mod*", "url_file": "Download File URL...", "btn_upload": "Upload Now",
        "review_queue": "Review Queue", "no_queue": "No queue.", "btn_download": "Download", "wa_channel": "WhatsApp Channel", "lang_title": "Language", "theme_title": "Color Mode", "copy_ip": "Copy IP", "updating": "Updating...", "lbl_file_ext": "Original File Extension*"
    }
};

function t(idText, enText) { return currentLang === 'en' ? enText : idText; }

window.applyTranslation = () => {
    const dict = uiTranslations[currentLang];
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (dict[key]) {
            if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') el.placeholder = dict[key];
            else el.innerHTML = dict[key];
        }
    });
};

window.setLang = (lang) => {
    currentLang = lang;
    localStorage.setItem('lang', lang);
    
    const idCard = document.getElementById('lang-card-id');
    const enCard = document.getElementById('lang-card-en');
    if (idCard && enCard) {
        if (lang === 'id') {
            idCard.classList.add('active');
            enCard.classList.remove('active');
        } else {
            enCard.classList.add('active');
            idCard.classList.remove('active');
        }
    }
    
    window.applyTranslation();
    renderItemsToUI(); 
    window.retranslate?.();
};

const catIcons = {
    'Semua': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
    'Mod': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    'Texture': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
    'Map': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>',
    'Launcher': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/></svg>',
    'Plugin Server': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"></path></svg>',
    'MCPE and Craftman': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="12" rx="2"></rect><circle cx="17" cy="12" r="2"></circle><path d="M7 12h4m-2-2v4"></path></svg>',
    'Server': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="5" rx="1"></rect><rect x="2" y="15" width="20" height="5" rx="1"></rect><circle cx="6" cy="6.5" r="1"></circle><circle cx="6" cy="17.5" r="1"></circle></svg>',
    'Artikel': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path><line x1="8" y1="7" x2="16" y2="7"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>'
};

const flagIcons = { 
    'Indonesia': 'id', 'Amerika Serikat': 'us', 'India': 'in', 'Singapura': 'sg', 'Malaysia': 'my', 'Brasil': 'br', 'Rusia': 'ru', 'Inggris': 'gb',
    'Arab Saudi': 'sa', 'Kolombia': 'co', 'Pakistan': 'pk', 'Jerman': 'de', 'Filipina': 'ph', 'Korea Selatan': 'kr', 'Turki': 'tr', 'Irak': 'iq', 'Paraguay': 'py', 'Tiongkok': 'cn', 'Italia': 'it', 'Norwegia': 'no', 'Meksiko': 'mx', 'Uni Eropa': 'eu'
};

const versionOptions = ['0.15.10', '0.14.3', '0.14.3 - 0.15.10', '0.14.3 - 1.1'];

function formatDate(timestamp) {
    if (!timestamp) return '';
    try {
        const d = new Date(timestamp);
        if (isNaN(d.getTime())) return '';
        return new Intl.DateTimeFormat('id-ID', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
    } catch (e) {
        return '';
    }
}

// ==========================================================
// UNIVERSAL SCROLL & TOUCH LOCK (SEMUA SIDEBAR, SHEET, MODAL)
// ==========================================================
const ScrollLock = (() => {
    const lockCounts = new Map();
    let touchStartX = 0;
    let touchStartY = 0;


    function getTotalLocks() {
        let total = 0;
        lockCounts.forEach(v => { total += v; });
        return total;
    }

    function applyLockDOM(locked) {
        // listener non-passive membuat geser jadi berat, jadi hanya dipasang selama ada popup
        const act = locked ? 'addEventListener' : 'removeEventListener';
        window[act]('touchmove', onTouchMove, { passive: false });
        window[act]('wheel', onWheel, { passive: false });
        if (locked) {
            document.documentElement.classList.add('scroll-locked');
            document.body.classList.add('scroll-locked', 'modal-open');
        } else {
            document.documentElement.classList.remove('scroll-locked', 'drawer-open');
            document.body.classList.remove('scroll-locked', 'modal-open', 'drawer-open');
            document.documentElement.style.overflow = '';
            document.body.style.overflow = '';
            document.body.style.top = '';
            document.body.style.position = '';
            document.body.style.pointerEvents = '';
            document.body.style.touchAction = '';
        }
    }

    function clearAllDragStates() {
        document.querySelectorAll('.is-drag-over').forEach(el => {
            el.classList.remove('is-drag-over');
            if (el.style && el.style.borderColor) el.style.borderColor = '';
        });
    }

    // Elemen terdekat yang benar-benar bisa digeser ke arah jari (termasuk isi di dalam panel)
    function canScrollInside(target, dx, dy) {
        let el = target?.nodeType === 1 ? target : target?.parentElement;
        const sideways = Math.abs(dx) > Math.abs(dy);
        while (el && el !== document.body && el !== document.documentElement) {
            const css = getComputedStyle(el);
            if (sideways) {
                if (/auto|scroll/.test(css.overflowX) && el.scrollWidth > el.clientWidth + 1) return true;
            } else if (/auto|scroll/.test(css.overflowY) && el.scrollHeight > el.clientHeight + 1) {
                if (dy > 0 && el.scrollTop > 0) return true;
                if (dy < 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
                if (dy === 0) return true;
            }
            el = el.parentElement;
        }
        return false;
    }

    function onTouchStart(e) {
        if (getTotalLocks() === 0) return;
        if (e.touches && e.touches.length > 0) {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }
    }

    function onTouchMove(e) {
        if (getTotalLocks() === 0 || !e.cancelable || e.touches?.length !== 1) return;
        if (e.target.matches?.('input[type="range"]')) return;
        const t = e.touches[0];
        if (!canScrollInside(e.target, t.clientX - touchStartX, t.clientY - touchStartY)) e.preventDefault();
    }

    function onWheel(e) {
        if (getTotalLocks() === 0 || e.ctrlKey) return;
        if (!canScrollInside(e.target, -e.deltaX, -e.deltaY)) e.preventDefault();
    }

    function syncWithDOM() {
        const hasVisibleOverlay = Boolean(
            document.querySelector('.side-drawer.active') ||
            document.querySelector('.bottom-sheet-overlay.active') ||
            document.querySelector('.creator-overlay') ||
            document.querySelector('.badge-overlay') ||
            document.querySelector('#image-lightbox-overlay:not(.hidden)') ||
            document.querySelector('#dialogLayer.active .dialog-box.active') ||
            document.querySelector('#nestedDialogLayer.active .dialog-box.active') ||
            false
        );
        if (!hasVisibleOverlay) {
            lockCounts.clear();
            applyLockDOM(false);
            clearAllDragStates();
        }
    }

    function lock(key) {
        if (!key) return;
        lockCounts.set(key, (lockCounts.get(key) || 0) + 1);
        applyLockDOM(true);
    }

    function unlock(key) {
        if (!key) return;
        const cur = lockCounts.get(key) || 0;
        if (cur <= 1) lockCounts.delete(key);
        else lockCounts.set(key, cur - 1);
        if (getTotalLocks() === 0) {
            applyLockDOM(false);
        }
    }

    function resetAll() {
        lockCounts.clear();
        applyLockDOM(false);
        clearAllDragStates();
    }

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('dragend', () => { clearAllDragStates(); syncWithDOM(); });
    window.addEventListener('drop', () => { clearAllDragStates(); setTimeout(syncWithDOM, 60); });

    return { lock, unlock, resetAll, syncWithDOM, clearAllDragStates, isLocked: () => getTotalLocks() > 0 };
})();
window.ScrollLock = ScrollLock;
function getSafeIcon(cat) {
    return catIcons[cat] || '';
}

function getCategoryBadgeClass(cat) {
    const c = String(cat || '').trim().toLowerCase();
    if (c === 'mod') return 'cat-badge cat-mod';
    if (c === 'texture' || c === 'texture pack') return 'cat-badge cat-texture';
    if (c === 'map') return 'cat-badge cat-map';
    if (c === 'launcher') return 'cat-badge cat-launcher';
    if (c === 'plugin server' || c === 'plugin') return 'cat-badge cat-plugin';
    if (c === 'mcpe and craftman' || c === 'mcpe & craftman') return 'cat-badge cat-mcpe';
    if (c === 'server') return 'cat-badge cat-server';
    if (c === 'artikel' || c.includes('artikel')) return 'cat-badge cat-artikel';
    return 'cat-badge cat-artikel';
}

function parseTimestampMs(val) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && val.trim()) {
        const asNum = Number(val);
        if (Number.isFinite(asNum) && asNum > 0) return asNum;
        const parsed = Date.parse(val);
        if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    return 0;
}

function formatRegistrationDate(val) {
    const ms = parseTimestampMs(val);
    if (!ms) return '-';
    try {
        const d = new Date(ms);
        if (isNaN(d.getTime())) return '-';
        const datePart = new Intl.DateTimeFormat('id-ID', {
            day: 'numeric',
            month: 'short',
            year: 'numeric'
        }).format(d);
        const timePart = new Intl.DateTimeFormat('id-ID', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).format(d);
        return `${datePart}, ${timePart}`;
    } catch (e) {
        return '-';
    }
}

// Banner server yang ternyata video (URL tanpa akhiran) diputar sebagai video
window.serverBannerFallback = (img) => {
    img.onerror = null;
    const box = img.parentElement;
    const broken = () => { img.src = window.BROKEN_IMG_PLACEHOLDER; img.classList.add('loaded'); box.classList.remove('skeleton'); };
    const video = document.createElement('video');
    Object.assign(video, { className: 'server-banner-media', autoplay: true, loop: true, muted: true, playsInline: true });
    video.onloadeddata = () => { img.replaceWith(video); box.classList.remove('skeleton'); video.play().catch(() => {}); };
    video.onerror = broken;
    video.src = img.getAttribute('src');
};

function renderCategoryChips() {
    const cont = document.getElementById('category-filter-container');
    if (!cont) return;
    cont.innerHTML = '';
    Object.keys(catIcons).forEach(cat => {
        const isActive = cat === currentCategoryFilter;
        cont.innerHTML += `<button class="chip ${isActive ? 'active' : ''}" onclick="window.setCategoryFilter('${cat}', this)">${catIcons[cat]} <span>${cat}</span></button>`;
    });
}

// Tema, bahasa, dan kategori diinisialisasi terpusat di bootstrapAuthAndApp()

let activeDialogs = [];
const NESTED_DIALOG_IDS = new Set(['dialog-alert', 'dialog-confirm', 'dialog-cropper']);
const overlayTriggerFocusStack = [];

function getLayerElForDialog(id) {
    return NESTED_DIALOG_IDS.has(id)
        ? document.getElementById('nestedDialogLayer')
        : document.getElementById('dialogLayer');
}

function getFocusableElements(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll('button:not([disabled]):not(.hidden), [href], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter(el => el.offsetParent !== null);
}

function syncUnderlayInertState() {
    const hasNestedTop = Boolean(
        document.getElementById('nestedDialogLayer')?.classList.contains('active') ||
        document.getElementById('bottom-sheet-overlay')?.classList.contains('active') ||
        document.getElementById('file-picker-sheet-overlay')?.classList.contains('active')
    );
    const baseLayer = document.getElementById('dialogLayer');
    if (baseLayer) {
        baseLayer.classList.toggle('modal-underlay-inert', hasNestedTop);
    }
}

function syncTopDialogVisibility() {
    const baseIds = activeDialogs.filter(id => !NESTED_DIALOG_IDS.has(id));
    const nestedIds = activeDialogs.filter(id => NESTED_DIALOG_IDS.has(id));

    document.querySelectorAll('#dialogLayer .dialog-box').forEach(box => box.classList.remove('is-top-dialog'));
    if (baseIds.length > 0) {
        document.getElementById(baseIds[baseIds.length - 1])?.classList.add('is-top-dialog');
    }

    document.querySelectorAll('#nestedDialogLayer .dialog-box').forEach(box => box.classList.remove('is-top-dialog'));
    if (nestedIds.length > 0) {
        document.getElementById(nestedIds[nestedIds.length - 1])?.classList.add('is-top-dialog');
    }
    syncUnderlayInertState();
}

function focusTopContainer(containerEl) {
    if (!containerEl) return;
    requestAnimationFrame(() => {
        const focusables = getFocusableElements(containerEl);
        if (focusables.length > 0) {
            try { focusables[0].focus({ preventScroll: true }); } catch {}
        }
    });
}

function pushFocusTrigger(triggerEl) {
    const el = triggerEl || document.activeElement;
    if (el && typeof el.focus === 'function') {
        overlayTriggerFocusStack.push(el);
    } else {
        overlayTriggerFocusStack.push(null);
    }
}

function popAndRestoreFocus() {
    const prev = overlayTriggerFocusStack.pop();
    if (prev && document.contains(prev) && typeof prev.focus === 'function') {
        requestAnimationFrame(() => {
            try { prev.focus({ preventScroll: true }); } catch {}
        });
    }
}

window.openDialog = (id, triggerEl = null) => {
    const el = document.getElementById(id);
    if (!el) return;
    pushFocusTrigger(triggerEl);
    window.applyTranslation();
    const layer = getLayerElForDialog(id);
    if (layer) {
        layer.classList.remove('hidden');
        layer.classList.add('active');
    }
    el.classList.add('active');
    activeDialogs = activeDialogs.filter(d => d !== id);
    activeDialogs.push(id);
    syncTopDialogVisibility();
    ScrollLock.lock('dialog:' + id);
    focusTopContainer(el);
};

window.closeDialog = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('active', 'is-top-dialog');
    activeDialogs = activeDialogs.filter(d => d !== id);
    const isNested = NESTED_DIALOG_IDS.has(id);
    const remainingInSameLayer = activeDialogs.filter(d => NESTED_DIALOG_IDS.has(d) === isNested);
    const layer = getLayerElForDialog(id);
    if (remainingInSameLayer.length === 0 && layer) {
        layer.classList.remove('active');
        setTimeout(() => {
            if (!layer.classList.contains('active')) layer.classList.add('hidden');
        }, 200);
    }
    syncTopDialogVisibility();
    ScrollLock.unlock('dialog:' + id);
    popAndRestoreFocus();
};

window.closeTopDialog = () => {
    const nestedIds = activeDialogs.filter(id => NESTED_DIALOG_IDS.has(id));
    if (nestedIds.length > 0) {
        window.closeDialog(nestedIds[nestedIds.length - 1]);
        return;
    }
    if (activeDialogs.length > 0) {
        window.closeDialog(activeDialogs[activeDialogs.length - 1]);
    }
};

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (document.getElementById('file-picker-sheet-overlay')?.classList.contains('active')) {
            window.closeHalfFilePicker();
            return;
        }
        if (document.getElementById('bottom-sheet-overlay')?.classList.contains('active')) {
            window.closeBottomSheet();
            return;
        }
        window.closeTopDialog();
        return;
    }
    if (e.key === 'Tab') {
        // Focus trap di dialog / sheet teratas
        let topEl = null;
        if (document.getElementById('file-picker-sheet-overlay')?.classList.contains('active')) {
            topEl = document.getElementById('file-picker-sheet-overlay');
        } else if (document.getElementById('bottom-sheet-overlay')?.classList.contains('active')) {
            topEl = document.getElementById('bottom-sheet-overlay');
        } else {
            const nestedIds = activeDialogs.filter(id => NESTED_DIALOG_IDS.has(id));
            const topId = nestedIds.length > 0 ? nestedIds[nestedIds.length - 1] : activeDialogs[activeDialogs.length - 1];
            if (topId) topEl = document.getElementById(topId);
        }
        if (!topEl) return;
        const focusables = getFocusableElements(topEl);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    }
});

window.showModalAlert = (msg) => {
    const el = document.getElementById('dialog-alert-msg');
    if (el) {
        el.innerText = msg;
        window.openDialog('dialog-alert');
    }
};

window.showModalConfirm = (msg, onConfirmCallback) => {
    const el = document.getElementById('dialog-confirm-msg');
    if (el) {
        el.innerText = msg;
        document.getElementById('btn-dialog-confirm').onclick = () => {
            window.closeDialog('dialog-confirm');
            onConfirmCallback();
        };
        window.openDialog('dialog-confirm');
    }
};

window.copyText = (text) => {
    navigator.clipboard.writeText(text).then(() => {
        window.showModalAlert(currentLang === 'id' ? "Berhasil disalin!" : "Copied successfully!");
    });
};

window.downloadBase64File = async (dataUrl, filename, forcedExt = '') => {
    const cleanExt = normalizeFileExt(forcedExt) || extractFileInfoFromUrlOrName(filename).fileExt;
    const mappedMime = CLIENT_MIME_BY_EXT[cleanExt] || 'application/octet-stream';
    const blob = await decodeDataUrlToBlobNonBlocking(dataUrl, mappedMime);
    const objUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.style.display = 'none';
    a.href = objUrl;
    a.setAttribute('download', filename);
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        try { window.URL.revokeObjectURL(objUrl); } catch {}
        if (a.parentNode) a.parentNode.removeChild(a);
    }, 4000);
};

window.__nativeDownloadCallbacks = window.__nativeDownloadCallbacks || {};
window.__onNativeDownloadProgress = (cbId, pct, status, infoMsg) => {
    const cb = window.__nativeDownloadCallbacks[cbId];
    if (!cb) return;
    if (status === 'progress') {
        cb.onProgress(pct);
    } else if (status === 'done') {
        cb.onProgress(100);
        delete window.__nativeDownloadCallbacks[cbId];
        cb.onDone(infoMsg);
    } else if (status === 'error') {
        delete window.__nativeDownloadCallbacks[cbId];
        cb.onError(infoMsg);
    }
};

// ==========================================================
// GLOBAL BACKGROUND DOWNLOAD MANAGER (REAL BYTES, MB & SPEED)
// ==========================================================
const DownloadManager = (() => {
    const DL_HISTORY_KEY = 'stecy_dl_history_v1';
    const tasks = new Map();
    const order = [];
    let apiDownloadStatus = 'unknown'; // 'unknown' | 'up' | 'down'

    function loadPersistedHistory() {
        try {
            const raw = sessionStorage.getItem(DL_HISTORY_KEY);
            if (!raw) return;
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return;
            arr.slice(0, 20).forEach(item => {
                if (!item || !item.id) return;
                // Tidak pernah merestorasi task dalam status 'downloading' agar tidak macet 0.0 MB
                const restored = {
                    ...item,
                    status: item.status === 'downloading' ? 'done' : (item.status || 'done'),
                    pct: item.status === 'error' || item.status === 'cancelled' ? 0 : 100,
                    speed: 0,
                    abortFn: null
                };
                tasks.set(restored.id, restored);
                order.push(restored.id);
            });
        } catch {}
    }

    function persistHistory() {
        try {
            const compact = order.slice(0, 20).map(id => {
                const t = tasks.get(id);
                if (!t) return null;
                return {
                    id: t.id,
                    itemId: t.itemId,
                    rawUrl: t.rawUrl,
                    finalUrl: t.finalUrl,
                    fileName: t.fileName,
                    loaded: t.loaded,
                    total: t.total,
                    pct: t.pct,
                    status: t.status,
                    errorMsg: t.errorMsg || '',
                    startedAt: t.startedAt || Date.now()
                };
            }).filter(Boolean);
            sessionStorage.setItem(DL_HISTORY_KEY, JSON.stringify(compact));
        } catch {}
    }

    async function probeApiDownloadOnce() {
        if (apiDownloadStatus !== 'unknown') return apiDownloadStatus === 'up';
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 2200);
        try {
            const res = await fetch('/api/download?ping=1', { method: 'GET', cache: 'no-store', signal: ctrl.signal });
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (res.ok && ct.includes('application/json')) {
                const j = await res.json().catch(() => null);
                if (j && j.ok && j.service === 'stecymaster-download') {
                    apiDownloadStatus = 'up';
                    return true;
                }
            }
            apiDownloadStatus = 'down';
            return false;
        } catch {
            apiDownloadStatus = 'down';
            return false;
        } finally {
            clearTimeout(tid);
        }
    }

    // Cek ketersediaan /api/download secara diam-diam di latar belakang saat aplikasi dibuka
    setTimeout(() => { probeApiDownloadOnce().catch(() => {}); }, 700);
    loadPersistedHistory();

    function formatMB(bytes) {
        if (!bytes || bytes <= 0) return '0.00 MB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function formatSpeed(bytesPerSec) {
        if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
        if (bytesPerSec >= 1024 * 1024) return (bytesPerSec / (1024 * 1024)).toFixed(2) + ' MB/s';
        return Math.max(1, Math.round(bytesPerSec / 1024)) + ' KB/s';
    }

    function updateHeaderAndBadges() {
        const activeList = Array.from(tasks.values()).filter(t => t.status === 'downloading');
        const pill = document.getElementById('header-dl-pill');
        const pillTxt = document.getElementById('header-dl-pill-text');
        const sideBadge = document.getElementById('sidebar-dl-badge');

        if (activeList.length > 0) {
            if (pill) pill.classList.remove('hidden');
            if (pillTxt) pillTxt.innerText = activeList.length > 1 ? `${activeList.length} • ${t('Siapkan...', 'Preparing...')}` : t('Menyiapkan...', 'Preparing...');
            if (sideBadge) {
                sideBadge.innerText = String(activeList.length);
                sideBadge.classList.remove('hidden');
            }
        } else {
            if (pill) pill.classList.add('hidden');
            if (sideBadge) sideBadge.classList.add('hidden');
        }
    }

    function syncBoundButtons(task) {
        if (!task || !task.itemId) return;
        const btns = document.querySelectorAll(`[data-dl-item-id="${CSS.escape(String(task.itemId))}"]`);
        btns.forEach(btn => {
            const isCompact = btn.classList.contains('btn-download-compact');
            if (task.status === 'downloading') {
                if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
                btn.classList.add('dl-btn-downloading');
                const lbl = isCompact ? '...' : t('Menyiapkan link...', 'Preparing link...');
                btn.innerHTML = `<div class="dl-progress-fill" style="width:45%;"></div><span class="dl-progress-label">${lbl}</span>`;
            } else if (btn.dataset.origHtml) {
                btn.classList.remove('dl-btn-downloading');
                btn.innerHTML = btn.dataset.origHtml;
                delete btn.dataset.origHtml;
            }
        });
    }

    function renderDownloadsScreen() {
        updateHeaderAndBadges();
        persistHistory();
        const listEl = document.getElementById('downloads-manager-list');
        if (!listEl) return;
        if (order.length === 0) {
            listEl.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; padding:30px 10px;">${t('Belum ada aktivitas unduhan.', 'No download activity yet.')}</p>`;
            return;
        }
        let html = '';
        order.forEach(tid => {
            const taskObj = tasks.get(tid);
            if (!taskObj) return;
            const statusText = taskObj.status === 'downloading'
                ? t('Menyiapkan...', 'Preparing...')
                : (taskObj.status === 'done' ? (window.AndroidBridge ? t('Dikirim ke HP', 'Sent to phone') : t('Dimulai di Browser', 'Started in Browser')) : (taskObj.status === 'cancelled' ? t('Dibatalkan', 'Cancelled') : t('Gagal', 'Failed')));
            const statusColor = taskObj.status === 'done' ? 'var(--success)' : (taskObj.status === 'error' || taskObj.status === 'cancelled' ? 'var(--danger)' : 'var(--primary)');
            const barClass = taskObj.status === 'done' ? 'done' : (taskObj.status === 'error' || taskObj.status === 'cancelled' ? 'error' : '');
            const pctWidth = taskObj.status === 'done' ? 100 : (taskObj.status === 'downloading' ? 50 : 0);
            const metaRight = taskObj.errorMsg ? escapeHtml(taskObj.errorMsg) : formatDate(taskObj.startedAt);
            const directHref = isHttpLink(taskObj.finalUrl) ? taskObj.finalUrl : (isHttpLink(taskObj.rawUrl) ? taskObj.rawUrl : '#');
            const openBtn = directHref !== '#' && !window.AndroidBridge
                ? `<a href="${escapeHtml(directHref)}" target="_blank" rel="noopener noreferrer" download="${escapeHtml(taskObj.fileName)}" class="btn btn-primary" style="width:auto; padding:6px 11px; font-size:11px; text-decoration:none;">${t('Unduh / Buka', 'Download / Open')}</a>`
                : '';
            const actionBtn = taskObj.status === 'downloading'
                ? `<button type="button" class="btn btn-danger" style="width:auto; padding:6px 12px; font-size:11px;" onclick="window.DownloadManager.cancel('${taskObj.id}')">${t('Batalkan', 'Cancel')}</button>`
                : `${openBtn}<button type="button" class="btn btn-secondary" style="width:auto; padding:6px 12px; font-size:11px;" onclick="window.DownloadManager.retry('${taskObj.id}')">${t('Coba Lagi', 'Retry')}</button>`;

            html += `
            <div class="dl-manager-card">
                <div class="dl-manager-head">
                    <div class="dl-manager-title">${escapeHtml(taskObj.fileName)}</div>
                    <span style="font-size:11px; font-weight:700; color:${statusColor}; white-space:nowrap;">${statusText}</span>
                </div>
                <div class="dl-manager-bar-track">
                    <div class="dl-manager-bar-fill ${barClass}" style="width:${pctWidth}%;"></div>
                </div>
                <div class="dl-manager-meta">
                    <span>${taskObj.total > 0 ? formatMB(taskObj.total) : (window.AndroidBridge ? t('Cek notifikasi atau folder Download', 'Check notifications or Download folder') : t('Unduhan native browser', 'Native browser download'))}</span>
                    <span>${metaRight}</span>
                </div>
                <div class="dl-manager-actions">${actionBtn}</div>
            </div>`;
        });
        listEl.innerHTML = html;
    }

    function showDownloadReadyDialog(targetUrl, titleOrName, messageText = '') {
        const msgEl = document.getElementById('dialog-dl-ready-msg');
        const linkEl = document.getElementById('dialog-dl-ready-link');
        if (msgEl) {
            msgEl.textContent = messageText || t(
                `Link unduhan untuk "${titleOrName || 'file'}" siap. Ketuk tombol di bawah untuk mengunduh langsung.`,
                `Download link for "${titleOrName || 'file'}" is ready. Tap below to download.`
            );
        }
        if (linkEl) {
            linkEl.href = targetUrl;
            linkEl.textContent = t('Unduh / Buka Link Sekarang', 'Download / Open Link Now');
        }
        window.openDialog('dialog-download-ready');
    }

    function openNewTabWithFallback(targetUrl, titleOrName, hintText = '') {
        try {
            const win = window.open(targetUrl, '_blank', 'noopener,noreferrer');
            if (win && !win.closed && typeof win.closed !== 'undefined') {
                return true;
            }
        } catch {}
        // Jika Chrome Android memblokir pop-up (misalnya setelah async resolve), tampilkan tombol 1-tap yang pasti jalan
        showDownloadReadyDialog(targetUrl, titleOrName, hintText);
        return false;
    }

    // Trigger unduhan file native browser:
    // - useIframe = true cocok untuk URL yang mengirim Content-Disposition: attachment (seperti download*.mediafire.com atau /api/download) -> TIDAK terblokir popup blocker & TIDAK keluar dari halaman!
    // - useNewTab = true cocok untuk host halaman/link eksternal (Catbox, GitHub, GDrive, Dropbox, MEGA) pada klik sinkron
    function triggerNativeBrowserDownload(targetUrl, downloadName, { useIframe = false, useNewTab = true } = {}) {
        if (!targetUrl) return;
        if (useIframe) {
            try {
                const iframe = document.getElementById('download-iframe');
                if (iframe) {
                    iframe.src = 'about:blank';
                    setTimeout(() => { iframe.src = targetUrl; }, 30);
                    return;
                }
            } catch {}
            // Fallback anchor tanpa target="_blank" (karena attachment tidak memindah halaman)
            const a = document.createElement('a');
            a.style.display = 'none';
            a.href = targetUrl;
            if (downloadName) a.setAttribute('download', downloadName);
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { if (a.parentNode) a.parentNode.removeChild(a); }, 800);
            return;
        }
        try {
            const a = document.createElement('a');
            a.style.display = 'none';
            a.href = targetUrl;
            if (useNewTab) a.target = '_blank';
            a.rel = 'noopener noreferrer';
            if (downloadName) a.setAttribute('download', downloadName);
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { if (a.parentNode) a.parentNode.removeChild(a); }, 800);
        } catch {
            openNewTabWithFallback(targetUrl, downloadName);
        }
    }

    function classifyHttpDownloadHost(rawUrl) {
        try {
            const u = new URL(String(rawUrl || '').trim());
            const h = u.hostname.toLowerCase();
            if (safeIsTempHostUrl(rawUrl)) {
                return { kind: 'temp_host', label: t('Hosting sementara (kedaluwarsa / ditolak)', 'Temporary host (expired / blocked)'), badgeClass: 'is-err' };
            }
            if (
                h === 'files.catbox.moe' ||
                h === 'raw.githubusercontent.com' ||
                h === 'objects.githubusercontent.com' ||
                h === 'codeload.github.com' ||
                (h === 'github.com' && /\/releases\/download\//i.test(u.pathname)) ||
                /^download\d+\.mediafire\.com$/i.test(h)
            ) {
                return { kind: 'direct', label: t('Link langsung (Catbox / GitHub)', 'Direct link (Catbox / GitHub)'), badgeClass: 'is-ok' };
            }
            if (h === 'mediafire.com' || h.endsWith('.mediafire.com')) {
                return { kind: 'mediafire', label: t('Halaman MediaFire (resolve otomatis)', 'MediaFire page (auto-resolve)'), badgeClass: 'is-ok' };
            }
            if (h === 'drive.google.com' || h === 'docs.google.com' || h === 'drive.usercontent.google.com') {
                const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/) || u.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
                const id = (m && m[1]) || u.searchParams.get('id') || '';
                const directUrl = id ? `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}&confirm=t` : rawUrl;
                return { kind: 'gdrive', directUrl, hasId: !!id, label: t('Google Drive (unduh langsung)', 'Google Drive (direct download)'), badgeClass: 'is-ok' };
            }
            if (h === 'dropbox.com' || h.endsWith('.dropbox.com') || h === 'dl.dropboxusercontent.com') {
                const next = new URL(u.toString());
                next.searchParams.set('dl', '1');
                return { kind: 'dropbox', directUrl: next.toString(), label: t('Dropbox (dl=1 otomatis)', 'Dropbox (auto dl=1)'), badgeClass: 'is-ok' };
            }
            if (
                h === 'mega.nz' || h.endsWith('.mega.nz') || h === 'mega.co.nz' ||
                h.includes('terabox') || h.includes('linkvertise') || h.includes('work.ink') ||
                h.includes('safelinku') || h.includes('pixeldrain')
            ) {
                return { kind: 'manual_tab', label: t('Buka halaman asli di tab baru (MEGA / host manual)', 'Opens original page in new tab (MEGA / manual host)'), badgeClass: 'is-warn' };
            }
            return { kind: 'other', label: t('Link eksternal (akan diuji / resolve)', 'External link (resolve / direct)'), badgeClass: 'is-warn' };
        } catch {
            return { kind: 'invalid', label: t('Format URL tidak valid', 'Invalid URL format'), badgeClass: 'is-err' };
        }
    }
    window.classifyHttpDownloadHost = classifyHttpDownloadHost;

    async function callResolveEndpoint(rawUrl, downloadName, rawExt, fastMode = false) {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 5800);
        try {
            const qs = `?resolve=1${fastMode ? '&fast=1' : ''}&url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(downloadName || '')}&ext=${encodeURIComponent(rawExt || '')}`;
            const res = await fetch('/api/download' + qs, {
                method: 'GET',
                cache: 'no-store',
                signal: ctrl.signal
            });
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (!ct.includes('application/json')) {
                apiDownloadStatus = 'down';
                return { unavailable: true };
            }
            apiDownloadStatus = 'up';
            const json = await res.json().catch(() => null);
            return json || { unavailable: true };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                return { ok: false, code: 'TIMEOUT', error: t('Batas waktu pemeriksaan link habis', 'Link resolve timed out') };
            }
            return { unavailable: true };
        } finally {
            clearTimeout(tid);
        }
    }
    window.resolveDownloadLinkMeta = (u, n, e) => callResolveEndpoint(u, n, e, false);

    function registerCompletedTask(itemId, rawUrl, finalUrl, downloadName) {
        const taskId = 'dl_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
        const task = {
            id: taskId,
            itemId: itemId || taskId,
            rawUrl,
            finalUrl,
            fileName: downloadName,
            loaded: 0,
            total: 0,
            pct: 100,
            speed: 0,
            status: 'done',
            cancelled: false,
            errorMsg: '',
            startedAt: Date.now(),
            abortFn: null
        };
        tasks.set(taskId, task);
        order.unshift(taskId);
        if (order.length > 25) {
            const old = order.pop();
            if (old) tasks.delete(old);
        }
        renderDownloadsScreen();
        return task;
    }

    async function start(url, itemId, triggerBtn, forceDownload = false) {
        if (isDirectStoredFile(url)) {
            return window.handleDownload(url, itemId, null, true);
        }
        const targetItem = globalAllItems.find(i => String(i.id) === String(itemId));
        if (targetItem && targetItem.isHidden && !(isAdmin && adminModeActive)) {
            window.showModalAlert(t('Item ini disembunyikan oleh admin dan tidak dapat diunduh.', 'This item is hidden by admin and cannot be downloaded.'));
            return;
        }
        if (!forceDownload && targetItem && targetItem.linkStatus === 'dead') {
            window.showDeadLinkModal(targetItem.id, targetItem.title, targetItem.linkLastError || '', url);
            return;
        }
        if (!isValidDownloadUrl(url)) {
            window.showModalAlert(t('File tidak tersedia.', 'File is not available.'));
            return;
        }

        const rawUrl = String(url).trim();
        const hostInfo = classifyHttpDownloadHost(rawUrl);
        const matchedItem = globalAllItems.find(i => String(i.id) === String(itemId) || i.url_file === url);
        const resolvedInfo = resolveItemDownloadInfo(matchedItem, rawUrl);
        const rawExt = resolvedInfo.fileExt;
        const downloadName = resolvedInfo.downloadName;

        // Hosting sementara: tampilkan error spesifik
        if (hostInfo.kind === 'temp_host' && !forceDownload) {
            window.showDeadLinkModal(
                itemId,
                matchedItem ? matchedItem.title : downloadName,
                t('Link kedaluwarsa (hosting sementara), menunggu perbaikan uploader.', 'Link expired (temporary hosting), waiting for uploader update.'),
                rawUrl
            );
            return;
        }

        // Native APK bridge
        if (window.AndroidBridge && typeof window.AndroidBridge.startStreamDownload === 'function') {
            const tObj = registerCompletedTask(itemId, rawUrl, hostInfo.directUrl || rawUrl, downloadName);
            window.AndroidBridge.startStreamDownload(hostInfo.directUrl || rawUrl, downloadName, tObj.id);
            return;
        }

        // =========================================================================
        // JALUR SINKRON 0ms (ZERO AWAIT, ZERO HANG 0.0 MB, ZERO POPUP-BLOCK!)
        // =========================================================================

        // 1. LINK LANGSUNG DIKENAL (Catbox, GitHub Raw, GitHub Releases, download*.mediafire.com)
        if (hostInfo.kind === 'direct') {
            // Cek ekstensi EKSPLISIT dari URL atau metadata item (bukan tebakan kategori Mod->js!)
            const explicitUrlExt = extractFileInfoFromUrlOrName(rawUrl).fileExt;
            const explicitItemExt = normalizeFileExt(matchedItem && matchedItem.fileExt);
            const explicitExt = explicitUrlExt || explicitItemExt;
            const isExplicitTextScript = ['js', 'json', 'txt'].includes(explicitExt);

            if (isExplicitTextScript && apiDownloadStatus === 'up') {
                // Gunakan /api/download agar .js terunduh dengan nama & ekstensi asli (file >= 4 MB otomatis 302 Redirect!)
                const attachUrl = `/api/download?url=${encodeURIComponent(rawUrl)}&name=${encodeURIComponent(downloadName)}&ext=${encodeURIComponent(explicitExt)}`;
                registerCompletedTask(itemId, rawUrl, attachUrl, downloadName);
                triggerNativeBrowserDownload(attachUrl, downloadName, { useIframe: true });
                window.showToast(t('Unduhan dimulai di browser.', 'Download started in browser.'), 'success');
                return;
            }

            // Semua file biner/besar (.modpkg, .mcpack, .mcworld, .zip, .apk, Catbox, GitHub Releases) -> LANGSUNG buka URL asli!
            registerCompletedTask(itemId, rawUrl, rawUrl, downloadName);
            triggerNativeBrowserDownload(rawUrl, downloadName, { useIframe: false, useNewTab: true });
            window.showToast(t('Unduhan dimulai di browser.', 'Download started in browser.'), 'success');
            return;
        }

        // 2. GOOGLE DRIVE -> uc?export=download&id=ID&confirm=t (SINKRON 0ms)
        if (hostInfo.kind === 'gdrive') {
            const gUrl = hostInfo.directUrl || rawUrl;
            registerCompletedTask(itemId, rawUrl, gUrl, downloadName);
            triggerNativeBrowserDownload(gUrl, downloadName, { useIframe: false, useNewTab: true });
            window.showToast(t('Memulai unduhan Google Drive di browser.', 'Starting Google Drive download in browser.'), 'success');
            return;
        }

        // 3. DROPBOX -> dl=1 (SINKRON 0ms)
        if (hostInfo.kind === 'dropbox') {
            const dbxUrl = hostInfo.directUrl || rawUrl;
            registerCompletedTask(itemId, rawUrl, dbxUrl, downloadName);
            triggerNativeBrowserDownload(dbxUrl, downloadName, { useIframe: false, useNewTab: true });
            window.showToast(t('Memulai unduhan Dropbox di browser.', 'Starting Dropbox download in browser.'), 'success');
            return;
        }

        // 4. MEGA / TERABOX / HOST MANUAL -> BUKA TAB BARU SINKRON + PETUNJUK (0ms)
        if (hostInfo.kind === 'manual_tab') {
            registerCompletedTask(itemId, rawUrl, rawUrl, downloadName);
            window.showToast(t('Host ini memerlukan unduhan langsung di halaman aslinya. Halaman dibuka di tab baru.', 'This host requires downloading on its own page. Opening in a new tab.'), 'info');
            openNewTabWithFallback(rawUrl, matchedItem ? matchedItem.title : downloadName);
            return;
        }

        // =========================================================================
        // 5. MEDIAFIRE & HOST HALAMAN LAINNYA -> RESOLVE VIA /api/download?resolve=1
        //    (Jika Function belum aktif di Cloudflare, langsung buka tab sinkron 0ms!)
        // =========================================================================
        if (apiDownloadStatus === 'down') {
            registerCompletedTask(itemId, rawUrl, rawUrl, downloadName);
            window.showToast(t('Membuka halaman unduhan asli di tab baru.', 'Opening original download page in a new tab.'), 'info');
            openNewTabWithFallback(rawUrl, matchedItem ? matchedItem.title : downloadName);
            return;
        }

        // Cegah double-tap saat resolve sedang berjalan (maks 6 detik)
        const existingActive = Array.from(tasks.values()).find(
            t => t.status === 'downloading' && (String(t.itemId) === String(itemId) || t.rawUrl === rawUrl)
        );
        if (existingActive) return;

        const taskId = 'dl_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
        const task = {
            id: taskId,
            itemId: itemId || taskId,
            rawUrl,
            finalUrl: rawUrl,
            fileName: downloadName,
            loaded: 0,
            total: 0,
            pct: 0,
            speed: 0,
            status: 'downloading',
            cancelled: false,
            errorMsg: '',
            startedAt: Date.now(),
            abortFn: null
        };
        tasks.set(taskId, task);
        order.unshift(taskId);
        if (triggerBtn) triggerBtn.setAttribute('data-dl-item-id', String(task.itemId));
        syncBoundButtons(task);
        renderDownloadsScreen();

        // Watchdog anti-macet 8 detik: task TIDAK PERNAH bisa terjebak di 'downloading' selamanya
        const safetyTimer = setTimeout(() => {
            if (task.status === 'downloading') {
                task.status = 'done';
                task.pct = 100;
                syncBoundButtons(task);
                renderDownloadsScreen();
            }
        }, 8000);

        try {
            const resolved = await callResolveEndpoint(rawUrl, downloadName, rawExt, true);
            clearTimeout(safetyTimer);
            if (task.cancelled) return;

            if (resolved && !resolved.unavailable) {
                if (!resolved.ok) {
                    task.status = 'error';
                    const errCode = String(resolved.code || '');
                    const errText = errCode === 'LINK_EXPIRED'
                        ? t('Link kedaluwarsa.', 'Link expired.')
                        : (errCode === 'FILE_NOT_FOUND'
                            ? t('File tidak ditemukan di server hosting.', 'File not found on hosting server.')
                            : (resolved.error || t('Host menolak unduhan otomatis.', 'Host rejected automated download.')));
                    task.errorMsg = errText;
                    syncBoundButtons(task);
                    renderDownloadsScreen();
                    if (errCode === 'FILE_NOT_FOUND' || errCode === 'LINK_EXPIRED') {
                        flagItemBrokenFromClient(task.itemId, errText);
                    }
                    window.showDeadLinkModal(task.itemId, matchedItem ? matchedItem.title : task.fileName, errText, rawUrl);
                    return;
                }

                if (resolved.mode === 'manual_tab') {
                    task.finalUrl = resolved.url || rawUrl;
                    task.pct = 100;
                    task.status = 'done';
                    syncBoundButtons(task);
                    renderDownloadsScreen();
                    openNewTabWithFallback(task.finalUrl, matchedItem ? matchedItem.title : task.fileName, resolved.hint || '');
                    return;
                }

                // Sukses resolve link langsung (contoh: https://downloadXXXX.mediafire.com/...)!
                const finalDirectUrl = resolved.url || rawUrl;
                const bestName = resolved.filename
                    ? resolveItemDownloadInfo({ ...(matchedItem || {}), fileName: resolved.filename, fileExt: rawExt }, finalDirectUrl).downloadName
                    : downloadName;
                task.finalUrl = finalDirectUrl;
                task.fileName = bestName;
                task.pct = 100;
                task.status = 'done';
                syncBoundButtons(task);
                renderDownloadsScreen();

                // download*.mediafire.com mengirim Content-Disposition: attachment -> gunakan hidden iframe (TIDAK terblokir popup blocker Chrome Android!)
                const isAttachmentHost = /^https?:\/\/download\d*\.mediafire\.com\//i.test(finalDirectUrl);
                if (isAttachmentHost) {
                    triggerNativeBrowserDownload(finalDirectUrl, bestName, { useIframe: true });
                    window.showToast(t('Unduhan MediaFire dimulai di browser!', 'MediaFire download started in browser!'), 'success');
                } else {
                    openNewTabWithFallback(finalDirectUrl, bestName);
                }
                return;
            }

            // Fallback bila /api/download tidak aktif: buka link asli via 1-tap modal bila popup terblokir
            task.finalUrl = rawUrl;
            task.pct = 100;
            task.status = 'done';
            syncBoundButtons(task);
            renderDownloadsScreen();
            openNewTabWithFallback(rawUrl, matchedItem ? matchedItem.title : downloadName, t('Ketuk tombol di bawah untuk membuka halaman unduhan asli.', 'Tap below to open the original download page.'));
        } catch {
            clearTimeout(safetyTimer);
            task.finalUrl = rawUrl;
            task.pct = 100;
            task.status = 'done';
            syncBoundButtons(task);
            renderDownloadsScreen();
            openNewTabWithFallback(rawUrl, matchedItem ? matchedItem.title : downloadName);
        }
    }

    function cancel(taskId) {
        const taskObj = tasks.get(taskId);
        if (!taskObj) return;
        taskObj.cancelled = true;
        taskObj.status = 'cancelled';
        taskObj.errorMsg = t('Dibatalkan', 'Cancelled');
        if (typeof taskObj.abortFn === 'function') {
            try { taskObj.abortFn(); } catch {}
        }
        syncBoundButtons(taskObj);
        renderDownloadsScreen();
    }

    function retry(taskId) {
        const taskObj = tasks.get(taskId);
        if (!taskObj) return;
        start(taskObj.rawUrl, taskObj.itemId, null, true);
    }

    function clearFinished() {
        for (let i = order.length - 1; i >= 0; i--) {
            const tid = order[i];
            const taskObj = tasks.get(tid);
            if (!taskObj || taskObj.status !== 'downloading') {
                tasks.delete(tid);
                order.splice(i, 1);
            }
        }
        renderDownloadsScreen();
    }

    function syncAllVisibleButtons() {
        tasks.forEach(taskObj => {
            if (taskObj.status === 'downloading') syncBoundButtons(taskObj);
        });
    }

    function pruneExpiredFinished(maxAgeMs = 24 * 60 * 60 * 1000, maxKeep = 20) {
        const now = Date.now();
        let keptFinished = 0;
        let removedAny = false;
        for (let i = 0; i < order.length; ) {
            const tid = order[i];
            const taskObj = tasks.get(tid);
            if (!taskObj) {
                order.splice(i, 1);
                continue;
            }
            if (taskObj.status !== 'downloading') {
                keptFinished++;
                if ((now - (taskObj.startedAt || 0) > maxAgeMs) || keptFinished > maxKeep) {
                    tasks.delete(tid);
                    order.splice(i, 1);
                    removedAny = true;
                    continue;
                }
            }
            i++;
        }
        if (removedAny) renderDownloadsScreen();
    }

    return { start, cancel, retry, clearFinished, pruneExpiredFinished, renderDownloadsScreen, syncAllVisibleButtons, probeApiDownloadOnce };
})();
window.DownloadManager = DownloadManager;

const DOWNLOAD_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const localDownloadCooldownMap = new Map();

function formatCompactCount(num) {
    const n = Math.max(0, Math.floor(Number(num) || 0));
    if (n < 1000) return String(n);
    if (n < 1000000) {
        const val = (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '');
        return currentLang === 'id' ? val.replace('.', ',') + 'rb' : val + 'k';
    }
    const val = (n / 1000000).toFixed(1).replace(/\.0$/, '');
    return currentLang === 'id' ? val.replace('.', ',') + 'jt' : val + 'M';
}

function updateSingleItemDownloadCountUI(itemId) {
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item) return;
    const cnt = Math.max(0, Math.floor(Number(item.downloadCount) || 0));
    const formatted = formatCompactCount(cnt);
    const sel = `[data-dl-count-item-id="${CSS.escape(String(itemId))}"]`;
    document.querySelectorAll(sel).forEach(el => {
        const sp = el.querySelector('span');
        if (sp) sp.textContent = formatted;
    });
    updateMyProfileStats();
}

// Pencatatan jumlah download atomik 1x per user per item per 24 jam (non-blocking, rollback bila gagal)
async function recordItemDownload(itemId) {
    if (!currentUser || !itemId || String(itemId).startsWith('git_')) return;
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item) return;
    const catLow = String(item.category || '').trim().toLowerCase();
    if (catLow === 'server' || catLow === 'artikel') return;

    const uid = currentUser.uid;
    const cacheKey = `${itemId}:${uid}`;
    const lastLocal = localDownloadCooldownMap.get(cacheKey) || 0;
    if (lastLocal > 0 && (Date.now() - lastLocal < DOWNLOAD_COOLDOWN_MS)) return;

    try {
        const markerSnap = await get(ref(db, `downloads/${itemId}/${uid}`));
        if (markerSnap.exists()) {
            const prevTs = Number(markerSnap.val()) || 0;
            if (prevTs > 0 && (Date.now() - prevTs < DOWNLOAD_COOLDOWN_MS)) {
                localDownloadCooldownMap.set(cacheKey, prevTs);
                return;
            }
        }
    } catch (readErr) {
        // Lanjut ke percobaan tulis atomik; RTDB rules tetap menegakkan aturan 24 jam
    }

    const origCount = Math.max(0, Math.floor(Number(item.downloadCount) || 0));
    let committed = false;
    let lastError = null;

    for (let attempt = 0; attempt < 3; attempt++) {
        let baseCount = origCount;
        try {
            const freshSnap = await get(ref(db, `items_public/${itemId}/downloadCount`));
            baseCount = freshSnap.exists() ? Math.max(0, Math.floor(Number(freshSnap.val()) || 0)) : 0;
        } catch {}

        const targetCount = baseCount + 1;
        const atomicPatch = {
            [`items_public/${itemId}/downloadCount`]: targetCount,
            [`downloads/${itemId}/${uid}`]: serverTimestamp()
        };
        try {
            await update(ref(db), atomicPatch);
            localDownloadCooldownMap.set(cacheKey, Date.now());
            item.downloadCount = targetCount;
            const dyn = dynamicItemsMap.get(itemId);
            if (dyn) dyn.downloadCount = targetCount;
            enqueueRealtimeDomOp(`dl_${itemId}`, () => updateSingleItemDownloadCountUI(itemId));
            committed = true;
            break;
        } catch (err) {
            lastError = err;
            const msg = String(err?.code || err?.message || '').toLowerCase();
            // Cek ulang apakah gagal karena cooldown 24 jam (bukan konflik konkurensi)
            try {
                const mCheck = await get(ref(db, `downloads/${itemId}/${uid}`));
                if (mCheck.exists() && (Date.now() - (Number(mCheck.val()) || 0) < DOWNLOAD_COOLDOWN_MS)) {
                    localDownloadCooldownMap.set(cacheKey, Number(mCheck.val()) || Date.now());
                    return;
                }
            } catch {}
            if (!msg.includes('permission')) break;
        }
    }

    if (!committed && lastError) {
        console.error('[recordItemDownload] Gagal mencatat download:', lastError?.code || 'ERR', lastError);
        // Pastikan tidak menampilkan +1 palsu
        item.downloadCount = origCount;
        updateSingleItemDownloadCountUI(itemId);
    }
}

window.handleDownloadById = (itemId, event, forceDownload = false) => {
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item || !item.url_file) {
        window.showModalAlert(t('File tidak tersedia.', 'File is not available.'));
        return;
    }
    return window.handleDownload(item.url_file, item.id, event, forceDownload);
};

window.openDownloadsScreen = () => {
    window.switchScreen('screen-downloads');
    DownloadManager.renderDownloadsScreen();
};

window.handleDownload = async (url, itemId, event, forceDownload = false) => {
    if (!currentUser) {
        window.openDialog('dialog-guest-download');
        return;
    }
    const matchedItem = globalAllItems.find(i => String(i.id) === String(itemId) || i.url_file === url) || null;
    if (matchedItem && matchedItem.isHidden && !(isAdmin && adminModeActive)) {
        window.showModalAlert(t('Item ini disembunyikan oleh admin dan tidak dapat diunduh.', 'This item is hidden by admin and cannot be downloaded.'));
        return;
    }
    if (!isValidDownloadUrl(url)) {
        window.showModalAlert(t('File tidak tersedia.', 'File is not available.'));
        return;
    }
    if (!forceDownload && !allowClientAction('download_' + (itemId || url.slice(0, 64)), 900)) return;

    const rawTarget = (event && event.currentTarget)
        || (event && event.target && event.target.closest ? event.target.closest('button') : null)
        || (typeof window !== 'undefined' && window.event && window.event.currentTarget)
        || document.getElementById('detail-download-btn');

    // JALUR 1: FILE TERSIMPAN LANGSUNG DI DATABASE (file://items_files/... | blob://item_blobs/... | data:...)
    // Dikecualikan sepenuhnya dari pemeriksa link, proxy, dan modal "Link Bermasalah"
    if (isDirectStoredFile(url)) {
        let resolvedDataUrl = String(url).trim();
        let storedFileName = matchedItem?.fileName || '';
        let storedFileExt = matchedItem?.fileExt || '';

        if (isStoredFileRefUrl(resolvedDataUrl)) {
            const isNewStore = isItemsFilesRefUrl(resolvedDataUrl);
            const refId = resolvedDataUrl.replace('file://items_files/', '').replace('blob://item_blobs/', '').trim();
            TopLoader.start();
            try {
                const readItemsFilesChildren = async (rid) => {
                    const [fdRes, fnRes, feRes] = await Promise.allSettled([
                        get(ref(db, `items_files/${rid}/fileData`)),
                        get(ref(db, `items_files/${rid}/fileName`)),
                        get(ref(db, `items_files/${rid}/fileExt`))
                    ]);
                    if (fdRes.status === 'rejected') {
                        const code = String(fdRes.reason?.code || '').toLowerCase();
                        if (code.includes('permission')) {
                            const pe = new Error('PERMISSION_DENIED');
                            pe.code = 'PERMISSION_DENIED';
                            throw pe;
                        }
                        return null;
                    }
                    if (!fdRes.value.exists() || !fdRes.value.val()) return null;
                    return {
                        fileData: fdRes.value.val(),
                        fileName: (fnRes.status === 'fulfilled' && fnRes.value.exists()) ? fnRes.value.val() : '',
                        fileExt: (feRes.status === 'fulfilled' && feRes.value.exists()) ? feRes.value.val() : ''
                    };
                };
                const readItemBlobsNode = async (rid) => {
                    const bSnap = await get(ref(db, `item_blobs/${rid}`));
                    if (!bSnap.exists() || !bSnap.val()?.fileData) return null;
                    const bv = bSnap.val();
                    return {
                        fileData: bv.fileData,
                        fileName: bv.fileName || '',
                        fileExt: bv.fileExt || ''
                    };
                };

                let nodeVal = null;
                if (isNewStore) {
                    nodeVal = await readItemsFilesChildren(refId).catch((e) => {
                        if (e?.code === 'PERMISSION_DENIED') throw e;
                        return null;
                    });
                    if (!nodeVal) {
                        nodeVal = await readItemBlobsNode(refId).catch(() => null);
                    }
                } else {
                    nodeVal = await readItemBlobsNode(refId).catch(() => null);
                    if (!nodeVal) {
                        nodeVal = await readItemsFilesChildren(refId).catch((e) => {
                            if (e?.code === 'PERMISSION_DENIED') throw e;
                            return null;
                        });
                    }
                }

                if (!nodeVal || !nodeVal.fileData) {
                    window.showModalAlert(t('File tidak ditemukan di database.', 'File not found in database.'));
                    return;
                }
                resolvedDataUrl = String(nodeVal.fileData);
                if (!storedFileName && nodeVal.fileName) storedFileName = nodeVal.fileName;
                if (!storedFileExt && nodeVal.fileExt) storedFileExt = nodeVal.fileExt;
            } catch (bErr) {
                console.error('[handleDownload:DBFile]', bErr);
                if (bErr?.code === 'PERMISSION_DENIED' || String(bErr?.code || '').toLowerCase().includes('permission')) {
                    window.showModalAlert(t('Akses file dibatasi aturan database. Pastikan Anda sudah masuk.', 'File access restricted by database rules. Make sure you are signed in.'));
                } else {
                    window.showModalAlert(t('Gagal memuat file dari database. Periksa koneksi lalu coba lagi.', 'Failed to load file from database. Check your connection and try again.'));
                }
                return;
            } finally {
                TopLoader.done();
            }
        }

        if (!isDataUrl(resolvedDataUrl)) {
            window.showModalAlert(t('File rusak, hubungi admin.', 'File is corrupted, please contact admin.'));
            return;
        }

        const itemWithMeta = matchedItem
            ? { ...matchedItem, fileName: matchedItem.fileName || storedFileName, fileExt: matchedItem.fileExt || storedFileExt }
            : { fileName: storedFileName, fileExt: storedFileExt };
        const rInfo = resolveItemDownloadInfo(itemWithMeta, resolvedDataUrl);

        TopLoader.start();
        try {
            if (window.AndroidBridge && typeof window.AndroidBridge.saveBase64File === 'function') {
                window.AndroidBridge.saveBase64File(resolvedDataUrl, rInfo.downloadName);
            } else {
                await window.downloadBase64File(resolvedDataUrl, rInfo.downloadName, rInfo.fileExt);
            }
            if (itemId) { recordItemDownload(itemId).catch(() => {}); }
        } catch (decErr) {
            console.error('[handleDownload:DataURL]', decErr);
            window.showModalAlert(t('File rusak, hubungi admin.', 'File is corrupted, please contact admin.'));
        } finally {
            TopLoader.done();
        }
        return;
    }

    // JALUR 2: LINK HTTP / HTTPS BIASA (bila dilaporkan bermasalah, tampilkan modal dengan opsi "Tetap Unduh")
    if (!forceDownload && matchedItem && (matchedItem.linkStatus === 'dead' || matchedItem.linkStatus === 'broken')) {
        window.showDeadLinkModal(matchedItem.id, matchedItem.title);
        return;
    }

    // Catat download secara non-blocking sesuai aturan 1x/user/item/24 jam
    if (itemId) { recordItemDownload(itemId).catch(() => {}); }
    DownloadManager.start(url, itemId, rawTarget || null, forceDownload);
};

window.closeBottomSheet = () => {
    document.getElementById('bottom-sheet-overlay')?.classList.remove('active');
    ScrollLock.unlock('bottom-sheet');
    syncUnderlayInertState();
    popAndRestoreFocus();
};

let drawerSavedScrollY = 0;

function updateBottomNavState(screenId) {
    const navBar = document.getElementById('main-bottom-nav');
    const slider = document.getElementById('bottom-nav-slider');
    if (!navBar) return;

    const showNavScreens = new Set(['screen-home', 'screen-add', 'screen-profile', 'screen-downloads', 'screen-article-container', 'screen-detail-container']);
    if (!showNavScreens.has(screenId)) {
        navBar.classList.add('hidden');
        return;
    }
    navBar.classList.remove('hidden');

    const navMap = {
        'screen-home': { btnId: 'nav-btn-home', index: 0 },
        'screen-article-container': { btnId: 'nav-btn-home', index: 0 },
        'screen-detail-container': { btnId: 'nav-btn-home', index: 0 },
        'screen-add': { btnId: 'nav-btn-upload', index: 1 },
        'screen-profile': { btnId: 'nav-btn-profile', index: 3 }
    };

    navBar.querySelectorAll('.nav-item').forEach(btn => btn.classList.remove('active'));
    const activeInfo = navMap[screenId];
    if (activeInfo) {
        document.getElementById(activeInfo.btnId)?.classList.add('active');
        if (slider) {
            slider.style.opacity = '1';
            slider.style.transform = `translateX(${activeInfo.index * 100}%)`;
        }
    } else if (slider) {
        slider.style.opacity = '0';
    }
}

const screenScrollPositions = {};
let activeScreenId = 'screen-home';

window.switchScreen = (id) => {
    if (activeScreenId) {
        screenScrollPositions[activeScreenId] = window.scrollY || 0;
    }
    if (id !== 'screen-home') {
        abortAllPendingServerPings();
    }

    window.closeAllDrawers();
    window.closeBottomSheet();
    window.closeHalfFilePicker();
    ScrollLock.resetAll();

    document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));

    const el = document.getElementById(id);
    if (el) {
        el.classList.remove('hidden');
        activeScreenId = id;
        const savedY = (id === 'screen-home' || id === 'screen-profile') ? (screenScrollPositions[id] || 0) : 0;
        window.scrollTo(0, savedY);
        const hashMap = { 'screen-home': '#home', 'screen-add': '#upload', 'screen-profile': '#profile', 'screen-admin': '#admin', 'screen-downloads': '#downloads' };
        if (hashMap[id] && window.location.hash !== hashMap[id]) {
            try { history.replaceState(null, '', hashMap[id]); } catch {}
        }
    }

    updateBottomNavState(id);

    // Lepas listener khusus Admin jika pengguna meninggalkan Panel Admin agar hemat memori & bandwidth
    if (id !== 'screen-admin') {
        detachAdminListeners();
    }

    if (id !== 'screen-admin' && typeof unmountBulkUploadUI === 'function') {
        unmountBulkUploadUI();
    }
    if (id === 'screen-add') {
        if (typeof mountSharedUploadFormToSingle === 'function') mountSharedUploadFormToSingle();
        const wrap = document.getElementById('selected-category-text-wrap');
        if (wrap && wrap.innerHTML === '') window.selectCategoryForm('Mod');
        restoreAddFormDraft();
    } else if (id === 'screen-profile') {
        if (currentUser) loadNotifications();
        const hasActiveTab = Boolean(document.querySelector('#screen-profile .profile-content-section.active'));
        if (!hasActiveTab && window.innerWidth / (window.uiZoom || 1) >= 900) {
            window.switchProfileTab('content', false);
        }
    } else if (id === 'screen-admin') {
        if (isAdmin && adminModeActive) {
            const hashMatch = (window.location.hash || '').match(/^#admin\/([a-z]+)/);
            const initTab = hashMatch ? hashMatch[1] : activeAdminTab;
            window.switchAdminTab(initTab, true);
        }
    } else if (id === 'screen-home') {
        if (authResolved) {
            if (!coreRealtimeListenersBound) fetchAllItemsAndRender();
            else checkLatestPublicItemSync(false);
        }
        startBannerAutoSlide();
    } else if (id === 'screen-downloads') {
        DownloadManager.renderDownloadsScreen();
    }
    if (id !== 'screen-home') {
        stopBannerAutoSlide();
    }
    syncServerPollingLifecycle();
    if (id !== 'screen-detail-container') {
        if (detailItemLiveRef) { try { off(detailItemLiveRef); } catch {} detailItemLiveRef = null; }
        document.getElementById('screen-detail-container')?.classList.remove('active');
        if (currentCommentRef) { try { off(currentCommentRef); } catch {} currentCommentRef = null; }
        currentDetailItemId = null;
    }
    if (id !== 'screen-article-container') {
        if (currentArticleCommentRef) { try { off(currentArticleCommentRef); } catch {} currentArticleCommentRef = null; }
        currentArticleId = null;
    }
    TopLoader.start();
    requestAnimationFrame(() => TopLoader.done());
    DownloadManager.syncAllVisibleButtons();
};

window.requireLoginAndSwitch = async (id) => {
    // Jika user sudah login atau snapshot sesi lokal ada, langsung buka halaman 0ms tanpa menunggu RTDB!
    if (currentUser || initialUserSnapshot) {
        window.switchScreen(id);
        return;
    }
    if (!authResolved) {
        TopLoader.start();
        try {
            await Promise.race([authReady, new Promise(r => setTimeout(r, 1500))]);
        } finally {
            TopLoader.done();
        }
    }
    if (currentUser || initialUserSnapshot) {
        window.switchScreen(id);
    } else {
        window.showModalAlert(currentLang === 'id' ? "Silakan masuk untuk mengakses halaman ini." : "Please login to access this page.");
        window.switchScreen('screen-login');
    }
};

window.toggleDrawer = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const isAct = el.classList.contains('active');
    window.closeAllDrawers();
    if (!isAct) {
        el.classList.add('active');
        document.getElementById('drawer-overlay')?.classList.add('active');
        ScrollLock.lock('drawer');
    }
};

window.closeAllDrawers = () => {
    document.querySelectorAll('.side-drawer').forEach(el => el.classList.remove('active'));
    document.getElementById('drawer-overlay')?.classList.remove('active');
    ScrollLock.unlock('drawer');
};

// Blokir sentuhan/scroll menembus overlay saat sidebar terbuka & matikan popup salin/bagikan long-press
document.addEventListener('DOMContentLoaded', () => {
    const overlay = document.getElementById('drawer-overlay');
    if (overlay) {
        overlay.addEventListener('touchmove', (e) => {
            if (overlay.classList.contains('active')) {
                e.preventDefault();
            }
        }, { passive: false });
    }
});

window.addEventListener('contextmenu', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
        return;
    }
    e.preventDefault();
});

const categoryOptions = ['Mod', 'Texture', 'Map', 'Launcher', 'Plugin Server', 'MCPE and Craftman', 'Server'];

window.openCategorySheet = () => {
    const opts = document.getElementById('sheet-options');
    if (opts) opts.innerHTML = '';
    const currentWrap = document.getElementById('selected-category-text-wrap')?.querySelector('span');
    const current = currentWrap ? currentWrap.innerText.trim() : 'Mod';
    if (opts) {
        categoryOptions.forEach(cat => {
            const isSel = cat === current;
            const checkSVG = isSel ? `<svg class="sheet-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>` : '';
            opts.innerHTML += `<div class="sheet-option ${isSel ? 'selected' : ''}" onclick="window.selectCategoryForm('${cat}')"><div class="flex items-center" style="gap:10px;">${catIcons[cat]} <span>${cat}</span></div> ${checkSVG}</div>`;
        });
    }
    document.getElementById('bottom-sheet-overlay')?.classList.add('active');
    ScrollLock.lock('bottom-sheet');
};

window.selectCategoryForm = (cat) => {
    cat = (cat || 'Mod').trim(); 
    const wrap = document.getElementById('selected-category-text-wrap');
    if (wrap) wrap.innerHTML = `${getSafeIcon(cat)} <span>${cat}</span>`;
    window.closeBottomSheet();
    
    const ws = document.getElementById('wrapper-title-standard'); 
    const wsrv = document.getElementById('wrapper-title-server'); 
    const wf = document.getElementById('form-file-container');
    const fileImg = document.getElementById('file-img');
    const labelImg = document.getElementById('label-img-preview');
    const inputImg = document.getElementById('add-img');
    
    if (cat === 'Server') { 
        if (ws) ws.classList.add('hidden'); 
        if (wsrv) wsrv.classList.remove('hidden'); 
        if (wf) wf.classList.add('hidden'); 
        if (fileImg) fileImg.accept = "image/*, video/mp4, video/webm";
        if (inputImg) inputImg.placeholder = currentLang === 'id' ? "URL Gambar / GIF / Video..." : "Image / GIF / Video URL...";
        if (labelImg) labelImg.innerHTML = `<span data-i18n="lbl_img">${currentLang === 'id' ? 'Gambar / Banner Server*' : 'Server Banner*'}</span> <span style="font-weight:normal; font-size:10px; display:block;">(Max 8MB, GIF/Video support, rasio 468x60)</span>`;
    } else { 
        if (ws) ws.classList.remove('hidden'); 
        if (wsrv) wsrv.classList.add('hidden'); 
        if (wf) wf.classList.remove('hidden'); 
        if (fileImg) fileImg.accept = "image/jpeg, image/png, image/webp";
        if (inputImg) inputImg.placeholder = currentLang === 'id' ? "URL Gambar..." : "Image URL...";
        if (labelImg) labelImg.innerHTML = `<span data-i18n="lbl_img">${currentLang === 'id' ? 'Gambar Preview*' : 'Preview Image*'}</span> <span style="font-weight:normal; font-size:10px; display:block;">(Max 5MB, format JPG/PNG/WEBP)</span>`;
        const fileLimitHint = document.getElementById('file-limit-hint');
        if (fileLimitHint) {
            const maxF = uploadLimitsConfig.maxFileMB || 5;
            fileLimitHint.innerText = (cat === 'MCPE and Craftman')
                ? t('(Gunakan link download untuk APK)', '(Use a download link for APK)')
                : `(Max ${maxF}MB)`;
        }
    }
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('category');
};

let activeVersionTarget = 'add';
let activeCountryTarget = 'add';

function openGenericBottomSheet(titleText, triggerEl = null) {
    pushFocusTrigger(triggerEl);
    const titleEl = document.getElementById('sheet-title');
    if (titleEl && titleText) titleEl.textContent = titleText;
    const ov = document.getElementById('bottom-sheet-overlay');
    if (ov) {
        ov.classList.add('active');
        ScrollLock.lock('bottom-sheet');
        syncUnderlayInertState();
        focusTopContainer(ov);
    }
}

window.openEditCategorySheet = (triggerEl = null) => {
    if (!isAdmin || !adminModeActive) return;
    const opts = document.getElementById('sheet-options');
    const current = (document.getElementById('edit-item-category')?.value || 'Mod').trim();
    if (opts) {
        opts.innerHTML = categoryOptions.map(cat => {
            const isSel = cat === current;
            const checkSVG = isSel ? `<svg class="sheet-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>` : '';
            return `<button type="button" class="sheet-option ${isSel ? 'selected' : ''}" onclick="window.selectEditCategory('${cat}')"><div class="flex items-center" style="gap:10px;">${catIcons[cat]} <span>${cat}</span></div> ${checkSVG}</button>`;
        }).join('');
    }
    openGenericBottomSheet(currentLang === 'id' ? 'Ubah Kategori Item' : 'Change Item Category', triggerEl);
};

window.selectEditCategory = (cat) => {
    if (!isAdmin || !adminModeActive) return;
    const cleanCat = categoryOptions.includes(cat) ? cat : 'Mod';
    const catEl = document.getElementById('edit-item-category');
    if (catEl) catEl.value = cleanCat;
    applyEditModalCategoryUI(cleanCat);
    window.closeBottomSheet();
};

window.openVersionSheet = (target = 'add', triggerEl = null) => {
    activeVersionTarget = target === 'admin_edit' ? 'admin_edit' : 'add';
    const opts = document.getElementById('sheet-options');
    const current = activeVersionTarget === 'admin_edit'
        ? (document.getElementById('edit-version-value')?.value || '0.15.10')
        : (document.getElementById('selected-version-text')?.innerText || '0.15.10');
    if (opts) {
        opts.innerHTML = versionOptions.map(ver => {
            const isSel = ver === current;
            const checkSVG = isSel ? `<svg class="sheet-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>` : '';
            return `<button type="button" class="sheet-option ${isSel ? 'selected' : ''}" onclick="window.selectVersionForm('${ver}')"><span>${ver}</span> ${checkSVG}</button>`;
        }).join('');
    }
    openGenericBottomSheet(currentLang === 'id' ? 'Pilih Versi MCPE' : 'Select MCPE Version', triggerEl);
};
window.selectVersionForm = (ver) => {
    if (activeVersionTarget === 'admin_edit') {
        const vVal = document.getElementById('edit-version-value');
        const vTxt = document.getElementById('edit-version-text');
        if (vVal) vVal.value = ver;
        if (vTxt) vTxt.textContent = ver;
    } else {
        const el = document.getElementById('selected-version-text');
        if (el) el.innerText = ver;
        if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('version');
    }
    window.closeBottomSheet();
};

window.openCountrySheet = (target = 'add', triggerEl = null) => {
    activeCountryTarget = target === 'admin_edit' ? 'admin_edit' : 'add';
    const opts = document.getElementById('sheet-options');
    const current = activeCountryTarget === 'admin_edit'
        ? (document.getElementById('edit-server-country-value')?.value || 'Indonesia')
        : (document.getElementById('selected-country-text-wrap')?.querySelector('span')?.innerText.trim() || 'Indonesia');
    if (opts) {
        opts.innerHTML = Object.keys(flagIcons).map(country => {
            const isSel = country === current;
            const checkSVG = isSel ? `<svg class="sheet-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>` : '';
            return `<button type="button" class="sheet-option ${isSel ? 'selected' : ''}" onclick="window.selectCountryForm('${country}')"><div class="flex items-center" style="gap:10px;"><img src="https://flagcdn.com/${flagIcons[country]}.svg" style="width:24px; height:18px; object-fit:contain; border-radius:2px;"><span>${country}</span></div> ${checkSVG}</button>`;
        }).join('');
    }
    openGenericBottomSheet(currentLang === 'id' ? 'Pilih Negara Server' : 'Select Server Country', triggerEl);
};
let activeFileExtTarget = 'add';

window.openFileExtSheet = (target = 'add', triggerEl = null) => {
    activeFileExtTarget = target;
    const opts = document.getElementById('sheet-options');
    const valId = target === 'admin_edit'
        ? 'edit-file-ext-value'
        : (target === 'owner_edit' ? 'owner-edit-file-ext-value' : 'add-file-ext-value');
    const currentVal = normalizeFileExt(document.getElementById(valId)?.value || '');
    if (opts) {
        const cat = target === 'add'
            ? (document.getElementById('selected-category-text-wrap')?.querySelector('span')?.innerText.trim() || 'Mod')
            : (document.getElementById('edit-item-category')?.value || 'Mod');
        opts.innerHTML = extsFor(cat).map(ext => {
            const isSel = ext === currentVal;
            const checkSVG = isSel ? `<svg class="sheet-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>` : '';
            return `<button type="button" class="sheet-option ${isSel ? 'selected' : ''}" onclick="window.selectFileExtOption('${ext}')"><span style="font-family:monospace; font-weight:700;">.${ext}</span> ${checkSVG}</button>`;
        }).join('');
    }
    openGenericBottomSheet(currentLang === 'id' ? 'Pilih Ekstensi File Asli' : 'Select Original File Extension', triggerEl);
};

window.selectFileExtOption = (ext) => {
    const clean = normalizeFileExt(ext);
    if (activeFileExtTarget === 'admin_edit') {
        const vEl = document.getElementById('edit-file-ext-value');
        const tEl = document.getElementById('edit-file-ext-text');
        if (vEl) vEl.value = clean;
        if (tEl) tEl.textContent = clean ? `.${clean}` : 'Auto';
    } else if (activeFileExtTarget === 'owner_edit') {
        const vEl = document.getElementById('owner-edit-file-ext-value');
        const tEl = document.getElementById('owner-edit-file-ext-text');
        if (vEl) vEl.value = clean;
        if (tEl) tEl.textContent = clean ? `.${clean}` : 'Auto';
    } else {
        const vEl = document.getElementById('add-file-ext-value');
        const tEl = document.getElementById('add-file-ext-text');
        const hEl = document.getElementById('add-file-ext-hint');
        if (vEl) vEl.value = clean;
        if (tEl) {
            tEl.textContent = clean ? `.${clean}` : 'Pilih ekstensi';
            tEl.style.color = clean ? 'var(--primary)' : 'var(--text-muted)';
        }
        if (hEl) hEl.textContent = clean ? t('Ekstensi dipilih manual', 'Extension selected manually') : t('Pilih ekstensi file asli', 'Select original file extension');
        if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('fileExt');
    }
    window.closeBottomSheet();
};

function updateLinkDetectBar(target, rawVal) {
    const barId = target === 'admin_edit' ? 'edit-link-detect-bar' : (target === 'owner_edit' ? 'owner-link-detect-bar' : 'add-link-detect-bar');
    const txtId = target === 'admin_edit' ? 'edit-link-detect-text' : (target === 'owner_edit' ? 'owner-link-detect-text' : 'add-link-detect-text');
    const btnId = target === 'admin_edit' ? 'btn-test-edit-link' : (target === 'owner_edit' ? 'btn-test-owner-link' : 'btn-test-add-link');
    const bar = document.getElementById(barId);
    const txt = document.getElementById(txtId);
    const btn = document.getElementById(btnId);
    if (!bar || !txt) return;

    const s = String(rawVal || '').trim();
    if (!s || isDirectStoredFile(s)) {
        bar.classList.add('hidden');
        return;
    }
    if (!isHttpLink(s)) {
        bar.classList.add('hidden');
        return;
    }
    const info = typeof window.classifyHttpDownloadHost === 'function'
        ? window.classifyHttpDownloadHost(s)
        : { kind: 'other', label: t('Link eksternal', 'External link'), badgeClass: 'is-warn' };
    bar.classList.remove('hidden');
    txt.className = `link-detect-badge ${info.badgeClass || ''}`;
    txt.textContent = info.label;
    if (btn) btn.classList.toggle('hidden', info.kind === 'temp_host');
}

window.testFormDownloadLink = async (target = 'add') => {
    const inputId = target === 'admin_edit' ? 'edit-file-url' : (target === 'owner_edit' ? 'owner-edit-file-url' : 'add-file');
    const txtId = target === 'admin_edit' ? 'edit-link-detect-text' : (target === 'owner_edit' ? 'owner-link-detect-text' : 'add-link-detect-text');
    const btnId = target === 'admin_edit' ? 'btn-test-edit-link' : (target === 'owner_edit' ? 'btn-test-owner-link' : 'btn-test-add-link');
    const rawUrl = (document.getElementById(inputId)?.value || '').trim();
    const txtEl = document.getElementById(txtId);
    const btnEl = document.getElementById(btnId);

    if (!isHttpLink(rawUrl)) {
        window.showToast(t('Tempel URL http/https yang valid terlebih dahulu.', 'Paste a valid http/https URL first.'), 'info');
        return;
    }
    if (safeIsTempHostUrl(rawUrl)) {
        if (txtEl) { txtEl.className = 'link-detect-badge is-err'; txtEl.textContent = TEMP_HOST_ERROR_MESSAGE; }
        return;
    }

    setButtonLoading(btnEl, true, t('Menguji...', 'Testing...'));
    try {
        const res = await window.resolveDownloadLinkMeta(rawUrl, '', '');
        if (!res || res.unavailable) {
            const localInfo = window.classifyHttpDownloadHost(rawUrl);
            if (txtEl) {
                txtEl.className = `link-detect-badge ${localInfo.badgeClass}`;
                txtEl.textContent = `${localInfo.label} (${t('format valid', 'valid format')})`;
            }
            return;
        }
        if (!res.ok) {
            if (txtEl) {
                txtEl.className = 'link-detect-badge is-err';
                txtEl.textContent = `${t('Gagal:', 'Failed:')} ${res.error || t('Link bermasalah', 'Link issue')}`;
            }
            return;
        }
        const sizeNote = typeof res.size === 'number' && res.size > 0
            ? ` (${formatBytesLocalized(res.size)})`
            : (typeof res.size === 'string' && res.size ? ` (${res.size})` : '');
        const fnNote = res.filename ? ` • ${res.filename}` : '';
        if (txtEl) {
            txtEl.className = `link-detect-badge ${res.mode === 'manual_tab' ? 'is-warn' : 'is-ok'}`;
            txtEl.textContent = res.mode === 'manual_tab'
                ? `${t('Valid (buka di tab baru)', 'Valid (opens in new tab)')}${fnNote}`
                : `${t('Link aktif!', 'Link active!')}${fnNote}${sizeNote}`;
        }
        // Auto-isi nama & ekstensi jika terdeteksi dari hasil resolve
        if (res.filename) {
            const finfo = extractFileInfoFromUrlOrName(res.filename);
            if (target === 'add') {
                const nEl = document.getElementById('add-file-name-value');
                const vEl = document.getElementById('add-file-ext-value');
                const tEl = document.getElementById('add-file-ext-text');
                if (nEl && !nEl.value) nEl.value = finfo.fileName || res.filename;
                if (finfo.fileExt && vEl && !vEl.value) {
                    vEl.value = finfo.fileExt;
                    if (tEl) { tEl.textContent = `.${finfo.fileExt}`; tEl.style.color = 'var(--primary)'; }
                }
            } else {
                const nId = target === 'admin_edit' ? 'edit-file-name' : 'owner-edit-file-name';
                const vId = target === 'admin_edit' ? 'edit-file-ext-value' : 'owner-edit-file-ext-value';
                const tId = target === 'admin_edit' ? 'edit-file-ext-text' : 'owner-edit-file-ext-text';
                const nEl = document.getElementById(nId);
                const vEl = document.getElementById(vId);
                const tEl = document.getElementById(tId);
                if (nEl && !nEl.value.trim()) nEl.value = finfo.fileName || res.filename;
                if (finfo.fileExt && vEl && !vEl.value) {
                    vEl.value = finfo.fileExt;
                    if (tEl) tEl.textContent = `.${finfo.fileExt}`;
                }
            }
        }
    } finally {
        setButtonLoading(btnEl, false);
    }
};

window.onUploadFileUrlInput = (val) => {
    const info = extractFileInfoFromUrlOrName(val);
    const vEl = document.getElementById('add-file-ext-value');
    const nEl = document.getElementById('add-file-name-value');
    const tEl = document.getElementById('add-file-ext-text');
    const hEl = document.getElementById('add-file-ext-hint');
    if (info.fileName && nEl) nEl.value = info.fileName;
    if (info.fileExt) {
        if (vEl) vEl.value = info.fileExt;
        if (tEl) {
            tEl.textContent = `.${info.fileExt}`;
            tEl.style.color = 'var(--primary)';
        }
        if (hEl) hEl.textContent = `${t('Terdeteksi dari URL:', 'Detected from URL:')} ${info.fileName}`;
    } else if (val && val.trim().startsWith('http')) {
        if (hEl) hEl.textContent = t('URL tanpa ekstensi — pilih ekstensi di bawah atau klik Uji Link', 'URL without extension — choose below or click Test Link');
    }
    updateLinkDetectBar('add', val);
};

window.onEditFileUrlInput = (val, target) => {
    const info = extractFileInfoFromUrlOrName(val);
    const vId = target === 'admin_edit' ? 'edit-file-ext-value' : 'owner-edit-file-ext-value';
    const tId = target === 'admin_edit' ? 'edit-file-ext-text' : 'owner-edit-file-ext-text';
    const nId = target === 'admin_edit' ? 'edit-file-name' : 'owner-edit-file-name';
    if (info.fileExt) {
        const vEl = document.getElementById(vId);
        const tEl = document.getElementById(tId);
        if (vEl) vEl.value = info.fileExt;
        if (tEl) tEl.textContent = `.${info.fileExt}`;
    }
    if (info.fileName) {
        const nEl = document.getElementById(nId);
        if (nEl && !nEl.value.trim()) nEl.value = info.fileName;
    }
    updateLinkDetectBar(target, val);
};

window.selectCountryForm = (country) => {
    const code = flagIcons[country] || 'id';
    const markup = `<img src="https://flagcdn.com/${code}.svg" style="width:20px; height:15px; object-fit:contain; border-radius:2px;"> <span>${country}</span>`;
    if (activeCountryTarget === 'admin_edit') {
        const cv = document.getElementById('edit-server-country-value');
        const cw = document.getElementById('edit-country-text-wrap');
        if (cv) cv.value = country;
        if (cw) cw.innerHTML = markup;
    } else {
        const el = document.getElementById('selected-country-text-wrap');
        if (el) el.innerHTML = markup;
        if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('country');
    }
    window.closeBottomSheet();
};

let allProfilesMap = {};
let allAdminsMap = {};
let allBannedMap = {};
let badgeTierConfig = { tier1: 11, tier2: 21, tier3: 30 };
let badgePerksConfig = {
    baseCommentLimit: 160,
    tier1CommentLimit: 300,
    baseUsernameChangesPerMonth: 1,
    tier1UsernameChangesPerMonth: 2,
    baseDailyUploadLimit: 5,
    tier2DailyUploadLimit: 15,
    tier2MaxPinned: 1,
    tier3MaxPinned: 3
};

function getUserHighestTier(pData) {
    const owned = getUserOwnedTierBadges(pData);
    if (owned.tier3) return 3;
    if (owned.tier2) return 2;
    if (owned.tier1) return 1;
    return 0;
}

function getUserActivePerks(pData, uid = '') {
    const tier = getUserHighestTier(pData);
    const isAdm = uid ? isUidAdmin(uid) : false;
    return {
        tier,
        commentLimit: (isAdm || tier >= 1) ? (badgePerksConfig.tier1CommentLimit || 300) : (badgePerksConfig.baseCommentLimit || 160),
        usernameChangesPerMonth: tier >= 3 ? 4 : (tier >= 1) ? (badgePerksConfig.tier1UsernameChangesPerMonth || 2) : (badgePerksConfig.baseUsernameChangesPerMonth || 1),
        avatarFrameClass: tier === 3 ? 'avatar-frame-tier3' : (tier === 2 ? 'avatar-frame-tier2' : (tier === 1 ? 'avatar-frame-tier1' : '')),
        priorityQueue: isAdm || tier >= 2,
        dailyUploadLimit: (tier >= 2) ? (badgePerksConfig.tier2DailyUploadLimit || 15) : (badgePerksConfig.baseDailyUploadLimit || 5),
        maxPinned: tier >= 3 ? (badgePerksConfig.tier3MaxPinned || 3) : (tier >= 2 ? (badgePerksConfig.tier2MaxPinned || 1) : 0),
        autoPublish: isAdm || tier >= 3,
        shimmerName: tier >= 3
    };
}

// Peta semua tingkat: syarat, keuntungan, dan posisi pengguna sekarang
window.openAbout = () => {
    window.closeAllDrawers();
    document.querySelector('.badge-overlay')?.remove();
    const features = [
        'Mod, texture, map, launcher, dan plugin server MCPE dari komunitas',
        'Status server secara langsung',
        'Chat grup dan pesan pribadi, lengkap dengan stiker',
        'Badge kreator, ring profil, dan kode redeem',
        'Upload bareng tim lewat fitur collab',
        'Aplikasi Android dengan pembaruan langsung di dalam aplikasi'
    ];
    const box = document.createElement('div');
    box.className = 'badge-overlay';
    box.innerHTML = `<div class="badge-window" role="dialog" aria-modal="true" aria-label="Tentang StecyMaster">
        <header>
            <div><b>Tentang StecyMaster</b><small>stecy-master.web.id</small></div>
            <button type="button" class="badge-close" aria-label="Tutup"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
            <div class="badge-points"><strong>200+</strong><span>pengguna aktif di bulan pertama rilis</span></div>
        </header>
        <div class="badge-scroll">
            <section class="tier-card"><b>Apa itu StecyMaster</b><p class="about-text">Forum komunitas Minecraft PE untuk berbagi karya, mengunduh konten, dan ngobrol sesama pemain.</p></section>
            <section class="tier-card base"><b>Fitur</b><ul>${features.map(x => `<li>${x}</li>`).join('')}</ul></section>
            <p class="badge-note">Dikembangkan oleh @Stecymc</p>
        </div>
    </div>`;
    const close = () => { if (!box.isConnected) return; box.remove(); ScrollLock.unlock('about'); };
    box.onclick = (e) => { if (e.target === box || e.target.closest('.badge-close')) close(); };
    document.body.append(box);
    ScrollLock.lock('about');
};

window.openBadgeMap = () => {
    if (!currentUser) return;
    document.querySelector('.badge-overlay')?.remove();
    const { approvedCount, owned, tiers } = getTierClaimState(allProfilesMap[currentUser.uid] || {});
    const current = owned.tier3 ? 3 : owned.tier2 ? 2 : owned.tier1 ? 1 : 0;
    const closed = Date.now() > BADGE_EVENT_END;
    const next = tiers.find(x => !x.claimed);
    const pct = next ? Math.min(100, Math.round(approvedCount / next.req * 100)) : 100;
    const base = [
        `Komentar sampai ${badgePerksConfig.baseCommentLimit || 160} karakter`,
        `Ganti username ${badgePerksConfig.baseUsernameChangesPerMonth || 1}x per 30 hari`,
        `Upload sampai ${badgePerksConfig.baseDailyUploadLimit || 5} item per hari`,
        'Pesan chat sampai 500 karakter'
    ];
    const cards = tiers.map((tier, i) => {
        const meta = getBadgeMeta(tier.id);
        const has = !!owned[tier.id];
        const left = Math.max(0, tier.req - approvedCount);
        const claimable = !closed && tier.claimable;
        const state = has ? 'Dimiliki' : claimable ? 'Siap diklaim' : left ? `Kurang ${left} item` : closed ? 'Event berakhir' : 'Klaim tingkat sebelumnya';
        const perks = buildTierPerksListHTML(tier.id, has).replace(/<div class="badge-perks-title">.*?<\/div>/, '');
        return `<section class="tier-card t${i + 1}${has ? ' has' : ''}${i + 1 === current ? ' now' : ''}">
            <button type="button" class="tier-head" data-detail="${tier.id}">
                <span class="tier-icon">${renderSingleBadgeSVG(tier.id, 'lg')}</span>
                <span class="tier-name"><b>${escapeHtml(meta.name)}</b><small>${escapeHtml(meta.req)}</small></span>
                <em class="${has ? 'ok' : claimable ? 'ready' : ''}">${escapeHtml(state)}</em>
            </button>
            ${has ? '' : `<div class="tier-bar"><i style="width:${Math.min(100, Math.round(approvedCount / tier.req * 100))}%"></i></div>`}
            ${perks}
            ${claimable ? `<button type="button" class="btn btn-primary tier-claim" data-claim="${tier.id}">Klaim badge</button>` : ''}
        </section>`;
    }).join('');
    const box = document.createElement('div');
    box.className = 'badge-overlay';
    box.innerHTML = `<div class="badge-window" role="dialog" aria-modal="true" aria-label="Peta Badge Kreator">
        <header>
            <div><b>Peta Badge Kreator</b><small>${closed ? 'Event klaim sudah berakhir' : `Klaim dibuka sampai ${escapeHtml(formatShortDateOnly(BADGE_EVENT_END))}`}</small></div>
            <button type="button" class="badge-close" aria-label="Tutup"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
            <div class="badge-points"><strong>${approvedCount}</strong><span>${next ? `item disetujui dari ${next.req} untuk tingkat berikutnya` : 'item disetujui, semua tingkat terbuka'}</span></div>
            <div class="tier-bar"><i style="width:${pct}%"></i></div>
        </header>
        <div class="badge-scroll">
            ${cards}
            <section class="tier-card base${current === 0 ? ' now' : ''}"><b>Anggota${current === 0 ? ' (kamu di sini)' : ''}</b><ul>${base.map(x => `<li>${escapeHtml(x)}</li>`).join('')}</ul></section>
            <p class="badge-note">Poin dihitung dari upload yang disetujui, termasuk item collab. Ketuk badge untuk detail.</p>
        </div>
    </div>`;
    const close = () => { if (!box.isConnected) return; box.remove(); ScrollLock.unlock('badge-map'); };
    box.querySelector('.badge-close').onclick = close;
    box.onclick = (e) => {
        if (e.target === box) return close();
        const claim = e.target.closest('[data-claim]');
        const detail = e.target.closest('[data-detail]');
        if (claim) { close(); window.claimTierBadge(claim.dataset.claim); }
        else if (detail) { close(); window.openBadgeDetailSheet(detail.dataset.detail); }
    };
    // latar belakang tidak boleh ikut tergeser
    box.addEventListener('touchmove', (e) => { if (!e.target.closest('.badge-scroll')) e.preventDefault(); }, { passive: false });
    document.body.append(box);
    ScrollLock.lock('badge-map');
};

function getActiveCommentMaxLen() {
    if (!currentUser) return badgePerksConfig.baseCommentLimit || 160;
    const pData = allProfilesMap[currentUser.uid] || {};
    return getUserActivePerks(pData, currentUser.uid).commentLimit;
}

function updateCommentInputMaxLength() {
    const maxLen = getActiveCommentMaxLen();
    [
        ['new-comment-text', 'new-comment-counter'],
        ['article-comment-input', 'article-comment-counter']
    ].forEach(([inId, cId]) => {
        const inEl = document.getElementById(inId);
        const cEl = document.getElementById(cId);
        if (inEl) inEl.setAttribute('maxlength', String(maxLen));
        if (cEl) cEl.textContent = `${(inEl?.value || '').length}/${maxLen}`;
    });
}

function buildTierPerksListHTML(tierId, isUnlocked) {
    const c1 = badgePerksConfig.tier1CommentLimit || 300;
    const u1 = badgePerksConfig.tier1UsernameChangesPerMonth || 2;
    const up2 = badgePerksConfig.tier2DailyUploadLimit || 15;
    const p2 = badgePerksConfig.tier2MaxPinned || 1;
    const p3 = badgePerksConfig.tier3MaxPinned || 3;
    const checkSvg = '<svg viewBox="0 0 24 24" fill="none" stroke-width="2.4"><polyline points="20 6 9 17 4 12"/></svg>';
    const lockSvg = '<svg viewBox="0 0 24 24" fill="none" stroke-width="2.2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

    const t1List = [
        `Batas karakter komentar naik menjadi ${c1} karakter`,
        `Ganti username hingga ${u1}x per 30 hari`,
        'Bingkai avatar perunggu-perak di profil',
        'Tanda Perak dan nama berwarna di grup chat',
        'Pesan chat sampai 1000 karakter (biasanya 500)',
        'Bingkai badge tampil juga di foto profil chat dan komentar',
        'Anti-spam lebih longgar: 10 pesan per 30 detik (biasanya 8)'
    ];
    const t2List = [
        'Semua keuntungan Tingkat 1',
        'Antrean Prioritas: tampil paling atas di review admin',
        `Batas upload harian naik hingga ${up2} item/hari`,
        `Sematkan ${p2} item sebagai Unggulan di profil`,
        'Bingkai avatar perunggu-emas di profil',
        'Tanda Emas dan garis emas di pesan grup',
        'Pesan chat sampai 1500 karakter',
        'Anti-spam lebih longgar: 12 pesan per 30 detik'
    ];
    const t3List = [
        'Ganti username 4x per 30 hari',
        'Semua keuntungan Tingkat 1 & 2',
        'Terbit Otomatis: item langsung tayang tanpa menunggu antrean',
        `Sematkan hingga ${p3} item Unggulan di profil`,
        'Bingkai avatar bersayap diamond & kilau halus nama di profil',
        'Tanda Diamond di pesan grup',
        'Pesan chat sampai 2000 karakter',
        'Anti-spam paling longgar: 15 pesan per 30 detik'
    ];
    const items = tierId === 'tier3' ? t3List : (tierId === 'tier2' ? t2List : t1List);
    const cls = isUnlocked ? '' : ' is-locked';
    const ic = isUnlocked ? checkSvg : lockSvg;
    return `<div class="badge-perks-title">${currentLang === 'id' ? 'Keuntungan' : 'Perks'}</div>` +
        items.map(txt => `<div class="badge-perk-item${cls}">${ic}<span>${escapeHtml(txt)}</span></div>`).join('');
}

function getTodayDateKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}${m}${day}`;
}

function renderProfilePinnedSection(pData) {
    const sec = document.getElementById('profile-pinned-section');
    const listEl = document.getElementById('profile-pinned-list');
    const cntEl = document.getElementById('profile-pinned-count');
    if (!sec || !listEl || !currentUser) return;

    const perks = getUserActivePerks(pData, currentUser.uid);
    const rawPinned = pData?.pinnedItems;
    const pinnedIds = Array.isArray(rawPinned)
        ? rawPinned.filter(Boolean)
        : (rawPinned && typeof rawPinned === 'object' ? Object.values(rawPinned).filter(Boolean) : []);
    const activePinned = pinnedIds.slice(0, perks.maxPinned)
        .map(id => globalAllItems.find(i => String(i.id) === String(id) && i.uid === currentUser.uid))
        .filter(Boolean);

    if (perks.maxPinned <= 0 || activePinned.length === 0) {
        sec.classList.add('hidden');
        return;
    }
    sec.classList.remove('hidden');
    if (cntEl) cntEl.textContent = `${activePinned.length}/${perks.maxPinned}`;
    listEl.innerHTML = activePinned.map(it => `
        <div class="pinned-item-mini-card" onclick="window.openDetail('${it.id}')">
            <img src="${it.url_img}" alt="" loading="lazy" decoding="async" onerror="this.src=window.BROKEN_IMG_PLACEHOLDER">
            <div class="pinned-item-mini-info">
                <div class="pinned-item-mini-title">${escapeHtml(it.title)}</div>
                <div class="pinned-item-mini-sub">${escapeHtml(it.category || '')} &bull; ${formatCompactCount(it.downloadCount || 0)} ${currentLang === 'id' ? 'unduhan' : 'downloads'}</div>
            </div>
            <button type="button" class="btn btn-secondary" style="width:auto; padding:4px 8px; font-size:10.5px; min-height:28px;" onclick="event.stopPropagation(); window.togglePinItem('${it.id}')">Lepas</button>
        </div>`).join('');
}

window.togglePinItem = async (itemId) => {
    if (!currentUser || !itemId) return;
    const pData = allProfilesMap[currentUser.uid] || {};
    const perks = getUserActivePerks(pData, currentUser.uid);
    if (perks.maxPinned <= 0) {
        window.showToast('Sematkan item Unggulan membutuhkan Badge Tingkat 2 atau 3.', 'error');
        return;
    }
    const rawPinned = pData?.pinnedItems;
    let list = Array.isArray(rawPinned)
        ? rawPinned.filter(Boolean)
        : (rawPinned && typeof rawPinned === 'object' ? Object.values(rawPinned).filter(Boolean) : []);

    const idx = list.indexOf(itemId);
    if (idx >= 0) {
        list.splice(idx, 1);
    } else {
        if (list.length >= perks.maxPinned) {
            window.showToast(`Maksimal ${perks.maxPinned} item Unggulan untuk tingkat badge Anda.`, 'error');
            return;
        }
        list.push(itemId);
    }

    const payload = {};
    list.slice(0, perks.maxPinned).forEach((id, i) => { payload[String(i)] = id; });
    try {
        await set(ref(db, `profiles/${currentUser.uid}/pinnedItems`), Object.keys(payload).length > 0 ? payload : null);
        window.showToast(idx >= 0 ? 'Item dilepas dari Unggulan.' : 'Item disematkan sebagai Unggulan!', 'success');
        if (window.loadMyContent) window.loadMyContent();
    } catch (err) {
        handleDbError('togglePinItem', err, 'Gagal memperbarui item Unggulan. Pastikan badge masih aktif.');
    }
};

window.saveBadgePerksConfig = async () => {
    if (!isAdmin || !adminModeActive) return;
    const next = {
        baseCommentLimit: parseInt(document.getElementById('perk-base-comment')?.value || '160', 10),
        tier1CommentLimit: parseInt(document.getElementById('perk-t1-comment')?.value || '300', 10),
        baseUsernameChangesPerMonth: parseInt(document.getElementById('perk-base-uname')?.value || '1', 10),
        tier1UsernameChangesPerMonth: parseInt(document.getElementById('perk-t1-uname')?.value || '2', 10),
        baseDailyUploadLimit: parseInt(document.getElementById('perk-base-upload')?.value || '5', 10),
        tier2DailyUploadLimit: parseInt(document.getElementById('perk-t2-upload')?.value || '15', 10),
        tier2MaxPinned: parseInt(document.getElementById('perk-t2-pin')?.value || '1', 10),
        tier3MaxPinned: parseInt(document.getElementById('perk-t3-pin')?.value || '3', 10)
    };
    if (Object.values(next).some(v => !Number.isFinite(v) || v < 1 || v > 1000)) {
        window.showModalAlert('Semua nilai keuntungan harus berupa angka valid antara 1 dan 1000.');
        return;
    }
    const btn = document.getElementById('btn-save-badge-perks');
    setButtonLoading(btn, true, 'Menyimpan...');
    try {
        await adminWrite('Simpan Pengaturan Keuntungan Badge', { 'config/badgePerks': next });
        badgePerksConfig = next;
        window.showToast('Pengaturan keuntungan badge disimpan!', 'success');
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : 'Gagal menyimpan pengaturan keuntungan badge.');
    } finally {
        setButtonLoading(btn, false);
    }
};
let uploadLimitsConfig = {
    maxFileMB: 5,
    maxImageMB: 5,
    maxServerBannerMB: 8
};

window.saveUploadLimitsConfig = async () => {
    if (!isAdmin || !adminModeActive) return;
    const maxFileMB = parseInt(document.getElementById('limit-max-file-mb')?.value || '5', 10);
    const maxImageMB = parseInt(document.getElementById('limit-max-img-mb')?.value || '5', 10);
    if (!Number.isFinite(maxFileMB) || maxFileMB < 1 || maxFileMB > 20 || !Number.isFinite(maxImageMB) || maxImageMB < 1 || maxImageMB > 20) {
        window.showModalAlert(t('Batas ukuran file drop harus antara 1 sampai 20 MB.', 'Drop file size limits must be between 1 and 20 MB.'));
        return;
    }
    const next = { maxFileMB, maxImageMB, maxServerBannerMB: uploadLimitsConfig.maxServerBannerMB || 8 };
    const btn = document.getElementById('btn-save-upload-limits');
    setButtonLoading(btn, true, t('Menyimpan...', 'Saving...'));
    try {
        await adminWrite('Simpan Batas Upload (config/uploadLimits)', { 'config/uploadLimits': next });
        uploadLimitsConfig = next;
        window.showToast(t('Batas ukuran drop file disimpan!', 'Upload drop limits saved!'), 'success');
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal menyimpan batas upload.', 'Failed to save upload limits.'));
    } finally {
        setButtonLoading(btn, false);
    }
};

const inFlightProfileFetches = new Set();
let ownProfileListenerRef = null;
let ownProfileListenerUid = null;
let adminProfilesListenerRef = null;
let adminProfilesListenerBound = false;

function ensureCreatorProfileLoaded(uid) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid || cleanUid === 'system' || cleanUid === 'deleted_user') return;
    if (allProfilesMap[cleanUid] || inFlightProfileFetches.has(cleanUid)) return;
    inFlightProfileFetches.add(cleanUid);
    get(ref(db, `profiles/${cleanUid}`)).then((snap) => {
        if (snap.exists() && snap.val()) {
            const p = snap.val();
            allProfilesMap[cleanUid] = p;
            globalProfilesCache[cleanUid] = p;
            enqueueRealtimeDomOp(`creator_${cleanUid}`, () => patchVisibleCreatorChips(cleanUid));
            if (globalAllItems.some(i => collabList(i, '').some(c => c.uid === cleanUid))) { lastCatalogStructureSig = ''; renderItemsToUI(true); }
        } else missingProfileUids.add(cleanUid);
    }).catch(() => {}).finally(() => {
        inFlightProfileFetches.delete(cleanUid);
    });
}

function patchVisibleCreatorChips(uid) {
    const sel = `.creator-chip[data-creator-uid="${CSS.escape(String(uid))}"]`;
    const nodes = document.querySelectorAll(sel);
    if (nodes.length === 0) return;
    const info = resolveCreatorInfo(uid, '');
    nodes.forEach(chip => {
        const img = chip.querySelector('.creator-chip-avatar');
        const nm = chip.querySelector('.creator-chip-name');
        let bdg = chip.querySelector('.creator-chip-badges');
        if (img && info.avatar) img.src = info.avatar;
        if (nm && info.name) nm.textContent = info.name;
        if (info.badgesHtml) {
            if (!bdg) {
                bdg = document.createElement('span');
                bdg.className = 'creator-chip-badges';
                chip.appendChild(bdg);
            }
            bdg.innerHTML = info.badgesHtml;
        }
    });
}

function bindOwnProfileRealtimeListener(uid) {
    if (!uid) return;
    if (ownProfileListenerUid === uid && ownProfileListenerRef) return;
    if (ownProfileListenerRef) {
        try { off(ownProfileListenerRef); } catch {}
    }
    ownProfileListenerUid = uid;
    ownProfileListenerRef = ref(db, `profiles/${uid}`);
    onValue(ownProfileListenerRef, (snap) => {
        if (snap.exists() && snap.val()) {
            allProfilesMap[uid] = snap.val();
            globalProfilesCache[uid] = snap.val();
            updateCurrentUserProfileDisplay(snap.val());
        }
    }, (err) => console.warn('[ownProfile]', err));
}

function detachOwnProfileListener() {
    if (ownProfileListenerRef) {
        try { off(ownProfileListenerRef); } catch {}
        ownProfileListenerRef = null;
    }
    ownProfileListenerUid = null;
}

function loadAdminProfilesOnDemand() {
    if (!isAdmin || !adminModeActive || adminProfilesListenerBound) return;
    adminProfilesListenerBound = true;
    adminProfilesListenerRef = ref(db, 'profiles');
    onValue(adminProfilesListenerRef, (pSnap) => {
        allProfilesMap = pSnap.exists() ? pSnap.val() : {};
        globalProfilesCache = { ...allProfilesMap };
        updateAdminStatsUI();
        renderAdminUsersList();
        if (document.getElementById('admin-badge-sheet-overlay')?.classList.contains('active')) {
            const tUid = document.getElementById('admin-badge-target-uid')?.value;
            if (tUid) renderAdminBadgesSheetBody(tUid);
        }
    }, (err) => {
        adminProfilesListenerBound = false;
        console.warn('[adminProfiles]', err);
    });
}

let adminUserSearchQuery = '';
let adminUserSortMode = 'newest';
let adminUserFilterMode = 'all';
let adminUsersVisibleLimit = 20;
let authResolved = false;
let activeBadgeSheetId = null;
let selectedBanDays = 1;
let selectedDeleteItemsMode = 'anonymize';

function isUidAdmin(uid) {
    if (!uid) return false;
    return !!(allAdminsMap && allAdminsMap[uid] === true);
}

// Global non-blocking friendly toast
let __lastToastMsg = '';
let __lastToastAt = 0;
window.showToast = (msg, type = 'info') => {
    const cont = document.getElementById('app-toast-container');
    if (!cont || !msg) return;
    const msgStr = String(msg);
    const nowTs = Date.now();
    if (msgStr === __lastToastMsg && (nowTs - __lastToastAt) < 1800) return;
    __lastToastMsg = msgStr;
    __lastToastAt = nowTs;
    const div = document.createElement('div');
    div.className = `app-toast ${type === 'error' ? 'toast-error' : (type === 'success' ? 'toast-success' : '')}`;
    div.textContent = String(msg);
    cont.appendChild(div);
    setTimeout(() => {
        div.style.opacity = '0';
        div.style.transition = 'opacity 0.25s ease';
        setTimeout(() => div.remove(), 260);
    }, 3400);
};

function handleDbError(context, err, friendlyLabel = '') {
    console.error(`[DB:${context}]`, err);
    const code = String(err?.code || err?.message || '').toLowerCase();
    if (code.includes('permission_denied') || code.includes('permission denied')) {
        window.showToast(friendlyLabel || 'Tidak punya izin untuk aksi ini. Pastikan UID terdaftar di /admins.', 'error');
    } else {
        window.showToast(friendlyLabel || 'Gagal menyinkronkan data. Periksa koneksi internet Anda.', 'error');
    }
}

// Pembantu tunggal untuk semua aksi tulis Admin: mencatat label + daftar path di console
// dan melempar pesan ramah spesifik (tidak pernah menampilkan error mentah PERMISSION_DENIED ke user).
async function adminWrite(label, updates) {
    const entries = Object.entries(updates || {});
    if (entries.length === 0) return true;
    const paths = entries.map(([k]) => k);
    try {
        await update(ref(db), updates);
        return true;
    } catch (err) {
        const rawCode = String(err?.code || err?.message || 'ERROR');
        console.error(`[adminWrite FAIL] Aksi: "${label}" | Paths:`, paths, '| Error:', err);
        const previewPaths = paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` (+${paths.length - 3} path lain)` : '');
        const isPerm = rawCode.toLowerCase().includes('permission_denied') || rawCode.toLowerCase().includes('permission denied');
        const reasonHint = isPerm ? 'Izin ditolak aturan RTDB' : 'Gangguan jaringan atau validasi data';
        const friendly = `Gagal pada tahap: ${label} (path: ${previewPaths}) — ${reasonHint}.`;
        const wrapped = new Error(friendly);
        wrapped.isAdminWriteError = true;
        wrapped.adminAction = label;
        wrapped.paths = paths;
        wrapped.originalError = err;
        throw wrapped;
    }
}


const TIER_BADGE_PRIORITY = ['tier3', 'tier2', 'tier1'];

function getBadgeMeta(badgeId) {
    const t1 = badgeTierConfig.tier1 || 11;
    const t2 = badgeTierConfig.tier2 || 21;
    const t3 = badgeTierConfig.tier3 || 30;
    const map = {
        tier1: {
            id: 'tier1',
            name: 'Creator Perunggu Perak',
            short: 'Tingkat 1',
            desc: 'Lencana perak polos untuk kontributor aktif.',
            req: `${t1} item disetujui`
        },
        tier2: {
            id: 'tier2',
            name: 'Creator Perunggu Emas',
            short: 'Tingkat 2',
            desc: 'Lencana perunggu dengan trim emas untuk kreator berpengalaman.',
            req: `${t2} item disetujui`
        },
        tier3: {
            id: 'tier3',
            name: 'Creator Sayap Diamond',
            short: 'Tingkat 3',
            desc: 'Lencana final perunggu bersayap diamond piksel untuk kreator elit.',
            req: `${t3} item disetujui`
        },
        verified: {
            id: 'verified',
            name: 'Terverifikasi',
            short: 'Verified',
            desc: 'Status akun terverifikasi yang diberikan oleh Admin.',
            req: 'Diberikan oleh Admin'
        },
        official: {
            id: 'official',
            name: 'Official',
            short: 'Official',
            desc: 'Lencana khusus akun resmi StecyMaster Forum.',
            req: 'Diberikan oleh Admin'
        },
        dev: {
            id: 'dev',
            name: 'Admin (Dev)',
            short: 'Dev',
            desc: 'Role Admin dan pengelola sistem StecyMaster.',
            req: 'Dikelola via /admins'
        }
    };
    return map[badgeId] || null;
}

// SATU KOMPONEN SVG BADGE BERSAMA UNTUK SEMUA TEMPAT (sm/md/lg)
function angelWings(fill, left, right) {
    const wing = `<path d="M9 10C4 2-6 1-15 5C-12 6-10 8-9 9C-12 9-14 11-15 13C-12 13-9 13-8 14C-11 15-12 17-12 20C-9 18-6 18-5 19C-7 20-7 23-7 25C-2 22 4 22 10 19Z" fill="${fill}" stroke="#111111" stroke-width="1.3" stroke-linejoin="round"/><path d="M7 11C2 7-4 7-9 9M7 14C2 12-4 12-8 14M7 17C3 16-2 17-5 19" fill="none" stroke="#111111" stroke-width="0.8" stroke-linecap="round" opacity="0.55"/>`;
    return `<g ${left ? `transform="${left}"` : ''}><g class="angel-wing">${wing}</g></g><g transform="${right}"><g class="angel-wing">${wing}</g></g>`;
}

function renderSingleBadgeSVG(badgeId, size = 'sm') {
    const meta = getBadgeMeta(badgeId);
    if (!meta) return '';
    const sizeCls = size === 'lg' ? 'stecy-badge-lg' : (size === 'md' ? 'stecy-badge-md' : 'stecy-badge-sm');
    const uidSfx = badgeId + '_' + size;

    if (badgeId === 'verified') {
        return `<span class="stecy-badge ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2L14.6 4.1L17.9 3.8L19.1 6.9L21.9 8.7L21.1 12L21.9 15.3L19.1 17.1L17.9 20.2L14.6 19.9L12 22L9.4 19.9L6.1 20.2L4.9 17.1L2.1 15.3L2.9 12L2.1 8.7L4.9 6.9L6.1 3.8L9.4 4.1L12 2Z" fill="#1D9BF0" stroke="#111111" stroke-width="1.3"/><path d="M8.4 12.2L10.8 14.6L15.8 9.6" fill="none" stroke="#FFFFFF" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
    }
    if (badgeId === 'official') {
        return `<span class="stecy-badge ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2L20 5.5V11.5C20 16.5 16.6 20.2 12 22C7.4 20.2 4 16.5 4 11.5V5.5L12 2Z" fill="#111111" stroke="#FF8C00" stroke-width="1.8"/><path d="M8.5 12.2L10.9 14.6L15.8 9.7" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
    }
    if (badgeId === 'dev') {
        return `<span class="stecy-badge ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2L20 5.5V11.5C20 16.5 16.6 20.2 12 22C7.4 20.2 4 16.5 4 11.5V5.5L12 2Z" fill="#FF8C00" stroke="#111111" stroke-width="1.8"/><polyline points="14.5 9 17.5 12 14.5 15" fill="none" stroke="#111111" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/><polyline points="9.5 9 6.5 12 9.5 15" fill="none" stroke="#111111" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
    }
    if (badgeId === 'tier1') {
        const wing = '<path d="M9 11C3 5-5 5-12 9C-9 11-8 12-8 13C-10 14-11 15-11 17C-8 16-7 17-7 18C-8 19-9 20-8 22C-2 20 4 21 10 18Z" fill="#E9EDF2" stroke="#111111" stroke-width="1.3" stroke-linejoin="round"/>';
        return `<span class="stecy-badge stecy-winged ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}">
            <svg viewBox="-16 0 64 32" aria-hidden="true">
                <g>${wing}</g><g transform="translate(32 0) scale(-1 1)">${wing}</g>
                <path d="M16 2.5L27 6.8V15.4C27 22.1 22.4 26.8 16 29.5C9.6 26.8 5 22.1 5 15.4V6.8L16 2.5Z" fill="#AEB8C4" stroke="#111111" stroke-width="2"/>
                <path d="M16 6.4L23.4 9.4V15.3C23.4 20 20.3 23.4 16 25.4C11.7 23.4 8.6 20 8.6 15.3V9.4L16 6.4Z" fill="#E9EDF2" stroke="#111111" stroke-width="1.2"/>
            </svg>
        </span>`;
    }
    if (badgeId === 'tier2') {
        const trimColor = badgeId === 'tier1' ? '#D5D9DE' : '#F5C542';
        const innerStroke = badgeId === 'tier1' ? '#FFFFFF' : '#FFF1B8';
        return `<span class="stecy-badge stecy-winged ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}">
            <svg viewBox="-16 0 64 32" aria-hidden="true">
                ${angelWings(badgeId === 'tier1' ? '#E6EDF5' : '#FFF0BF', '', 'translate(32 0) scale(-1 1)')}
                <defs>
                    <linearGradient id="brz_${uidSfx}" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0%" stop-color="#C98544"/>
                        <stop offset="55%" stop-color="#B87333"/>
                        <stop offset="100%" stop-color="#8C5523"/>
                    </linearGradient>
                </defs>
                <path d="M16 2.5L27 6.8V15.4C27 22.1 22.4 26.8 16 29.5C9.6 26.8 5 22.1 5 15.4V6.8L16 2.5Z" fill="${trimColor}" stroke="#111111" stroke-width="2"/>
                <path d="M16 5.4L24.2 8.7V15.2C24.2 20.5 20.7 24.3 16 26.5C11.3 24.3 7.8 20.5 7.8 15.2V8.7L16 5.4Z" fill="url(#brz_${uidSfx})" stroke="#111111" stroke-width="1.4"/>
                <polygon points="16,9.5 17.8,13.4 22,13.9 18.8,16.7 19.7,20.8 16,18.7 12.3,20.8 13.2,16.7 10,13.9 14.2,13.4" fill="${trimColor}" stroke="#111111" stroke-width="1"/>
                <line x1="10.5" y1="9.5" x2="14.5" y2="7.8" stroke="${innerStroke}" stroke-width="1.1" stroke-linecap="round" opacity="0.8"/>
            </svg>
            <span class="stecy-badge-shimmer"></span>
        </span>`;
    }
    if (badgeId === 'tier3') {
        return `<span class="stecy-badge stecy-badge-tier3 ${sizeCls}" data-tooltip="${meta.name}" tabindex="0" aria-label="${meta.name}">
            <svg viewBox="-22 -4 136 72" aria-hidden="true">
                ${angelWings('#E4FCFF', 'translate(6 2) scale(1.9)', 'translate(86 2) scale(-1.9 1.9)')}
                <defs>
                    <linearGradient id="brz3_${uidSfx}" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0%" stop-color="#D48D4A"/>
                        <stop offset="50%" stop-color="#B87333"/>
                        <stop offset="100%" stop-color="#7D491B"/>
                    </linearGradient>
                    <linearGradient id="dia_${uidSfx}" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0%" stop-color="#7CF7E8"/>
                        <stop offset="48%" stop-color="#4AEDD9"/>
                        <stop offset="100%" stop-color="#1BA8A0"/>
                    </linearGradient>
                </defs>
                <g class="stecy-wing-left">
                    <path d="M4 16H14V12H24V18H32V38H24V44H16V38H8V30H4V16Z" fill="url(#dia_${uidSfx})" stroke="#111111" stroke-width="2.4" stroke-linejoin="miter"/>
                    <rect x="7" y="19" width="6" height="4" fill="#FFFFFF" opacity="0.75"/>
                    <rect x="15" y="15" width="7" height="4" fill="#FFFFFF" opacity="0.65"/>
                    <rect x="12" y="29" width="8" height="4" fill="#147D77" opacity="0.55"/>
                </g>
                <g class="stecy-wing-right">
                    <path d="M88 16H78V12H68V18H60V38H68V44H76V38H84V30H88V16Z" fill="url(#dia_${uidSfx})" stroke="#111111" stroke-width="2.4" stroke-linejoin="miter"/>
                    <rect x="79" y="19" width="6" height="4" fill="#FFFFFF" opacity="0.75"/>
                    <rect x="70" y="15" width="7" height="4" fill="#FFFFFF" opacity="0.65"/>
                    <rect x="72" y="29" width="8" height="4" fill="#147D77" opacity="0.55"/>
                </g>
                <path d="M46 6L65 13.5V30C65 43.2 57.1 52.6 46 58C34.9 52.6 27 43.2 27 30V13.5L46 6Z" fill="#4AEDD9" stroke="#111111" stroke-width="2.8"/>
                <path d="M46 11.5L60 17V29.8C60 39.8 53.9 47.1 46 51.6C38.1 47.1 32 39.8 32 29.8V17L46 11.5Z" fill="url(#brz3_${uidSfx})" stroke="#111111" stroke-width="2"/>
                <polygon points="46,18 53,27 46,38 39,27" fill="#4AEDD9" stroke="#111111" stroke-width="1.8"/>
                <polygon points="46,20.5 49.5,26.5 46,29 42.5,26.5" fill="#FFFFFF" opacity="0.85"/>
            </svg>
            <span class="stecy-badge-shimmer"></span>
            <i class="stecy-sparkle-dot d1"></i>
            <i class="stecy-sparkle-dot d2"></i>
        </span>`;
    }
    return '';
}

// Koleksi badge tingkat (hanya tier1/tier2/tier3 yang bisa dipilih/dipakai user)
function getUserOwnedTierBadges(pData) {
    const owned = {};
    if (!pData || typeof pData !== 'object') return owned;
    const rawBadges = (pData.badges && typeof pData.badges === 'object') ? pData.badges : {};
    ['tier1', 'tier2', 'tier3'].forEach(k => {
        if (rawBadges[k] === true) owned[k] = true;
    });
    if (pData.creator === true && !owned.tier1 && !owned.tier2 && !owned.tier3) {
        const cnt = Number(pData.approvedCount) || 0;
        if (cnt >= (badgeTierConfig.tier3 || 30)) owned.tier3 = true;
        else if (cnt >= (badgeTierConfig.tier2 || 21)) owned.tier2 = true;
        else owned.tier1 = true;
    }
    return owned;
}

function getUserOwnedBadges(pData) {
    return getUserOwnedTierBadges(pData);
}

function resolveEquippedBadgeId(pData) {
    if (!pData || typeof pData !== 'object') return null;
    const owned = getUserOwnedTierBadges(pData);
    if (pData.equippedBadge === '') return null;
    if (pData.equippedBadge && owned[pData.equippedBadge]) {
        return pData.equippedBadge;
    }
    for (const bid of TIER_BADGE_PRIORITY) {
        if (owned[bid]) return bid;
    }
    return null;
}

// URUTAN WAJIB: [Dev bila admin] + [Verified bila admin/verified] + [Official bila ada] + [1 badge tingkat dipakai]
function renderEquippedBadgeForProfile(pData, size = 'sm', uid = '') {
    if (!pData || typeof pData !== 'object') return '';
    const isUserAdmin = uid ? isUidAdmin(uid) : false;
    const isOfficial = !!(pData.badges && pData.badges.official === true) || String(pData.role || '').toLowerCase() === 'official';
    const isVerified = isUserAdmin || pData.verified === true;
    const tierId = resolveEquippedBadgeId(pData);

    let out = '';
    if (isUserAdmin) out += renderSingleBadgeSVG('dev', size);
    if (isVerified) out += renderSingleBadgeSVG('verified', size);
    if (isOfficial) out += renderSingleBadgeSVG('official', size);
    if (tierId) out += renderSingleBadgeSVG(tierId, size);
    return out;
}

// Badge untuk chat (dipakai chat.js)
window.stecyBadges = (user) => (user ? renderEquippedBadgeForProfile(user, 'sm', user.uid) : '');

function resolveCreatorInfo(uid, fallbackName) {
    const cleanUid = String(uid || '').trim();
    const isSystem = !cleanUid || cleanUid === 'system' || String(fallbackName || '').trim().toLowerCase() === 'system';
    if (isSystem) {
        return {
            uid: '',
            name: 'StecyMaster Official',
            avatar: 'https://files.catbox.moe/f7cz1u.png',
            badgesHtml: renderSingleBadgeSVG('official', 'sm'),
            joinedText: '',
            approvedCount: null,
            isDeleted: false
        };
    }
    const prof = (allProfilesMap && allProfilesMap[cleanUid]) || (globalProfilesCache && globalProfilesCache[cleanUid]) || null;
    if (!prof && cleanUid !== 'deleted_user' && !missingProfileUids.has(cleanUid)) {
        ensureCreatorProfileLoaded(cleanUid);
        return { uid: cleanUid, name: fallbackName || 'Memuat...', avatar: generateDefaultAvatar(fallbackName || '.'), badgesHtml: '', joinedText: '', approvedCount: null, isDeleted: false };
    }
    if (!prof || cleanUid === 'deleted_user') {
        return {
            uid: cleanUid,
            name: 'Akun dihapus',
            avatar: generateDefaultAvatar('?'),
            badgesHtml: '',
            joinedText: '',
            approvedCount: null,
            isDeleted: true
        };
    }
    const name = prof.username || fallbackName || 'Pengguna';
    const avatar = prof.avatar || generateDefaultAvatar(name);
    const badgesHtml = renderEquippedBadgeForProfile(prof, 'sm', cleanUid);
    const regMs = parseTimestampMs(prof.createdAt || prof.joinedAt || prof.registeredAt);
    const joinedText = regMs ? formatShortDateOnly(regMs) : '';
    const approvedCount = Math.max(0, Number(prof.approvedCount) || 0);
    return {
        uid: cleanUid,
        name,
        avatar,
        badgesHtml,
        joinedText,
        approvedCount,
        isDeleted: false
    };
}

// Komponen bersama 1: CreatorChip ringkas untuk card list (Mod, Texture, Map, Launcher, Plugin, MCPE/Craftman)
function renderCreatorChip(uid, fallbackName) {
    const cleanUid = String(uid || '').trim();
    if (cleanUid && cleanUid !== 'system' && cleanUid !== 'deleted_user' && !allProfilesMap[cleanUid]) {
        ensureCreatorProfileLoaded(cleanUid);
    }
    const info = resolveCreatorInfo(uid, fallbackName);
    const displayName = (cleanUid && !allProfilesMap[cleanUid] && fallbackName) ? fallbackName : info.name;
    return `<div class="creator-chip" data-creator-uid="${escapeHtml(cleanUid)}">
        <img src="${info.avatar}" alt="" class="creator-chip-avatar" loading="lazy" decoding="async" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
        <span class="creator-chip-name">${escapeHtml(displayName)}</span>
        ${info.badgesHtml ? `<span class="creator-chip-badges">${info.badgesHtml}</span>` : ''}
    </div>`;
}

// Komponen bersama 2: CreatorCard tersendiri untuk halaman detail
function renderCreatorCard(uid, fallbackName, uploadedAt) {
    const info = resolveCreatorInfo(uid, fallbackName);
    const line1Parts = [];
    if (!info.isDeleted) {
        if (info.joinedText) line1Parts.push(`${t('Bergabung', 'Joined')} ${info.joinedText}`);
        if (typeof info.approvedCount === 'number') line1Parts.push(`${info.approvedCount} ${t('item disetujui', 'approved items')}`);
    }
    const uploadDateStr = uploadedAt ? formatShortDateOnly(uploadedAt) : '';
    const line2Text = (uploadDateStr && uploadDateStr !== '-') ? `${t('Diunggah', 'Uploaded')} ${uploadDateStr}` : '';

    const line1Html = line1Parts.length > 0
        ? `<div class="creator-card-meta-line">${line1Parts.map(p => `<span>${escapeHtml(p)}</span>`).join('<span class="creator-card-meta-sep" aria-hidden="true">&bull;</span>')}</div>`
        : '';
    const line2Html = line2Text
        ? `<div class="creator-card-meta-line"><span>${escapeHtml(line2Text)}</span></div>`
        : '';

    return `<div class="creator-card" data-creator-uid="${escapeHtml(String(uid || ''))}">
        <img src="${info.avatar}" alt="" class="creator-card-avatar" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
        <div class="creator-card-body">
            <div class="creator-card-top">
                <span class="creator-card-name">${escapeHtml(info.name)}</span>
                ${info.badgesHtml}
            </div>
            ${(line1Html || line2Html) ? `<div class="creator-card-meta-lines">${line1Html}${line2Html}</div>` : ''}
        </div>
    </div>`;
}

function formatShortDateOnly(val) {
    const ms = parseTimestampMs(val);
    if (!ms) return '-';
    try {
        return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));
    } catch {
        return '-';
    }
}

const LOCK_MINI_SVG = `<span class="badge-lock-mini" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span>`;

window.toggleProfileBadgeAccordion = () => {
    const card = document.getElementById('profile-badge-card');
    const btn = document.getElementById('btn-toggle-badge-drawer');
    const exp = document.getElementById('profile-badge-expanded');
    if (!card) return;
    const isOpen = card.classList.toggle('is-open');
    if (btn) btn.setAttribute('aria-expanded', String(isOpen));
    if (exp) exp.setAttribute('aria-hidden', String(!isOpen));
};

function getTierClaimState(pData) {
    const approvedCount = Math.max(0, Number(pData?.approvedCount) || 0);
    const owned = getUserOwnedTierBadges(pData);
    const t1 = badgeTierConfig.tier1 || 11;
    const t2 = badgeTierConfig.tier2 || 21;
    const t3 = badgeTierConfig.tier3 || 30;
    const tiers = [
        { id: 'tier1', label: 'Tingkat 1', req: t1, prevOk: true },
        { id: 'tier2', label: 'Tingkat 2', req: t2, prevOk: !!owned.tier1 },
        { id: 'tier3', label: 'Tingkat 3', req: t3, prevOk: !!owned.tier2 }
    ].map(t => ({
        ...t,
        claimed: !!owned[t.id],
        claimable: !owned[t.id] && t.prevOk && approvedCount >= t.req
    }));
    return { approvedCount, owned, tiers };
}

function renderCreatorJourneyAndCollection(pData) {
    if (!pData) return;
    const { approvedCount, owned, tiers } = getTierClaimState(pData);
    const equippedId = resolveEquippedBadgeId(pData);

    const eqLabel = document.getElementById('profile-equipped-label');
    if (eqLabel) {
        const eqMeta = equippedId ? getBadgeMeta(equippedId) : null;
        eqLabel.textContent = eqMeta ? `Dipakai: ${eqMeta.short}` : 'Belum dipakai';
    }

    const iconsRow = document.getElementById('profile-badge-icons-row');
    if (iconsRow) {
        iconsRow.innerHTML = tiers.map(t => {
            const isEq = equippedId === t.id;
            const cls = [
                'badge-icon-pill',
                t.id === 'tier3' ? 'tier3-pill' : '',
                t.claimed ? '' : 'is-locked',
                isEq ? 'is-equipped' : ''
            ].filter(Boolean).join(' ');
            return `<button type="button" class="${cls}" aria-label="${escapeHtml(t.label)}" onclick="window.openBadgeDetailSheet('${t.id}')">
                ${renderSingleBadgeSVG(t.id, 'md')}
                ${!t.claimed ? LOCK_MINI_SVG : ''}
            </button>`;
        }).join('');
    }

    const nextTier = tiers.find(t => !t.claimed) || tiers[tiers.length - 1];
    const allClaimed = tiers.every(t => t.claimed);
    const eventClosed = Date.now() > BADGE_EVENT_END;
    if (eventClosed) tiers.forEach(x => { x.claimable = false; });
    const claimableTier = tiers.find(t => t.claimable);
    const pct = allClaimed ? 100 : Math.min(100, Math.round((approvedCount / nextTier.req) * 100));

    const bar = document.getElementById('profile-badge-progress-bar');
    const caption = document.getElementById('profile-badge-progress-text');
    const quickClaimBtn = document.getElementById('btn-badge-quick-claim');
    if (bar) bar.style.width = `${pct}%`;
    if (caption) {
        caption.textContent = allClaimed
            ? `Semua tingkat terbuka (${approvedCount} item disetujui)`
            : `${approvedCount}/${nextTier.req} item disetujui menuju ${nextTier.label}`;
        if (eventClosed) caption.textContent = 'Event berakhir. Badge yang sudah diklaim tetap aman.';
    }
    if (quickClaimBtn) {
        if (claimableTier) {
            quickClaimBtn.classList.remove('hidden');
            quickClaimBtn.textContent = 'Klaim';
            quickClaimBtn.onclick = () => window.claimTierBadge(claimableTier.id);
        } else {
            quickClaimBtn.classList.add('hidden');
            quickClaimBtn.onclick = null;
        }
    }

    const expInner = document.getElementById('profile-badge-expanded-inner');
    if (expInner) {
        expInner.innerHTML = tiers.map(t => {
            const meta = getBadgeMeta(t.id);
            const isOwned = t.claimed;
            const isEq = equippedId === t.id;
            const statusText = isEq
                ? 'Sedang dipakai'
                : (isOwned ? 'Dimiliki' : (t.claimable ? 'Siap diklaim' : `Terkunci • ${meta.req}`));
            return `<div class="badge-exp-row ${isOwned ? '' : 'is-locked'} ${isEq ? 'is-equipped' : ''}" onclick="window.openBadgeDetailSheet('${t.id}')">
                ${renderSingleBadgeSVG(t.id, 'md')}
                <div class="badge-exp-info">
                    <div class="badge-exp-name">${escapeHtml(meta.name)}</div>
                    <div class="badge-exp-sub">${escapeHtml(statusText)}</div>
                </div>
            </div>`;
        }).join('');
    }
}

let isClaimingBadge = false;
window.claimTierBadge = async (tierId) => {
    if (!currentUser || isClaimingBadge) return;
    if (!['tier1', 'tier2', 'tier3'].includes(tierId)) return;
    if (Date.now() > BADGE_EVENT_END) return window.showToast('Event sudah berakhir.', 'info');
    isClaimingBadge = true;
    const qBtn = document.getElementById('btn-badge-quick-claim');
    setButtonLoading(qBtn, true, 'Mengklaim...');
    try {
        await set(ref(db, `profiles/${currentUser.uid}/badges/${tierId}`), true);
        window.closeBadgeDetailSheet();
        const meta = getBadgeMeta(tierId);
        const prevEl = document.getElementById('badge-congrats-preview');
        const titleEl = document.getElementById('badge-congrats-title');
        const msgEl = document.getElementById('badge-congrats-msg');
        const eqBtn = document.getElementById('btn-congrats-equip');
        if (prevEl) prevEl.innerHTML = renderSingleBadgeSVG(tierId, 'lg');
        if (titleEl) titleEl.textContent = `${meta.name} Terbuka!`;
        if (msgEl) msgEl.textContent = `Selamat! Anda berhasil mengklaim ${meta.name}. Anda dapat langsung memakainya di samping nama Anda.`;
        const perksBox = document.getElementById('badge-congrats-perks');
        if (perksBox) perksBox.innerHTML = buildTierPerksListHTML(tierId, true);
        if (eqBtn) {
            eqBtn.onclick = () => {
                window.closeDialog('dialog-badge-congrats');
                window.equipBadge(tierId);
            };
        }
        window.openDialog('dialog-badge-congrats');
    } catch (err) {
        handleDbError('claimTierBadge', err, 'Syarat klaim belum terpenuhi atau akses ditolak.');
    } finally {
        isClaimingBadge = false;
        setButtonLoading(qBtn, false);
    }
};

window.openBadgeDetailSheet = (badgeId) => {
    if (!['tier1', 'tier2', 'tier3'].includes(badgeId)) return;
    const meta = getBadgeMeta(badgeId);
    if (!meta || !currentUser) return;
    activeBadgeSheetId = badgeId;
    const pData = allProfilesMap[currentUser.uid] || {};
    const { owned, tiers } = getTierClaimState(pData);
    const isOwned = !!owned[badgeId];
    const tObj = tiers.find(t => t.id === badgeId);
    const isClaimable = !isOwned && !!(tObj && tObj.claimable);
    const eqId = resolveEquippedBadgeId(pData);
    const isEq = eqId === badgeId;

    const iconEl = document.getElementById('badge-sheet-icon');
    const nameEl = document.getElementById('badge-sheet-name');
    const descEl = document.getElementById('badge-sheet-desc');
    const reqEl = document.getElementById('badge-sheet-req');
    const actBtn = document.getElementById('badge-sheet-action-btn');

    if (iconEl) iconEl.innerHTML = renderSingleBadgeSVG(badgeId, 'lg');
    if (nameEl) nameEl.textContent = meta.name;
    if (descEl) descEl.textContent = meta.desc;
    const statusLabel = isEq ? 'Sedang dipakai' : (isOwned ? 'Dimiliki' : (isClaimable ? 'Siap diklaim' : 'Terkunci'));
    if (reqEl) reqEl.textContent = `Syarat: ${meta.req} • Status: ${statusLabel}`;
    const sheetPerksEl = document.getElementById('badge-sheet-perks');
    if (sheetPerksEl) sheetPerksEl.innerHTML = buildTierPerksListHTML(badgeId, isOwned);

    if (actBtn) {
        if (isClaimable) {
            actBtn.classList.remove('hidden');
            actBtn.textContent = 'Klaim';
            actBtn.className = 'btn btn-primary';
            actBtn.onclick = () => window.claimTierBadge(badgeId);
        } else if (isOwned) {
            actBtn.classList.remove('hidden');
            actBtn.textContent = isEq ? 'Lepas' : 'Pakai';
            actBtn.className = isEq ? 'btn btn-danger' : 'btn btn-primary';
            actBtn.onclick = () => window.equipBadge(isEq ? '' : badgeId);
        } else {
            actBtn.classList.add('hidden');
        }
    }
    document.getElementById('badge-sheet-overlay')?.classList.add('active');
    ScrollLock.lock('badge-sheet');
};

window.closeBadgeDetailSheet = () => {
    document.getElementById('badge-sheet-overlay')?.classList.remove('active');
    ScrollLock.unlock('badge-sheet');
    activeBadgeSheetId = null;
};

window.equipBadge = async (badgeId) => {
    if (!currentUser) return;
    try {
        await set(ref(db, `profiles/${currentUser.uid}/equippedBadge`), badgeId || '');
        window.closeBadgeDetailSheet();
        window.showToast(badgeId ? 'Badge aktif diperbarui.' : 'Badge dilepas.', 'success');
    } catch (err) {
        handleDbError('equipBadge', err, 'Tidak punya izin mengubah badge aktif.');
    }
};

function updateCurrentUserProfileDisplay(pData) {
    if (!pData) return;
    const uid = currentUser ? currentUser.uid : '';
    const perks = getUserActivePerks(pData, uid);
    const badgesHtml = renderEquippedBadgeForProfile(pData, 'sm', uid);
    const nameText = escapeHtml(pData.username || currentUsername || 'User');
    const profNameHtml = perks.shimmerName
        ? `<span class="profile-name-shimmer">${nameText}</span>${badgesHtml}`
        : `${nameText}${badgesHtml}`;
    const sideNameHtml = `${nameText}${badgesHtml}`;
    const profNameEl = document.getElementById('profile-name');
    const sideNameEl = document.getElementById('sidebar-name');
    if (profNameEl) profNameEl.innerHTML = profNameHtml;
    if (sideNameEl) sideNameEl.innerHTML = sideNameHtml;

    const avBox = document.getElementById('profile-avatar-container');
    if (avBox) {
        avBox.classList.remove('avatar-frame-tier1', 'avatar-frame-tier2', 'avatar-frame-tier3');
        if (perks.avatarFrameClass) avBox.classList.add(perks.avatarFrameClass);
    }

    const profRoleBadge = document.getElementById('profile-role-badge');
    const sideRoleBadge = document.getElementById('sidebar-role');
    const roleLabel = isUidAdmin(uid) ? 'Admin (Dev)' : (pData.verified === true ? 'Terverifikasi' : 'Anggota');
    const subLabel = `<span style="font-size:11px; color:var(--text-muted); font-weight:600;">${roleLabel}</span>`;
    if (profRoleBadge) profRoleBadge.innerHTML = subLabel;
    if (sideRoleBadge) sideRoleBadge.innerHTML = subLabel;

    saveLastUserSnapshot({
        uid,
        username: pData.username || currentUsername || 'User',
        avatar: pData.avatar || '',
        bio: pData.bio || '',
        role: roleLabel,
        isAdmin: isUidAdmin(uid),
        verified: pData.verified === true,
        approvedCount: Math.max(0, Number(pData.approvedCount) || 0),
        badges: (pData.badges && typeof pData.badges === 'object') ? pData.badges : {},
        equippedBadge: pData.equippedBadge !== undefined ? pData.equippedBadge : null,
        pinnedItems: pData.pinnedItems || null
    });
    renderCreatorJourneyAndCollection(pData);
    renderProfilePinnedSection(pData);
    updateCommentInputMaxLength();
    updateUsernameSettingsLabelForRole();
}

function updateAdminStatsUI() {
    const entries = Object.entries(allProfilesMap || {}).filter(([k]) => !k.startsWith('_perm'));
    const totalUsers = entries.length;
    const totalVerified = entries.filter(([uid, p]) => isUidAdmin(uid) || (p && p.verified === true)).length;
    const uEl = document.getElementById('admin-stat-users');
    const vEl = document.getElementById('admin-stat-verified');
    const totPill = document.getElementById('admin-users-total-pill');
    if (uEl) uEl.innerText = String(totalUsers);
    if (vEl) vEl.innerText = String(totalVerified);
    if (totPill) totPill.textContent = `${totalUsers} akun`;

    const pubEl = document.getElementById('admin-stat-public-items');
    const catBox = document.getElementById('admin-cat-stats-chips');
    const berandaVisible = getVisibleItems('Semua', '');
    if (pubEl) pubEl.innerText = String(berandaVisible.length);
    if (catBox) {
        const catCounts = {};
        categoryOptions.forEach(c => { catCounts[c] = 0; });
        globalAllItems.forEach(it => {
            if (!isValidCatalogItem(it) || it.isHidden) return;
            const nc = normalizeLegacyCategory(it.category) || it.category || 'Lainnya';
            catCounts[nc] = (catCounts[nc] || 0) + 1;
        });
        catBox.innerHTML = Object.entries(catCounts).map(([cat, cnt]) =>
            `<span class="admin-cat-stat-pill">${escapeHtml(cat)}: <b>${cnt}</b></span>`
        ).join('');
    }
    renderAdminUrgentList();
}

function updateAdminTabBadges(pendingCnt, feedbackNewCnt, brokenCnt) {
    const pendEl = document.getElementById('pending-count');
    const statPend = document.getElementById('admin-stat-pending');
    const bAnt1 = document.getElementById('adm-badge-antrean');
    const bAnt2 = document.getElementById('adm-side-badge-antrean');
    if (typeof pendingCnt === 'number') {
        if (pendEl) pendEl.textContent = String(pendingCnt);
        if (statPend) statPend.textContent = String(pendingCnt);
        [bAnt1, bAnt2].forEach(el => {
            if (!el) return;
            el.textContent = String(pendingCnt);
            el.classList.toggle('hidden', pendingCnt <= 0);
        });
    }
    const statFb = document.getElementById('admin-stat-feedback');
    const statBrk = document.getElementById('admin-stat-broken');
    const fbCount = typeof feedbackNewCnt === 'number' ? feedbackNewCnt : latestFeedbackList.filter(f => (f.status || 'Baru') === 'Baru').length;
    const brkCount = typeof brokenCnt === 'number' ? brokenCnt : Number(document.getElementById('broken-links-count')?.textContent || 0);
    if (statFb) statFb.textContent = String(fbCount);
    if (statBrk) statBrk.textContent = String(brkCount);
    const totalReports = fbCount + brkCount;
    [document.getElementById('adm-badge-laporan'), document.getElementById('adm-side-badge-laporan')].forEach(el => {
        if (!el) return;
        el.textContent = String(totalReports);
        el.classList.toggle('hidden', totalReports <= 0);
    });
    renderAdminUrgentList();
}

function renderAdminUrgentList() {
    const cont = document.getElementById('admin-urgent-list');
    if (!cont) return;
    const pendingN = Number(document.getElementById('admin-stat-pending')?.textContent || 0);
    const fbNewN = latestFeedbackList.filter(f => (f.status || 'Baru') === 'Baru').length;
    const brkN = Number(document.getElementById('broken-links-count')?.textContent || 0);

    const rows = [];
    if (pendingN > 0) {
        rows.push(`<button type="button" class="admin-urgent-item" onclick="window.switchAdminTab('antrean')"><span style="font-size:12.5px; font-weight:700; color:var(--text-main);">${pendingN} item menunggu persetujuan</span><span class="card-meta" style="margin:0;">Buka Antrean</span></button>`);
    }
    if (fbNewN > 0) {
        rows.push(`<button type="button" class="admin-urgent-item" onclick="window.switchAdminTab('laporan'); window.switchAdminReportSubTab('feedback');"><span style="font-size:12.5px; font-weight:700; color:var(--text-main);">${fbNewN} laporan bug / feedback baru</span><span class="card-meta" style="margin:0;">Lihat Laporan</span></button>`);
    }
    if (brkN > 0) {
        rows.push(`<button type="button" class="admin-urgent-item" onclick="window.switchAdminTab('laporan'); window.switchAdminReportSubTab('broken');"><span style="font-size:12.5px; font-weight:700; color:var(--text-main);">${brkN} link download bermasalah</span><span class="card-meta" style="margin:0;">Periksa</span></button>`);
    }
    cont.innerHTML = rows.length > 0
        ? rows.join('')
        : `<p style="font-size:12.5px; color:var(--text-muted); text-align:center; padding:10px 0;">Tidak ada tugas mendesak saat ini.</p>`;
}

window.filterAdminUsers = (q) => {
    adminUserSearchQuery = (q || '').trim().toLowerCase();
    adminUsersVisibleLimit = 20;
    renderAdminUsersList();
};

window.setAdminUserSort = (mode) => {
    adminUserSortMode = mode === 'oldest' ? 'oldest' : 'newest';
    document.getElementById('admin-sort-btn-newest')?.classList.toggle('active', adminUserSortMode === 'newest');
    document.getElementById('admin-sort-btn-oldest')?.classList.toggle('active', adminUserSortMode === 'oldest');
    adminUsersVisibleLimit = 20;
    renderAdminUsersList();
};

window.setAdminUserFilter = (filterKey, btnEl) => {
    adminUserFilterMode = filterKey || 'all';
    adminUsersVisibleLimit = 20;
    document.querySelectorAll('#admin-user-filter-chips .chip').forEach(c => {
        c.classList.toggle('active', c.getAttribute('data-filter') === adminUserFilterMode);
    });
    if (btnEl) btnEl.classList.add('active');
    renderAdminUsersList();
};

window.loadMoreAdminUsers = () => {
    adminUsersVisibleLimit += 20;
    renderAdminUsersList();
};

function isUserCurrentlyBanned(uid) {
    const b = allBannedMap && allBannedMap[uid];
    if (!b) return false;
    const until = Number(b.until) || 0;
    return until === 0 || until > Date.now();
}

const KEBAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;

function renderAdminUsersList() {
    if (!isAdmin || !adminModeActive) return;
    const cont = document.getElementById('admin-users-list');
    const loadMoreWrap = document.getElementById('admin-users-load-more-wrap');
    if (!cont) return;

    const i1 = document.getElementById('admin-tier1-input');
    const i2 = document.getElementById('admin-tier2-input');
    const i3 = document.getElementById('admin-tier3-input');
    if (i1 && document.activeElement !== i1) i1.value = String(badgeTierConfig.tier1 || 11);
    if (i2 && document.activeElement !== i2) i2.value = String(badgeTierConfig.tier2 || 21);
    if (i3 && document.activeElement !== i3) i3.value = String(badgeTierConfig.tier3 || 30);

    let users = Object.entries(allProfilesMap || {})
        .filter(([uid, p]) => !uid.startsWith('_perm') && p && typeof p === 'object')
        .map(([uid, p]) => {
            const regMs = parseTimestampMs(p.createdAt || p.joinedAt || p.registeredAt);
            const ownedTiers = getUserOwnedTierBadges(p);
            const isAdm = isUidAdmin(uid);
            const isOff = !!(p.badges && p.badges.official === true) || String(p.role || '').toLowerCase() === 'official';
            return {
                uid,
                pData: p,
                username: p.username || 'User',
                isAdminRole: isAdm,
                isOfficial: isOff,
                avatar: p.avatar || generateDefaultAvatar(p.username || 'U'),
                verified: isAdm || p.verified === true,
                ownedTiers,
                isBanned: isUserCurrentlyBanned(uid),
                approvedCount: Math.max(0, Number(p.approvedCount) || 0),
                registeredAt: regMs,
                registeredText: formatShortDateOnly(regMs)
            };
        });

    if (adminUserFilterMode === 'verified') users = users.filter(u => u.verified);
    else if (adminUserFilterMode === 'admin') users = users.filter(u => u.isAdminRole);
    else if (adminUserFilterMode === 'official') users = users.filter(u => u.isOfficial);
    else if (adminUserFilterMode === 'tier1') users = users.filter(u => u.ownedTiers.tier1);
    else if (adminUserFilterMode === 'tier2') users = users.filter(u => u.ownedTiers.tier2);
    else if (adminUserFilterMode === 'tier3') users = users.filter(u => u.ownedTiers.tier3);
    else if (adminUserFilterMode === 'banned') users = users.filter(u => u.isBanned);

    if (adminUserSearchQuery) {
        users = users.filter(u =>
            u.username.toLowerCase().includes(adminUserSearchQuery) ||
            u.uid.toLowerCase().includes(adminUserSearchQuery)
        );
    }

    users.sort((a, b) => {
        if (adminUserSortMode === 'oldest') {
            const ta = a.registeredAt || Number.MAX_SAFE_INTEGER;
            const tb = b.registeredAt || Number.MAX_SAFE_INTEGER;
            if (ta !== tb) return ta - tb;
            return a.username.localeCompare(b.username);
        }
        if (b.registeredAt !== a.registeredAt) return b.registeredAt - a.registeredAt;
        return a.username.localeCompare(b.username);
    });

    if (users.length === 0) {
        cont.innerHTML = `<div class="admin-empty-state"><svg class="icon" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg><p style="font-size:13px;">Tidak ada akun yang cocok.</p></div>`;
        if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
        return;
    }

    const visibleUsers = users.slice(0, adminUsersVisibleLimit);
    cont.innerHTML = visibleUsers.map(u => {
        const badgesHtml = renderEquippedBadgeForProfile(u.pData, 'sm', u.uid);
        const banPill = u.isBanned ? `<span class="item-status-badge status-rejected" style="margin-left:4px;">Diblokir</span>` : '';
        return `
        <div class="admin-user-row">
            <img src="${u.avatar}" class="admin-user-avatar" loading="lazy" decoding="async" alt="" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
            <div class="admin-user-row-info">
                <div class="admin-user-row-top">
                    <span class="admin-user-name">${escapeHtml(u.username)}</span>${badgesHtml}${banPill}
                </div>
                <div class="admin-user-row-meta">
                    <span>Daftar: ${escapeHtml(u.registeredText)}</span>
                    <span>Disetujui: <b>${u.approvedCount}</b></span>
                </div>
            </div>
            <button type="button" class="admin-kebab-btn" aria-label="Aksi untuk ${escapeHtml(u.username)}" onclick="window.openAdminUserActionsSheet('${u.uid}')">
                ${KEBAB_ICON_SVG}
            </button>
        </div>`;
    }).join('');

    if (loadMoreWrap) {
        if (users.length > adminUsersVisibleLimit) {
            loadMoreWrap.classList.remove('hidden');
            const lmBtn = loadMoreWrap.querySelector('button');
            if (lmBtn) lmBtn.textContent = `Muat lebih banyak (${users.length - adminUsersVisibleLimit} tersisa)`;
        } else {
            loadMoreWrap.classList.add('hidden');
        }
    }
}

window.openAdminUserActionsSheet = (targetUid) => {
    if (!isAdmin || !adminModeActive) return;
    const pData = allProfilesMap[targetUid];
    if (!pData) return;
    const uname = pData.username || 'User';
    const isTargetAdmin = isUidAdmin(targetUid);
    const isSelfOrAdmin = (currentUser && targetUid === currentUser.uid) || isTargetAdmin;
    const isBanned = isUserCurrentlyBanned(targetUid);
    const isVer = pData.verified === true;
    const safeUname = jsArg(uname);

    const avEl = document.getElementById('admin-uact-avatar');
    const nmEl = document.getElementById('admin-uact-name');
    const sbEl = document.getElementById('admin-uact-sub');
    const optEl = document.getElementById('admin-uact-options');
    if (avEl) avEl.src = pData.avatar || generateDefaultAvatar(uname);
    if (nmEl) nmEl.textContent = uname;
    if (sbEl) sbEl.textContent = `${isTargetAdmin ? 'Role: Admin (Dev)' : 'Pengguna'} • Disetujui: ${Number(pData.approvedCount) || 0}`;

    let html = `
      <button type="button" class="admin-sheet-action-item" onclick="window.closeAdminUserActionsSheet(); window.openAdminBadgesSheet('${targetUid}')">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 2l7 4v6c0 5-3.2 8.7-7 10-3.8-1.3-7-5-7-10V6l7-4z"/></svg>
        <span>Kelola Badge</span>
      </button>`;
    if (!isTargetAdmin) {
        html += `
      <button type="button" class="admin-sheet-action-item" onclick="window.closeAdminUserActionsSheet(); window.adminToggleUserBadge('${targetUid}', 'verified', ${isVer ? 'false' : 'true'})">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>
        <span>${isVer ? 'Cabut Verified' : 'Beri Verified'}</span>
      </button>`;
    }
    if (!isSelfOrAdmin) {
        html += isBanned
            ? `<button type="button" class="admin-sheet-action-item" onclick="window.closeAdminUserActionsSheet(); window.unbanAdminUser('${targetUid}', '${safeUname}')">
                <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>
                <span>Buka Blokir Akun</span>
              </button>`
            : `<button type="button" class="admin-sheet-action-item" onclick="window.closeAdminUserActionsSheet(); window.openAdminBanModal('${targetUid}', '${safeUname}')">
                <svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>
                <span>Blokir Akun (Banned)</span>
              </button>`;
        html += `<div class="admin-sheet-divider"></div>
      <button type="button" class="admin-sheet-action-item danger" onclick="window.closeAdminUserActionsSheet(); window.openAdminDeleteUserModal('${targetUid}', '${safeUname}')">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        <span>Hapus Total Akun</span>
      </button>`;
    }
    if (optEl) optEl.innerHTML = html;
    document.getElementById('admin-user-actions-sheet-overlay')?.classList.add('active');
    ScrollLock.lock('admin-user-actions');
};

window.closeAdminUserActionsSheet = () => {
    document.getElementById('admin-user-actions-sheet-overlay')?.classList.remove('active');
    ScrollLock.unlock('admin-user-actions');
};

// FULL-WIDTH BOTTOM SHEET: KELOLA BADGE USER (ANTI TUMPANG TINDIH)
window.openAdminBadgesSheet = (targetUid) => {
    if (!isAdmin || !adminModeActive) return;
    const pData = allProfilesMap[targetUid];
    if (!pData) return;
    document.getElementById('admin-badge-target-uid').value = targetUid;
    const av = document.getElementById('admin-badge-sheet-avatar');
    const nm = document.getElementById('admin-badge-sheet-name');
    const sb = document.getElementById('admin-badge-sheet-sub');
    if (av) av.src = pData.avatar || generateDefaultAvatar(pData.username || 'U');
    if (nm) nm.textContent = pData.username || 'User';
    if (sb) sb.textContent = `Item disetujui: ${Number(pData.approvedCount) || 0}`;
    renderAdminBadgesSheetBody(targetUid);
    document.getElementById('admin-badge-sheet-overlay')?.classList.add('active');
    ScrollLock.lock('admin-badge-sheet');
};

window.closeAdminBadgesSheet = () => {
    document.getElementById('admin-badge-sheet-overlay')?.classList.remove('active');
    ScrollLock.unlock('admin-badge-sheet');
};

function renderAdminBadgesSheetBody(targetUid) {
    const body = document.getElementById('admin-badge-sheet-body');
    const pData = allProfilesMap[targetUid];
    if (!body || !pData) return;

    const isTargetAdmin = isUidAdmin(targetUid);
    const isVer = isTargetAdmin || pData.verified === true;
    const isOff = !!(pData.badges && pData.badges.official === true);
    const ownedTiers = getUserOwnedTierBadges(pData);
    const eqTier = resolveEquippedBadgeId(pData);

    const statusRowsHtml = `
      <div class="admin-badge-sheet-row">
        <div class="admin-badge-row-icon">${renderSingleBadgeSVG('verified', 'md')}</div>
        <div class="admin-badge-row-text">
          <div class="admin-badge-row-name">Verified</div>
          <div class="admin-badge-row-status">${isTargetAdmin ? 'Otomatis aktif untuk Admin' : (isVer ? 'Aktif' : 'Belum aktif')}</div>
        </div>
        ${isTargetAdmin
            ? `<span class="card-meta" style="margin:0; flex-shrink:0;">Otomatis</span>`
            : `<button type="button" class="btn ${isVer ? 'btn-danger' : 'btn-primary'} admin-badge-row-btn" onclick="window.adminToggleUserBadge('${targetUid}', 'verified', ${isVer ? 'false' : 'true'})">${isVer ? 'Cabut' : 'Beri'}</button>`}
      </div>
      <div class="admin-badge-sheet-row">
        <div class="admin-badge-row-icon">${renderSingleBadgeSVG('official', 'md')}</div>
        <div class="admin-badge-row-text">
          <div class="admin-badge-row-name">Official</div>
          <div class="admin-badge-row-status">${isOff ? 'Aktif' : 'Belum dimiliki'}</div>
        </div>
        <button type="button" class="btn ${isOff ? 'btn-danger' : 'btn-primary'} admin-badge-row-btn" onclick="window.adminToggleUserBadge('${targetUid}', 'official', ${isOff ? 'false' : 'true'})">${isOff ? 'Cabut' : 'Beri'}</button>
      </div>`;

    const tierRowsHtml = ['tier1', 'tier2', 'tier3'].map(bid => {
        const meta = getBadgeMeta(bid);
        const has = !!ownedTiers[bid];
        const statusTxt = eqTier === bid ? 'Sedang dipakai' : (has ? 'Dimiliki' : 'Belum dimiliki');
        return `
      <div class="admin-badge-sheet-row">
        <div class="admin-badge-row-icon">${renderSingleBadgeSVG(bid, 'md')}</div>
        <div class="admin-badge-row-text">
          <div class="admin-badge-row-name">${escapeHtml(meta.name)}</div>
          <div class="admin-badge-row-status">${statusTxt}</div>
        </div>
        <button type="button" class="btn ${has ? 'btn-danger' : 'btn-primary'} admin-badge-row-btn" onclick="window.adminToggleUserBadge('${targetUid}', '${bid}', ${has ? 'false' : 'true'})">${has ? 'Cabut' : 'Beri'}</button>
      </div>`;
    }).join('');

    const roleRowHtml = `
      <div class="admin-badge-sheet-row">
        <div class="admin-badge-row-icon">${renderSingleBadgeSVG(isTargetAdmin ? 'dev' : 'tier1', 'md')}</div>
        <div class="admin-badge-row-text">
          <div class="admin-badge-row-name">Role: ${isTargetAdmin ? 'Admin (Dev)' : 'Pengguna'}</div>
          <div class="admin-badge-row-status">Hanya diubah lewat /admins di Firebase Console</div>
        </div>
      </div>`;

    body.innerHTML = `
      <div>
        <div class="admin-sheet-group-title">Status</div>
        <div class="admin-sheet-group-list">${statusRowsHtml}</div>
      </div>
      <div>
        <div class="admin-sheet-group-title">Badge Tingkat</div>
        <div class="admin-sheet-group-list">${tierRowsHtml}</div>
      </div>
      <div>
        <div class="admin-sheet-group-title">Role</div>
        <div class="admin-sheet-group-list">${roleRowHtml}</div>
      </div>`;
}

window.adminToggleUserBadge = (targetUid, badgeId, grant) => {
    if (!isAdmin || !adminModeActive) return;
    if (badgeId === 'dev') return;
    const meta = getBadgeMeta(badgeId);
    const uname = allProfilesMap[targetUid]?.username || 'User';
    const labelName = badgeId === 'verified' ? 'status Verified' : `badge "${meta?.name || badgeId}"`;
    window.showModalConfirm(`${grant ? 'Berikan' : 'Cabut'} ${labelName} untuk @${uname}?`, async () => {
        try {
            const patch = {};
            if (badgeId === 'verified') {
                patch[`profiles/${targetUid}/verified`] = grant ? true : false;
                patch[`profiles/${targetUid}/badges/verified`] = null;
            } else {
                patch[`profiles/${targetUid}/badges/${badgeId}`] = grant ? true : null;
                if (!grant && allProfilesMap[targetUid]?.equippedBadge === badgeId) {
                    patch[`profiles/${targetUid}/equippedBadge`] = null;
                }
            }
            await adminWrite(badgeId === 'verified' ? 'Ubah Verified' : `Ubah Badge ${badgeId}`, patch);
            window.showToast(`${badgeId === 'verified' ? 'Status Verified' : `Badge ${meta?.short || badgeId}`} berhasil diperbarui.`, 'success');
            // Refresh bottom sheet tanpa menutupnya
            if (document.getElementById('admin-badge-sheet-overlay')?.classList.contains('active')) {
                setTimeout(() => renderAdminBadgesSheetBody(targetUid), 80);
            }
        } catch (err) {
            handleDbError('adminToggleUserBadge', err, 'Tidak punya izin mengubah badge user.');
        }
    });
};

window.saveBadgeTierThresholds = async () => {
    if (!isAdmin || !adminModeActive) return;
    const t1 = parseInt(document.getElementById('admin-tier1-input')?.value || '11', 10);
    const t2 = parseInt(document.getElementById('admin-tier2-input')?.value || '21', 10);
    const t3 = parseInt(document.getElementById('admin-tier3-input')?.value || '30', 10);
    if (!Number.isFinite(t1) || !Number.isFinite(t2) || !Number.isFinite(t3) || t1 < 1 || t2 <= t1 || t3 <= t2 || t3 > 1000) {
        window.showModalAlert('Target harus berurutan naik (1 <= Tingkat 1 < Tingkat 2 < Tingkat 3 <= 1000).');
        return;
    }
    const btn = document.getElementById('btn-save-badge-tiers');
    const orig = btn ? btn.textContent : 'Simpan Pengaturan Tingkat';
    setButtonLoading(btn, true, 'Menyimpan...');
    try {
        await adminWrite('Simpan Tingkat Badge', { 'config/badgeTiers': { tier1: t1, tier2: t2, tier3: t3 } });
        badgeTierConfig = { tier1: t1, tier2: t2, tier3: t3 };
        window.showToast(`Target badge disimpan: ${t1} / ${t2} / ${t3}.`, 'success');
    } catch (err) {
        handleDbError('saveBadgeTierThresholds', err, 'Tidak punya izin mengubah pengaturan tingkat badge.');
    } finally {
        setButtonLoading(btn, false);
    }
};

let isRecalculatingApproved = false;

async function computeApprovedCountsPlan() {
    // 1. Baca item publik menggunakan query berindeks (orderByChild 'uid')
    const [pubSnap, profSnap] = await Promise.all([
        get(query(ref(db, 'items_public'), orderByChild('uid'))),
        get(query(ref(db, 'profiles'), orderByChild('joinedAt')))
    ]);

    const existingProfiles = {};
    if (profSnap.exists()) {
        profSnap.forEach(c => {
            if (!c.key.startsWith('_perm') && c.val() && typeof c.val() === 'object') {
                existingProfiles[c.key] = c.val();
            }
        });
    }

    const approvedCounts = {};
    const orphanUids = new Set();
    let totalApprovedItems = 0;

    if (pubSnap.exists()) {
        pubSnap.forEach(c => {
            if (c.key.startsWith('_perm')) return;
            const v = c.val();
            if (!v || typeof v !== 'object') return;
            const st = String(v.status || 'approved').toLowerCase();
            if (st === 'pending' || st === 'rejected') return;
            if (!isValidCatalogItem(v)) return;
            totalApprovedItems++;
            const uid = String(v.uid || '').trim();
            if (!uid || uid === 'deleted_user') return;
            if (!existingProfiles[uid]) {
                orphanUids.add(uid);
                return;
            }
            approvedCounts[uid] = (approvedCounts[uid] || 0) + 1;
            const team = collabList(v);
            new Set(team.map(c => c.uid)).forEach(cu => { if (cu !== uid && existingProfiles[cu]) approvedCounts[cu] = (approvedCounts[cu] || 0) + 1; });
        });
    }

    const tasks = [];
    Object.keys(existingProfiles).forEach(uid => {
        const prev = Number(existingProfiles[uid].approvedCount);
        const next = Math.max(0, Math.floor(approvedCounts[uid] || 0));
        tasks.push({
            uid,
            path: `profiles/${uid}/approvedCount`,
            prev: Number.isFinite(prev) ? prev : 0,
            next,
            changed: prev !== next
        });
    });

    return {
        tasks,
        orphanUids: Array.from(orphanUids),
        totalApprovedItems,
        totalProfiles: Object.keys(existingProfiles).length
    };
}

window.simulateRecalculateApprovedCounts = async () => {
    if (!isAdmin || !adminModeActive || isRecalculatingApproved) return;
    const btnSim = document.getElementById('btn-recalc-simulate');
    const outBox = document.getElementById('admin-recalc-result-box');
    const orig = btnSim ? btnSim.textContent : 'Uji Hitung Ulang (Simulasi)';
    if (btnSim) { btnSim.disabled = true; btnSim.textContent = 'Menyimulasi...'; }
    if (outBox) {
        outBox.classList.remove('hidden');
        outBox.innerHTML = `<div class="admin-recalc-summary">Menghitung simulasi tanpa menulis data...</div>`;
    }

    try {
        const plan = await computeApprovedCountsPlan();
        const changedTasks = plan.tasks.filter(t => t.changed);

        // Uji izin tulis nyata pada 1 sampel profil (menulis nilai yang SAMA persis agar tidak mengubah data)
        let writePermText = 'Tidak ada profil untuk diuji';
        let writePermOk = true;
        const sampleTask = plan.tasks.find(t => currentUser && t.uid === currentUser.uid) || plan.tasks[0];
        if (sampleTask) {
            try {
                await set(ref(db, sampleTask.path), sampleTask.prev);
                writePermText = `Diizinkan (${sampleTask.path})`;
            } catch (err) {
                writePermOk = false;
                writePermText = `Ditolak pada ${sampleTask.path} (${err?.code || err?.message || 'PERMISSION_DENIED'})`;
                console.error('[SimRecalc PermTest]', sampleTask.path, err);
            }
        }

        const sampleListHtml = (changedTasks.length > 0 ? changedTasks : plan.tasks).slice(0, 6).map(t =>
            `<div style="font-size:11px; font-family:monospace; color:var(--text-muted);">${escapeHtml(t.path)}: ${t.prev} -> ${t.next}</div>`
        ).join('');

        if (outBox) {
            outBox.innerHTML = `<div class="admin-recalc-summary">
                <div style="font-weight:800; margin-bottom:4px;">Hasil Simulasi (Tanpa Menulis Data)</div>
                <div>Total item disetujui valid: <b>${plan.totalApprovedItems}</b></div>
                <div>Profil akan diperbarui: <b>${plan.tasks.length}</b> (${changedTasks.length} berubah angka)</div>
                <div>UID tanpa profil (dilewati): <b>${plan.orphanUids.length}</b></div>
                <div>Izin tulis path nyata: <b class="${writePermOk ? 'perm-ok' : 'perm-fail'}">${escapeHtml(writePermText)}</b></div>
                ${sampleListHtml ? `<div style="margin-top:6px; border-top:1px dashed var(--border-color); padding-top:6px;"><b>Contoh path:</b>${sampleListHtml}</div>` : ''}
            </div>`;
        }
    } catch (err) {
        console.error('[SimRecalc Error]', err);
        if (outBox) {
            outBox.innerHTML = `<div class="admin-recalc-summary"><div class="recalc-err-detail">Gagal membaca data simulasi: ${escapeHtml(err?.code || err?.message || 'Error')}</div></div>`;
        }
    } finally {
        if (btnSim) { btnSim.disabled = false; btnSim.textContent = orig; }
    }
};

window.recalculateAllApprovedCounts = async () => {
    if (!isAdmin || !adminModeActive || isRecalculatingApproved) return;
    isRecalculatingApproved = true;

    const btn = document.getElementById('btn-recalc-approved');
    const btnSim = document.getElementById('btn-recalc-simulate');
    const progWrap = document.getElementById('admin-recalc-progress');
    const progBar = document.getElementById('admin-recalc-bar');
    const progStat = document.getElementById('admin-recalc-status');
    const outBox = document.getElementById('admin-recalc-result-box');
    const orig = btn ? btn.textContent : 'Hitung Ulang Item Disetujui';

    if (btn) { btn.disabled = true; btn.textContent = 'Menghitung...'; }
    if (btnSim) btnSim.disabled = true;
    if (progWrap) progWrap.classList.remove('hidden');
    if (progBar) progBar.style.width = '10%';
    if (progStat) progStat.textContent = 'Membaca item disetujui & daftar profil...';
    if (outBox) outBox.classList.add('hidden');

    try {
        const plan = await computeApprovedCountsPlan();
        const tasks = plan.tasks;
        const skipped = plan.orphanUids.length;
        let updated = 0;
        let failed = 0;
        let firstFailInfo = '';

        const CHUNK_SIZE = 25;
        const totalTasks = tasks.length;

        for (let i = 0; i < totalTasks; i += CHUNK_SIZE) {
            const chunk = tasks.slice(i, i + CHUNK_SIZE);
            const chunkPatch = {};
            chunk.forEach(t => {
                chunkPatch[t.path] = t.next;
            });

            try {
                await update(ref(db), chunkPatch);
                updated += chunk.length;
            } catch (chunkErr) {
                console.warn('[Recalc Chunk Fallback]', chunkErr);
                // Fallback per pengguna agar satu path gagal tidak menggagalkan seluruh potongan
                for (const t of chunk) {
                    try {
                        await set(ref(db, t.path), t.next);
                        updated++;
                    } catch (singleErr) {
                        failed++;
                        const code = singleErr?.code || singleErr?.message || 'PERMISSION_DENIED';
                        console.error(`[Recalc FAIL ${t.path}]`, singleErr);
                        if (!firstFailInfo) {
                            firstFailInfo = `${t.path} (${code})`;
                        }
                    }
                }
            }

            const processed = Math.min(totalTasks, i + chunk.length);
            const pct = totalTasks > 0 ? Math.min(100, Math.round(15 + (processed / totalTasks) * 85)) : 100;
            if (progBar) progBar.style.width = `${pct}%`;
            if (progStat) progStat.textContent = `Memproses ${processed}/${totalTasks} pengguna...`;
        }

        const summaryLine = `Diperbarui ${updated}, dilewati ${skipped}, gagal ${failed}`;
        await writeAuditLog('recalculate_approved_count', 'profiles', `${summaryLine}${firstFailInfo ? ' | Gagal pertama: ' + firstFailInfo : ''}`);

        if (outBox) {
            outBox.classList.remove('hidden');
            outBox.innerHTML = `<div class="admin-recalc-summary">
                <div style="font-weight:800;">${escapeHtml(summaryLine)}</div>
                <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">Total item disetujui dihitung: ${plan.totalApprovedItems}</div>
                ${firstFailInfo ? `<div class="recalc-err-detail">Gagal pertama: <b>${escapeHtml(firstFailInfo)}</b></div>` : ''}
            </div>`;
        }
        window.showToast(summaryLine, failed > 0 ? 'error' : 'success');
    } catch (err) {
        const code = err?.code || err?.message || 'UNKNOWN_ERROR';
        console.error('[Recalc Fatal]', err);
        if (outBox) {
            outBox.classList.remove('hidden');
            outBox.innerHTML = `<div class="admin-recalc-summary"><div class="recalc-err-detail">Gagal menjalankan hitung ulang (${escapeHtml(code)}). Periksa aturan baca pada items_public / profiles.</div></div>`;
        }
        window.showToast(`Gagal hitung ulang (${code})`, 'error');
    } finally {
        isRecalculatingApproved = false;
        setButtonLoading(btn, false);
        if (btnSim) btnSim.disabled = false;
        setTimeout(() => progWrap?.classList.add('hidden'), 1200);
    }
};

// UJI SEMUA AKSI ADMIN (TULIS-LALU-KEMBALIKAN MENYELURUH + MATRIKS PERAN)
window.runAdminPermissionDiagnostics = async () => {
    if (!currentUser || !isAdmin) return;
    const btn = document.getElementById('btn-check-admin-perms');
    const out = document.getElementById('admin-perm-check-results');
    setButtonLoading(btn, true, 'Menguji semua aksi...');
    if (out) {
        out.classList.remove('hidden');
        out.innerHTML = `<p style="font-size:12px; color:var(--text-muted);">Menjalankan uji tulis-lalu-kembalikan pada seluruh aksi admin dan aturan path...</p>`;
    }

    const selfUid = currentUser.uid;
    const sampleItem = latestDynamicItems.find(it => it && it.id && String(it.category || '').toLowerCase() !== 'server') || latestDynamicItems[0] || null;
    const sampleItemId = sampleItem ? sampleItem.id : '_selftest_item';
    const ts = Date.now();
    const testKey = `_selftest_${ts}`;
    const results = [];

    const runSafeTest = async (actionName, pathDisplay, roleLabel, testFn) => {
        try {
            await testFn();
            results.push({ action: actionName, path: pathDisplay, role: roleLabel, status: 'ok', label: 'Lolos' });
        } catch (err) {
            console.error(`[SelfTest FAIL] ${actionName} (${pathDisplay}):`, err);
            const isPerm = String(err?.code || err?.message || '').toLowerCase().includes('permission');
            results.push({
                action: actionName,
                path: pathDisplay,
                role: roleLabel,
                status: 'fail',
                label: isPerm ? 'Ditolak aturan RTDB' : 'Gagal'
            });
        }
    };

    const dummyItemPayload = {
        title: 'SelfTest Item',
        category: 'Mod',
        version: '0.15.10',
        desc_id: 'Uji otomatis admin',
        url_img: 'https://files.catbox.moe/f7cz1u.png',
        url_file: 'https://files.catbox.moe/f7cz1u.png',
        uid: 'other_user_selftest',
        username: 'UserUji',
        createdAt: ts,
        linkStatus: 'active',
        isHidden: true,
        stars: 0
    };

    // 0. Node uji khusus _selftest (admin only)
    await runSafeTest('Akses Node _selftest', `_selftest/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest node', { [`_selftest/${testKey}`]: { by: selfUid, at: ts } });
            await get(ref(db, `_selftest/${testKey}`));
        } finally {
            await update(ref(db), { [`_selftest/${testKey}`]: null }).catch(() => {});
        }
    });

    // 1. Ubah Kategori Item (Mod -> Map -> Server -> Mod) pada item milik user lain
    await runSafeTest('Ubah Kategori Item', `items_public/${testKey}/category`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest setup cat', { [`items_public/${testKey}`]: dummyItemPayload });
            await adminWrite('SelfTest Mod->Map', { [`items_public/${testKey}/category`]: 'Map' });
            await adminWrite('SelfTest Map->Server', {
                [`items_public/${testKey}/category`]: 'Server',
                [`items_public/${testKey}/server_ip`]: 'play.example.com',
                [`items_public/${testKey}/server_port`]: '19132'
            });
            await adminWrite('SelfTest Server->Mod', { [`items_public/${testKey}/category`]: 'Mod' });
        } finally {
            await update(ref(db), { [`items_public/${testKey}`]: null }).catch(() => {});
        }
    });

    // 2. Edit Item Milik User Lain & Ganti File Data (item_blobs)
    await runSafeTest('Edit Item User Lain & Blob', `items_public/${testKey} + item_blobs/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest setup other item', { [`items_public/${testKey}`]: dummyItemPayload });
            await adminWrite('SelfTest write blob', {
                [`item_blobs/${testKey}`]: { uid: 'other_user_selftest', fileName: 'test.js', fileExt: 'js', fileData: 'data:text/javascript;base64,Y29uc29sZS5sb2coMSk7', updatedAt: ts },
                [`items_public/${testKey}/url_file`]: `blob://item_blobs/${testKey}`,
                [`items_public/${testKey}/title`]: 'Edited By Admin'
            });
        } finally {
            await update(ref(db), { [`items_public/${testKey}`]: null, [`item_blobs/${testKey}`]: null }).catch(() => {});
        }
    });

    // 3. Tandai Aktif (items_public + hapus link_reports)
    await runSafeTest('Tandai Aktif', `items_public/${testKey} + link_reports/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest setup link', {
                [`items_public/${testKey}`]: dummyItemPayload,
                [`link_reports/${testKey}/${selfUid}`]: { uid: selfUid, username: currentUsername || 'Admin', createdAt: ts }
            });
            await adminWrite('SelfTest Tandai Aktif', {
                [`items_public/${testKey}/linkStatus`]: 'active',
                [`items_public/${testKey}/linkFailCount`]: 0,
                [`items_public/${testKey}/linkLastError`]: null,
                [`items_public/${testKey}/linkCheckedAt`]: Date.now(),
                [`items_public/${testKey}/isHidden`]: false,
                [`link_reports/${testKey}`]: null
            });
        } finally {
            await update(ref(db), { [`items_public/${testKey}`]: null, [`link_reports/${testKey}`]: null }).catch(() => {});
        }
    });

    // 4. Sembunyikan / Tampilkan
    await runSafeTest('Sembunyikan Item', `items_public/${sampleItemId}/isHidden`, 'Admin', async () => {
        if (sampleItem) {
            const origHidden = !!sampleItem.isHidden;
            try {
                await adminWrite('SelfTest Sembunyikan', { [`items_public/${sampleItem.id}/isHidden`]: !origHidden });
            } finally {
                await update(ref(db), { [`items_public/${sampleItem.id}/isHidden`]: origHidden }).catch(() => {});
            }
        } else {
            try {
                await adminWrite('SelfTest Sembunyikan', { [`items_public/${testKey}`]: dummyItemPayload });
                await adminWrite('SelfTest Sembunyikan flag', { [`items_public/${testKey}/isHidden`]: false });
            } finally {
                await update(ref(db), { [`items_public/${testKey}`]: null }).catch(() => {});
            }
        }
    });

    // 5. Ganti Link & Amankan File
    await runSafeTest('Ganti Link & Amankan File', `items_public/${testKey} + link_reports/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest Amankan File', {
                [`items_public/${testKey}`]: { ...dummyItemPayload, urlAsli: dummyItemPayload.url_file, linkMirrorProvider: 'selftest' },
                [`link_reports/${testKey}`]: null
            });
        } finally {
            await update(ref(db), { [`items_public/${testKey}`]: null }).catch(() => {});
        }
    });

    // 6. Hubungi Uploader / Notifikasi Ubah Kategori ke UID lain
    await runSafeTest('Notifikasi ke Uploader', `notifications/${testKey}_u/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest Notifikasi', {
                [`notifications/${testKey}_u/${testKey}`]: {
                    type: 'category_changed',
                    itemId: sampleItemId,
                    title: 'SelfTest Item',
                    reason: 'Kategori item kamu diubah admin menjadi Map',
                    time: ts,
                    read: false
                }
            });
        } finally {
            await update(ref(db), { [`notifications/${testKey}_u`]: null }).catch(() => {});
        }
    });

    // 7. Beri / Cabut Badge, Verified & Official
    await runSafeTest('Badge, Verified & Official', `profiles/${selfUid}/{verified,badges}`, 'Admin', async () => {
        const vSnap = await get(ref(db, `profiles/${selfUid}/verified`));
        const origV = vSnap.exists() ? !!vSnap.val() : false;
        const oSnap = await get(ref(db, `profiles/${selfUid}/badges/official`));
        const origO = oSnap.exists() ? !!oSnap.val() : null;
        try {
            await adminWrite('SelfTest Badges', {
                [`profiles/${selfUid}/verified`]: origV,
                [`profiles/${selfUid}/badges/official`]: true,
                [`profiles/${selfUid}/badges/_selftest_b`]: true
            });
        } finally {
            await update(ref(db), {
                [`profiles/${selfUid}/badges/official`]: origO,
                [`profiles/${selfUid}/badges/_selftest_b`]: null
            }).catch(() => {});
        }
    });

    // 8. Banned & Buka Blokir
    await runSafeTest('Banned & Buka Blokir', `banned/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest Banned', {
                [`banned/${testKey}`]: { reason: 'SelfTest', until: ts + 60000, by: selfUid, at: ts }
            });
            await adminWrite('SelfTest Buka Blokir', { [`banned/${testKey}`]: null });
        } finally {
            await update(ref(db), { [`banned/${testKey}`]: null }).catch(() => {});
        }
    });

    // 9. Hapus Total Akun RTDB (5 Tahap)
    await runSafeTest('Hapus Akun RTDB (5 Tahap)', `profiles/users/notifications/usernames/comments/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest Setup Akun', {
                [`profiles/${testKey}`]: { username: 'selftest_u', role: 'user', itemCount: 0, approvedCount: 0 },
                [`users/${testKey}`]: { lastSeen: ts },
                [`notifications/${testKey}/n1`]: { type: 'accepted', title: 'Test', time: ts, read: true },
                [`usernames/${testKey}`]: testKey,
                [`comments/${testKey}/c1`]: { uid: testKey, username: 'selftest_u', text: 'test', createdAt: ts },
                [`votes_static/${testKey}/${testKey}`]: true
            });
            await adminWrite('SelfTest Hapus Interaksi', {
                [`comments/${testKey}/c1`]: null,
                [`votes_static/${testKey}/${testKey}`]: null
            });
            await adminWrite('SelfTest Hapus Privat & Indeks', {
                [`profiles/${testKey}`]: null,
                [`users/${testKey}`]: null,
                [`notifications/${testKey}`]: null,
                [`usernames/${testKey}`]: null
            });
            await adminWrite('SelfTest Audit Log', {
                [`auditLogs/${testKey}`]: { adminUid: selfUid, adminName: currentUsername || 'Admin', targetUid: testKey, action: 'selftest', details: 'ok', at: ts }
            });
        } finally {
            await update(ref(db), {
                [`profiles/${testKey}`]: null,
                [`users/${testKey}`]: null,
                [`notifications/${testKey}`]: null,
                [`usernames/${testKey}`]: null,
                [`comments/${testKey}`]: null,
                [`votes_static/${testKey}`]: null,
                [`auditLogs/${testKey}`]: null
            }).catch(() => {});
        }
    });

    // 10b. Simpan Keuntungan Badge (config/badgePerks) & Koreksi downloadCount
    await runSafeTest('Keuntungan Badge & DownloadCount', `config/badgePerks + items_public/${testKey}/downloadCount`, 'Admin', async () => {
        try {
            const pkSnap = await get(ref(db, 'config/badgePerks'));
            const curPk = (pkSnap.exists() && pkSnap.val()) ? pkSnap.val() : badgePerksConfig;
            await adminWrite('SelfTest BadgePerks & DL', {
                'config/badgePerks': curPk,
                [`items_public/${testKey}`]: { ...dummyItemPayload, downloadCount: 0 }
            });
            await adminWrite('SelfTest Edit DL Count', { [`items_public/${testKey}/downloadCount`]: 5 });
        } finally {
            await update(ref(db), { [`items_public/${testKey}`]: null }).catch(() => {});
        }
    });

    // 10. Simpan Tingkat Badge & Hitung Ulang Disetujui
    await runSafeTest('Tingkat Badge & Hitung Ulang', `config/badgeTiers + profiles/${selfUid}/approvedCount`, 'Admin', async () => {
        const [cSnap, aSnap] = await Promise.all([
            get(ref(db, 'config/badgeTiers')),
            get(ref(db, `profiles/${selfUid}/approvedCount`))
        ]);
        const curT = (cSnap.exists() && cSnap.val()) ? cSnap.val() : { tier1: 11, tier2: 21, tier3: 30 };
        const curA = Number.isFinite(Number(aSnap.val())) ? Math.max(0, Math.floor(Number(aSnap.val()))) : 0;
        await adminWrite('SelfTest Tiers & Recalc', {
            'config/badgeTiers': curT,
            [`profiles/${selfUid}/approvedCount`]: curA
        });
    });

    // 11. Tulis/Hapus Artikel, Antrean, Item Publik & Feedback
    await runSafeTest('Artikel, Antrean & Feedback', `articles/items_pending/items_public/feedback/${testKey}`, 'Admin', async () => {
        try {
            await adminWrite('SelfTest Konten', {
                [`articles/${testKey}`]: { title: 'SelfTest Artikel', description: 'Uji otomatis', coverImageUrl: 'https://files.catbox.moe/f7cz1u.png', createdAt: ts },
                [`items_pending/${testKey}`]: dummyItemPayload,
                [`feedback/${testKey}`]: { uid: selfUid, username: currentUsername || 'Admin', title: 'SelfTest', desc: 'Uji otomatis', status: 'Baru', createdAt: ts }
            });
            await adminWrite('SelfTest Promosi & Feedback', {
                [`items_public/${testKey}`]: dummyItemPayload,
                [`items_pending/${testKey}`]: null,
                [`feedback/${testKey}/status`]: 'Selesai'
            });
        } finally {
            await update(ref(db), {
                [`articles/${testKey}`]: null,
                [`items_pending/${testKey}`]: null,
                [`items_public/${testKey}`]: null,
                [`feedback/${testKey}`]: null
            }).catch(() => {});
        }
    });

    // 12. Aksi User (diuji pada sesi aktif: komentar, bintang, laporan link)
    await runSafeTest('Komentar, Bintang & Lapor Link', `comments/votes/link_reports/${testKey}`, 'User/Admin', async () => {
        try {
            await adminWrite('SelfTest User Ops Setup', { [`items_public/${testKey}`]: { ...dummyItemPayload, uid: selfUid } });
            await update(ref(db), {
                [`comments/${testKey}/${testKey}`]: { uid: selfUid, username: currentUsername || 'Admin', text: 'Uji komentar', createdAt: ts, parentId: null },
                [`items_public/${testKey}/votes/${selfUid}`]: true,
                [`items_public/${testKey}/stars`]: 1,
                [`link_reports/${testKey}/${selfUid}`]: { uid: selfUid, username: currentUsername || 'Admin', createdAt: ts }
            });
        } finally {
            await update(ref(db), {
                [`comments/${testKey}`]: null,
                [`items_public/${testKey}`]: null,
                [`link_reports/${testKey}`]: null
            }).catch(() => {});
        }
    });

    // Item yang butuh uji lintas peran / server Auth secara manual
    results.push(
        { action: 'Hapus Akun Firebase Auth', path: 'POST /api/admin-user', role: 'Admin', status: 'manual', label: 'Perlu uji manual' },
        { action: 'Tolak Ubah Kategori via Console', path: 'items_public/$id/category', role: 'User Biasa', status: 'manual', label: 'Perlu uji akun user' },
        { action: 'Upload, Klaim Badge & Ganti Username', path: 'items_pending + profiles/$uid', role: 'User Biasa', status: 'manual', label: 'Perlu uji akun user' }
    );

    if (out) {
        const okCount = results.filter(r => r.status === 'ok').length;
        const failCount = results.filter(r => r.status === 'fail').length;
        const manCount = results.filter(r => r.status === 'manual').length;
        const rowsHtml = results.map(r => {
            const cls = r.status === 'ok' ? 'perm-ok' : (r.status === 'manual' ? 'perm-manual' : 'perm-fail');
            return `<tr>
                <td><b>${escapeHtml(r.action)}</b></td>
                <td class="perm-path-cell">${escapeHtml(r.path)}</td>
                <td>${escapeHtml(r.role)}</td>
                <td class="${cls}">${escapeHtml(r.label)}</td>
            </tr>`;
        }).join('');
        out.innerHTML = `
            <div style="font-size:12px; font-weight:700; margin-bottom:8px; color:var(--text-main);">
                Ringkasan: <span class="perm-ok">${okCount} Lolos</span> &bull; <span class="perm-fail">${failCount} Gagal</span> &bull; <span class="perm-manual">${manCount} Uji Manual</span>
            </div>
            <div class="admin-perm-table-wrap">
                <table class="admin-perm-table">
                    <thead><tr><th>Aksi</th><th>Path</th><th>Peran</th><th>Hasil</th></tr></thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>`;
    }
    setButtonLoading(btn, false);
};

// --- ADMIN BAN / UNBAN / DELETE TOTAL AKUN + AUDIT LOGS ---
async function writeAuditLog(action, targetUid, details = '') {
    if (!currentUser || !isAdmin) return;
    try {
        await push(ref(db, 'auditLogs'), {
            adminUid: currentUser.uid,
            adminName: currentUsername || 'Admin',
            targetUid: targetUid || '',
            action,
            details: String(details || '').slice(0, 200),
            at: serverTimestamp()
        });
    } catch {}
}

window.selectBanDuration = (days, btnEl) => {
    selectedBanDays = Number(days) || 0;
    document.querySelectorAll('#admin-ban-duration-grid .admin-dur-btn').forEach(b => b.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
};

window.openAdminBanModal = (targetUid, uname) => {
    if (!isAdmin || !adminModeActive) return;
    document.getElementById('admin-ban-target-uid').value = targetUid;
    const lbl = document.getElementById('admin-ban-modal-user');
    if (lbl) lbl.textContent = `Target: @${uname}`;
    const rEl = document.getElementById('admin-ban-reason');
    if (rEl) rEl.value = '';
    selectedBanDays = 1;
    document.querySelectorAll('#admin-ban-duration-grid .admin-dur-btn').forEach(b => {
        b.classList.toggle('active', b.getAttribute('data-days') === '1');
    });
    window.openDialog('dialog-admin-ban');
};

window.submitAdminBanUser = async () => {
    if (!isAdmin || !adminModeActive || !currentUser) return;
    const targetUid = document.getElementById('admin-ban-target-uid')?.value;
    const reason = sanitizePlainText(document.getElementById('admin-ban-reason')?.value || '', 200);
    if (!targetUid || !reason) {
        window.showToast('Harap isi alasan pemblokiran.', 'error');
        return;
    }
    const btn = document.getElementById('btn-confirm-admin-ban');
    setButtonLoading(btn, true, 'Memblokir...');
    try {
        const until = selectedBanDays > 0 ? (Date.now() + selectedBanDays * 86400000) : 0;
        await adminWrite('Blokir Akun (RTDB)', {
            [`banned/${targetUid}`]: {
                reason,
                until,
                by: currentUser.uid,
                at: serverTimestamp()
            }
        });
        await writeAuditLog('ban', targetUid, `${selectedBanDays > 0 ? selectedBanDays + ' hari' : 'permanen'}: ${reason}`);

        let authNote = '';
        try {
            const tok = await currentUser.getIdToken();
            const r = await fetch('/api/admin-user', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
                body: JSON.stringify({ action: 'ban', targetUid })
            });
            const jr = await safeParseJsonResponse(r);
            if (!r.ok && jr && jr.configured === false) {
                authNote = ' (Diblokir via RTDB; untuk menonaktifkan di Firebase Auth pasang FIREBASE_SERVICE_ACCOUNT di Vercel.)';
            }
        } catch {}
        window.closeDialog('dialog-admin-ban');
        window.showModalAlert(`Akun berhasil diblokir.${authNote}`);
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : 'Gagal memblokir akun. Periksa koneksi dan aturan RTDB.');
    } finally {
        setButtonLoading(btn, false);
    }
};

window.unbanAdminUser = (targetUid, uname) => {
    if (!isAdmin || !adminModeActive) return;
    window.showModalConfirm(`Buka blokir akun @${uname}?`, async () => {
        try {
            await adminWrite('Buka Blokir Akun', { [`banned/${targetUid}`]: null });
            await writeAuditLog('unban', targetUid, `@${uname}`);
            try {
                const tok = await currentUser.getIdToken();
                await fetch('/api/admin-user', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
                    body: JSON.stringify({ action: 'unban', targetUid })
                });
            } catch {}
            window.showToast(`Blokir @${uname} telah dibuka.`, 'success');
        } catch (err) {
            window.showModalAlert(err?.isAdminWriteError ? err.message : 'Gagal membuka blokir akun.');
        }
    });
};

window.selectDeleteItemsMode = (mode) => {
    selectedDeleteItemsMode = mode === 'delete' ? 'delete' : 'anonymize';
    document.getElementById('admin-del-opt-anon')?.classList.toggle('active', selectedDeleteItemsMode === 'anonymize');
    document.getElementById('admin-del-opt-purge')?.classList.toggle('active', selectedDeleteItemsMode === 'delete');
};

window.openAdminDeleteUserModal = (targetUid, uname) => {
    if (!isAdmin || !adminModeActive) return;
    document.getElementById('admin-del-target-uid').value = targetUid;
    document.getElementById('admin-del-target-username').value = uname;
    const desc = document.getElementById('admin-del-modal-desc');
    if (desc) desc.textContent = `Anda akan menghapus total akun @${uname} beserta profil, username, notifikasi, interaksi, dan datanya secara bertahap. Aksi aman diulang jika terputus.`;
    const inp = document.getElementById('admin-del-confirm-input');
    if (inp) inp.value = '';
    window.selectDeleteItemsMode('anonymize');
    window.openDialog('dialog-admin-delete-user');
};

window.submitAdminDeleteUser = async () => {
    if (!isAdmin || !adminModeActive || !currentUser) return;
    const targetUid = document.getElementById('admin-del-target-uid')?.value;
    const targetUname = document.getElementById('admin-del-target-username')?.value || '';
    const typed = (document.getElementById('admin-del-confirm-input')?.value || '').trim();
    if (!targetUid || typed !== targetUname) {
        window.showToast(`Ketik persis "${targetUname}" untuk konfirmasi.`, 'error');
        return;
    }
    const btn = document.getElementById('btn-confirm-admin-del');
    setButtonLoading(btn, true, 'Tahap 1/5...');
    TopLoader.start();

    const completedStages = [];
    try {
        // TAHAP 1: Data Publik & Antrean (item milik user)
        const pubPatch = {};
        const [pubSnap, pendSnap] = await Promise.all([
            get(ref(db, 'items_public')),
            get(ref(db, 'items_pending'))
        ]);
        if (pubSnap.exists()) {
            pubSnap.forEach(c => {
                if (c.key.startsWith('_perm')) return;
                const v = c.val();
                if (v && v.uid === targetUid) {
                    if (selectedDeleteItemsMode === 'delete') {
                        pubPatch[`items_public/${c.key}`] = null;
                        pubPatch[`item_blobs/${c.key}`] = null;
                    } else {
                        pubPatch[`items_public/${c.key}/username`] = 'Akun dihapus';
                        pubPatch[`items_public/${c.key}/uid`] = 'deleted_user';
                    }
                }
            });
        }
        if (pendSnap.exists()) {
            pendSnap.forEach(c => {
                if (c.key.startsWith('_perm')) return;
                const v = c.val();
                if (v && v.uid === targetUid) {
                    pubPatch[`items_pending/${c.key}`] = null;
                }
            });
        }
        if (Object.keys(pubPatch).length > 0) {
            await adminWrite('Data Publik (Item User)', pubPatch);
        }
        completedStages.push('Data Publik');

        // TAHAP 2: Interaksi (Votes/Bintang & Komentar milik user)
        setButtonLoading(btn, true, 'Tahap 2/5...');
        const interactionPatch = {};
        if (pubSnap.exists()) {
            pubSnap.forEach(c => {
                if (c.key.startsWith('_perm')) return;
                const v = c.val();
                if (v && v.votes && v.votes[targetUid]) {
                    const voteKeys = Object.keys(v.votes);
                    const nextStars = Math.max(0, (typeof v.stars === 'number' ? v.stars : voteKeys.length) - 1);
                    interactionPatch[`items_public/${c.key}/votes/${targetUid}`] = null;
                    interactionPatch[`items_public/${c.key}/stars`] = nextStars;
                }
            });
        }
        Object.entries(latestStaticVotes || {}).forEach(([sid, vMap]) => {
            if (vMap && vMap[targetUid]) {
                interactionPatch[`votes_static/${sid}/${targetUid}`] = null;
            }
        });
        try {
            const comSnap = await get(ref(db, 'comments'));
            if (comSnap.exists()) {
                comSnap.forEach(itemNode => {
                    itemNode.forEach(cNode => {
                        const cv = cNode.val();
                        if (cv && cv.uid === targetUid) {
                            interactionPatch[`comments/${itemNode.key}/${cNode.key}`] = null;
                        }
                    });
                });
            }
        } catch {}
        if (Object.keys(interactionPatch).length > 0) {
            await adminWrite('Interaksi (Bintang & Komentar)', interactionPatch);
        }
        completedStages.push('Interaksi');

        // TAHAP 3: Data Privat & Profil (profiles, users, notifications)
        setButtonLoading(btn, true, 'Tahap 3/5...');
        await adminWrite('Data Privat (Profil, User & Notifikasi)', {
            [`profiles/${targetUid}`]: null,
            [`users/${targetUid}`]: null,
            [`notifications/${targetUid}`]: null
        });
        completedStages.push('Data Privat');

        // TAHAP 4: Indeks Username
        setButtonLoading(btn, true, 'Tahap 4/5...');
        const idxPatch = {};
        if (targetUname) {
            const dbKey = toUsernameDbKey(targetUname);
            idxPatch[`usernames/${dbKey}`] = null;
            const lowKey = targetUname.toLowerCase();
            if (lowKey !== dbKey && !lowKey.includes('.')) {
                idxPatch[`usernames/${lowKey}`] = null;
            }
        }
        if (Object.keys(idxPatch).length > 0) {
            await adminWrite('Indeks Username', idxPatch);
        }
        completedStages.push('Indeks Username');

        // TAHAP 5: Log Aktivitas Admin
        setButtonLoading(btn, true, 'Tahap 5/5...');
        const logKey = push(ref(db, 'auditLogs')).key;
        await adminWrite('Log Aktivitas', {
            [`auditLogs/${logKey}`]: {
                adminUid: currentUser.uid,
                adminName: currentUsername || 'Admin',
                targetUid,
                action: 'delete_account',
                details: `@${targetUname} (items: ${selectedDeleteItemsMode})`,
                at: serverTimestamp()
            }
        });
        completedStages.push('Log Aktivitas');

        // TAHAP 6: Hapus akun di Firebase Auth via Vercel Serverless (/api/admin-user)
        let authMsg = `Akun @${targetUname} berhasil dihapus total dari Realtime Database (${completedStages.length}/5 tahap) dan Firebase Auth.`;
        try {
            const tok = await currentUser.getIdToken();
            const r = await fetch('/api/admin-user', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
                body: JSON.stringify({ action: 'delete', targetUid })
            });
            const jr = await safeParseJsonResponse(r);
            if (!r.ok || !jr || !jr.ok) {
                await adminWrite('Blokir Cadangan Akun Dihapus', {
                    [`banned/${targetUid}`]: {
                        reason: 'Akun telah dihapus oleh Admin.',
                        until: 0,
                        by: currentUser.uid,
                        at: serverTimestamp()
                    }
                });
                const detailNote = (jr && jr.invalidFormat && jr.error)
                    ? jr.error
                    : 'Endpoint /api/admin-user belum memiliki FIREBASE_SERVICE_ACCOUNT di Vercel.';
                authMsg =
                    `Seluruh data RTDB akun @${targetUname} berhasil dibersihkan (${completedStages.join(', ')}) dan akses login diblokir.\n\n` +
                    `Catatan Firebase Auth: ${detailNote} Hapus akun Auth secara manual di Firebase Console → Authentication → Users (UID: ${targetUid}).`;
            }
        } catch {
            await adminWrite('Blokir Cadangan Akun Dihapus', {
                [`banned/${targetUid}`]: {
                    reason: 'Akun telah dihapus oleh Admin.',
                    until: 0,
                    by: currentUser.uid,
                    at: serverTimestamp()
                }
            }).catch(() => {});
            authMsg =
                `Seluruh data RTDB akun @${targetUname} berhasil dibersihkan (${completedStages.join(', ')}) dan akses login diblokir.\n\n` +
                `Catatan Firebase Auth: Hapus akun Auth secara manual di Firebase Console → Authentication → Users (UID: ${targetUid}).`;
        }

        window.closeDialog('dialog-admin-delete-user');
        window.showModalAlert(authMsg);
    } catch (err) {
        const msg = err?.isAdminWriteError
            ? err.message
            : `Gagal pada tahap penghapusan akun: ${err?.message || 'Periksa koneksi.'}`;
        const progressNote = completedStages.length > 0
            ? `\n\nTahap yang sudah selesai: ${completedStages.join(', ')}. Anda dapat mengulangi aksi untuk melanjutkan sisa tahap.`
            : '';
        window.showModalAlert(msg + progressNote);
    } finally {
        setButtonLoading(btn, false);
        TopLoader.done();
    }
};

function generateDefaultAvatar(name) {
    const c = document.createElement('canvas');
    c.width = 100;
    c.height = 100;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ff8c00';
    ctx.fillRect(0, 0, 100, 100);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 50px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((name || '?').charAt(0).toUpperCase(), 50, 50);
    return c.toDataURL('image/jpeg', 0.8);
}

let pendingRegisterUsername = '';

function isInAppBrowserEnv() {
    try {
        const ua = navigator.userAgent || '';
        return /FBAN|FBAV|Instagram|WhatsApp|Line\/|TikTok|musical_ly|BytedanceWebview|Twitter|Snapchat|; wv\)/i.test(ua);
    } catch {
        return false;
    }
}

window.copyCurrentPageLink = () => {
    const url = window.location.href || 'https://stecy-master.web.id/';
    window.copyText(url);
};

function updateWebViewOAuthNotice() {
    const box = document.getElementById('webview-oauth-warning');
    if (!box) return;
    if (isInAppBrowserEnv()) box.classList.remove('hidden');
    else box.classList.add('hidden');
}

// updateWebViewOAuthNotice dipanggil di bootstrapAuthAndApp()

window.clearAuthFieldError = (field) => {
    const el = document.getElementById('auth-err-' + field);
    if (el) el.innerText = '';
    const gErr = document.getElementById('login-error');
    if (gErr) gErr.innerText = '';
};

function setAuthFieldError(field, msg) {
    const el = document.getElementById('auth-err-' + field);
    if (el) el.innerText = msg || '';
}

let regUsernameCheckTimer = null;
window.onRegisterUsernameInput = (val) => {
    const clean = String(val || '').trim();
    window.clearAuthFieldError('username');
    if (!clean) return;
    if (!/^[a-zA-Z0-9_]{3,16}$/.test(clean)) {
        setAuthFieldError('username', 'Gunakan 3-16 karakter (huruf, angka, atau underscore _).');
        return;
    }
    clearTimeout(regUsernameCheckTimer);
    regUsernameCheckTimer = setTimeout(async () => {
        try {
            const snap = await get(ref(db, `usernames/${clean.toLowerCase()}`));
            if (snap.exists()) {
                setAuthFieldError('username', 'Username sudah dipakai orang lain.');
            }
        } catch {}
    }, 350);
};

window.onAuthPasswordInput = (val) => {
    window.clearAuthFieldError('password');
    const wrap = document.getElementById('auth-password-strength');
    const bar = document.getElementById('auth-strength-bar');
    const lbl = document.getElementById('auth-strength-label');
    if (!wrap || !bar || !lbl) return;
    if (!isSignUpMode || !val) {
        wrap.classList.add('hidden');
        return;
    }
    wrap.classList.remove('hidden');
    let score = 0;
    if (val.length >= 8) score++;
    if (val.length >= 10) score++;
    if (/[A-Z]/.test(val) && /[a-z]/.test(val)) score++;
    if (/[0-9]/.test(val) || /[^a-zA-Z0-9]/.test(val)) score++;

    if (score <= 1) {
        bar.style.width = '30%';
        bar.style.backgroundColor = 'var(--danger)';
        lbl.style.color = 'var(--danger)';
        lbl.innerText = 'Lemah';
    } else if (score === 2 || score === 3) {
        bar.style.width = '68%';
        bar.style.backgroundColor = '#F59E0B';
        lbl.style.color = '#D97706';
        lbl.innerText = 'Sedang';
    } else {
        bar.style.width = '100%';
        bar.style.backgroundColor = 'var(--success)';
        lbl.style.color = 'var(--success)';
        lbl.innerText = 'Kuat';
    }
};

window.setAuthMode = (mode) => {
    const nextRegister = mode === 'register';
    isSignUpMode = nextRegister;

    const seg = document.querySelector('.auth-segmented-switch');
    const tabLogin = document.getElementById('auth-tab-login');
    const tabReg = document.getElementById('auth-tab-register');
    const titleEl = document.getElementById('auth-form-title');
    const subEl = document.getElementById('auth-form-subtitle');
    const userWrap = document.getElementById('auth-register-username-wrap');
    const confWrap = document.getElementById('auth-register-confirm-wrap');
    const forgotWrap = document.getElementById('auth-forgot-wrap');
    const submitBtn = document.getElementById('auth-submit-btn');
    const promptEl = document.getElementById('auth-switch-prompt');
    const actionEl = document.getElementById('auth-switch-action');
    const panel = document.getElementById('auth-fields-panel');
    const strWrap = document.getElementById('auth-password-strength');

    ['username', 'email', 'password', 'confirm'].forEach(window.clearAuthFieldError);

    if (panel) {
        panel.classList.add('is-switching');
        setTimeout(() => panel.classList.remove('is-switching'), 190);
    }

    if (seg) seg.classList.toggle('mode-register', nextRegister);
    if (tabLogin) { tabLogin.classList.toggle('active', !nextRegister); tabLogin.setAttribute('aria-selected', String(!nextRegister)); }
    if (tabReg) { tabReg.classList.toggle('active', nextRegister); tabReg.setAttribute('aria-selected', String(nextRegister)); }

    if (titleEl) titleEl.innerText = nextRegister ? 'BUAT AKUN BARU' : 'MASUK KE AKUN';
    if (subEl) subEl.innerText = nextRegister
        ? 'Lengkapi data di bawah untuk membuat akun StecyMaster.'
        : 'Masuk untuk mengunduh, memberi bintang, dan mengunggah konten.';
    if (userWrap) userWrap.classList.toggle('open', nextRegister);
    if (confWrap) confWrap.classList.toggle('open', nextRegister);
    if (forgotWrap) forgotWrap.classList.toggle('hidden', nextRegister);
    if (submitBtn) submitBtn.innerText = nextRegister ? 'Daftar' : 'Masuk';
    if (promptEl) promptEl.innerText = nextRegister ? 'Sudah punya akun?' : 'Belum punya akun?';
    if (actionEl) actionEl.innerText = nextRegister ? 'Masuk' : 'Daftar di sini';
    const gLabel = document.getElementById('google-auth-btn-label');
    const gHelp = document.getElementById('google-auth-helper');
    if (gLabel) gLabel.textContent = nextRegister ? 'Daftar dengan Google' : 'Masuk dengan Google';
    if (gHelp) gHelp.textContent = nextRegister ? 'Buat akun baru dan pilih username setelah memilih akun Google.' : 'Gunakan akun Google yang sudah terdaftar.';
    if (!nextRegister && strWrap) strWrap.classList.add('hidden');
};

window.toggleAuthMode = () => {
    window.setAuthMode(isSignUpMode ? 'login' : 'register');
};

// Email buatan sendiri lewat server; kalau belum diatur, pakai email bawaan Firebase
async function sendResetMail(email) {
    const res = await fetch('/api/auth/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) }).catch(() => null);
    if (res?.ok) return;
    if (res?.status === 429) throw new Error('Terlalu sering. Tunggu sebentar lalu coba lagi.');
    await sendPasswordResetEmail(auth, email);
}
window.sendResetMail = sendResetMail;

window.promptForgotPassword = async () => {
    const email = (document.getElementById('auth-email')?.value || '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setAuthFieldError('email', 'Masukkan alamat email akun Anda terlebih dahulu untuk reset password.');
        document.getElementById('auth-email')?.focus();
        return;
    }
    try {
        await sendResetMail(email);
        window.showModalAlert(`Kalau ${email} terdaftar, link reset sudah dikirim. Periksa kotak masuk atau folder Spam.`);
    } catch (err) {
        window.showModalAlert('Gagal mengirim email reset password: ' + (err?.message || ''));
    }
};

window.processEmailAuth = async () => {
    ['username', 'email', 'password', 'confirm'].forEach(window.clearAuthFieldError);
    const email = (document.getElementById('auth-email')?.value || '').trim();
    const password = document.getElementById('auth-password')?.value || '';
    const regUsername = (document.getElementById('auth-reg-username')?.value || '').trim();
    const confPassword = document.getElementById('auth-password-confirm')?.value || '';

    let hasErr = false;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setAuthFieldError('email', 'Format email tidak valid.');
        hasErr = true;
    }
    if (password.length < 8) {
        setAuthFieldError('password', 'Password minimal 8 karakter.');
        hasErr = true;
    }
    if (isSignUpMode) {
        if (!/^[a-zA-Z0-9_]{3,16}$/.test(regUsername)) {
            setAuthFieldError('username', 'Username wajib 3-16 karakter (huruf, angka, underscore).');
            hasErr = true;
        }
        if (password !== confPassword) {
            setAuthFieldError('confirm', 'Konfirmasi password tidak cocok.');
            hasErr = true;
        }
    }
    if (hasErr) return;

    const btn = document.getElementById('auth-submit-btn');
    const origText = btn ? btn.innerText : (isSignUpMode ? 'Daftar' : 'Masuk');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="loader-inline"></span> <span>${isSignUpMode ? 'Mendaftar...' : 'Memeriksa...'}</span>`;
    }

    try {
        if (isSignUpMode) {
            const unSnap = await get(ref(db, `usernames/${regUsername.toLowerCase()}`));
            if (unSnap.exists()) {
                setAuthFieldError('username', 'Username sudah dipakai orang lain.');
                if (btn) { btn.disabled = false; btn.innerText = origText; }
                return;
            }
            pendingRegisterUsername = regUsername;
            const cred = await createUserWithEmailAndPassword(auth, email, password);
            if (cred && cred.user) {
                const dp = generateDefaultAvatar(regUsername);
                const updates = {};
                updates[`usernames/${regUsername.toLowerCase()}`] = cred.user.uid;
                updates[`profiles/${cred.user.uid}`] = {
                    username: regUsername,
                    avatar: dp,
                    role: 'user',
                    joinedAt: serverTimestamp(),
                    itemCount: 0,
                    points: 0
                };
                await update(ref(db), updates);
                try { await sendEmailVerification(cred.user); } catch {}
                pendingRegisterUsername = '';
            }
        } else {
            await signInWithEmailAndPassword(auth, email, password);
        }
    } catch (err) {
        const errEl = document.getElementById('login-error');
        const code = err?.code || '';
        let friendly = err?.message || 'Gagal memproses autentikasi.';
        if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
            friendly = 'Email atau password salah.';
        } else if (code === 'auth/email-already-in-use') {
            friendly = 'Email ini sudah terdaftar. Silakan masuk.';
        } else if (code === 'auth/too-many-requests') {
            friendly = 'Terlalu banyak percobaan gagal. Coba lagi beberapa saat.';
        }
        if (errEl) errEl.innerText = friendly;
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = origText;
        }
    }
};

if (/StecyMasterApp/.test(navigator.userAgent)) document.documentElement.classList.add('in-apk');
window.loginGoogle = async () => {
    // Google menolak login di dalam WebView, jadi di APK pakai email & password
    if (/StecyMasterApp/.test(navigator.userAgent)) {
        window.showModalAlert('Login Google tidak bisa dipakai di aplikasi. Masuk pakai email dan password. Kalau akunmu dibuat lewat Google, pakai "Lupa Password" untuk membuat password.');
        return;
    }
    if (isInAppBrowserEnv()) {
        updateWebViewOAuthNotice();
        window.showModalAlert('Google memblokir login di browser dalam aplikasi (WhatsApp/Instagram/TikTok). Buka halaman ini di Chrome atau browser bawaan HP Anda.');
        return;
    }

    const gBtn = document.getElementById('btn-google-login');
    const origHtml = gBtn ? gBtn.innerHTML : '';
    if (gBtn) {
        gBtn.disabled = true;
        gBtn.innerHTML = `<span class="loader-inline"></span> <span>Menghubungkan Google...</span>`;
    }

    sessionStorage.setItem('stecy_google_intent', isSignUpMode ? 'register' : 'login');
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    try {
        await signInWithPopup(auth, provider);
    } catch (err) {
        const code = err?.code || '';
        const shouldFallbackRedirect =
            code === 'auth/popup-blocked' ||
            code === 'auth/operation-not-supported-in-this-environment' ||
            code === 'auth/cancelled-popup-request' ||
            code === 'auth/popup-closed-by-user';

        if (shouldFallbackRedirect) {
            try {
                sessionStorage.setItem('stecy_google_redirect_pending', '1');
                await signInWithRedirect(auth, provider);
                return;
            } catch (redErr) {
                sessionStorage.removeItem('stecy_google_redirect_pending');
                window.showModalAlert((currentLang === 'id' ? 'Gagal masuk dengan Google: ' : 'Google login failed: ') + (redErr?.message || ''));
            }
        } else {
            window.showModalAlert((currentLang === 'id' ? 'Gagal masuk dengan Google: ' : 'Google login failed: ') + (err?.message || ''));
        }
    } finally {
        if (gBtn) {
            gBtn.disabled = false;
            gBtn.innerHTML = origHtml;
        }
    }
};


window.proceedRegisterFromGoogleModal = () => {
    sessionStorage.removeItem('stecy_google_intent');
    window.closeDialog('dialog-google-unregistered');
    window.switchScreen('screen-username');
};

window.cancelUnregisteredGoogleLogin = async () => {
    sessionStorage.removeItem('stecy_google_intent');
    window.closeDialog('dialog-google-unregistered');
    try {
        const u = auth.currentUser;
        if (u) {
            const createdMs = Date.parse(u.metadata?.creationTime || '') || 0;
            const isJustCreated = createdMs > 0 && (Date.now() - createdMs) < 120000;
            if (isJustCreated) {
                try { await u.delete(); } catch { await signOut(auth); }
            } else {
                await signOut(auth);
            }
        }
    } catch {}
    window.switchScreen('screen-login');
};

window.customLogout = () => {
    window.closeAllDrawers();
    window.showModalConfirm(currentLang === 'id' ? "Keluar dari Akun?" : "Logout from Account?", () => {
        clearLastUserSnapshot();
        document.documentElement.classList.remove('has-auth-snap');
        detachOwnProfileListener();
        detachNotificationListener();
        detachAdminListeners();
        signOut(auth).then(() => {
            isAdmin = false;
            currentUser = null;
            currentUsername = null;
            window.switchScreen('screen-login');
            updateHeaderAuthUI();
        });
    });
};

function updateHeaderAuthUI() {
    const loginBtn = document.getElementById('btn-login-header');
    const adminMenu = document.getElementById('drawer-menu-admin');
    const adminToggle = document.getElementById('drawer-menu-admin-toggle');
    const profImg = document.getElementById('sidebar-profile-img');
    const profName = document.getElementById('sidebar-name');
    const profRole = document.getElementById('sidebar-role');
    const authSection = document.getElementById('sidebar-auth-section');

    if (currentUser) {
        if (loginBtn) loginBtn.classList.add('hidden');
        if (authSection) authSection.classList.add('hidden');
        if (isAdmin) {
             if (adminToggle) adminToggle.classList.remove('hidden');
             const cb = document.getElementById('admin-mode-checkbox');
             if (cb) cb.checked = adminModeActive;
             if (adminMenu) {
                 if (adminModeActive) adminMenu.classList.remove('hidden');
                 else adminMenu.classList.add('hidden');
             }
        } else {
             if (adminMenu) adminMenu.classList.add('hidden');
             if (adminToggle) adminToggle.classList.add('hidden');
        }
    } else {
        if (loginBtn) loginBtn.classList.remove('hidden');
        if (authSection) authSection.classList.remove('hidden');
        if (adminMenu) adminMenu.classList.add('hidden');
        if (adminToggle) adminToggle.classList.add('hidden');
        if (profImg) profImg.src = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'%3E%3Crect width='60' height='60' fill='%232A2D34'/%3E%3Ccircle cx='30' cy='22' r='10' fill='%238E939E'/%3E%3Cpath d='M12 52c0-10 8-16 18-16s18 6 18 16' fill='%238E939E'/%3E%3C/svg%3E"; 
        if (profName) profName.innerText = currentLang === 'id' ? "Akun" : "Account"; 
        if (profRole) profRole.innerHTML = "";
    }
}

window.toggleAdminMode = () => {
    adminModeActive = !adminModeActive;
    sessionStorage.setItem('adminMode', adminModeActive);
    updateHeaderAuthUI();
    if (currentUser && allProfilesMap[currentUser.uid]) {
        updateCurrentUserProfileDisplay(allProfilesMap[currentUser.uid]);
    }
    renderItemsToUI(true);
    if (adminModeActive && isAdmin) {
        const onAdminScreen = !document.getElementById('screen-admin')?.classList.contains('hidden');
        if (onAdminScreen) {
            loadPendingItems();
            loadAdminFeedback();
        }
    } else {
        detachAdminListeners();
    }
};

const LAST_USER_SNAP_KEY = 'stecy_last_user_snapshot_v1';
let authReadyResolve = null;
const authReady = new Promise(resolve => { authReadyResolve = resolve; });
let authConnectTimer = null;
let profileRetryTimer = null;
let authListenerInitialized = false;

function saveLastUserSnapshot(snapObj) {
    try {
        if (!snapObj || !snapObj.uid) return;
        localStorage.setItem(LAST_USER_SNAP_KEY, JSON.stringify({
            uid: String(snapObj.uid),
            username: String(snapObj.username || 'User'),
            avatar: typeof snapObj.avatar === 'string' && snapObj.avatar.length < 150000 ? snapObj.avatar : '',
            bio: typeof snapObj.bio === 'string' ? snapObj.bio.slice(0, 100) : '',
            role: String(snapObj.role || 'Anggota'),
            isAdmin: !!snapObj.isAdmin,
            verified: !!snapObj.verified,
            approvedCount: Math.max(0, Number(snapObj.approvedCount) || 0),
            badges: (snapObj.badges && typeof snapObj.badges === 'object') ? snapObj.badges : {},
            equippedBadge: snapObj.equippedBadge !== undefined ? snapObj.equippedBadge : null,
            pinnedItems: snapObj.pinnedItems || null,
            savedAt: Date.now()
        }));
    } catch {}
}

function loadLastUserSnapshot() {
    try {
        const raw = localStorage.getItem(LAST_USER_SNAP_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.uid && parsed.username) return parsed;
    } catch {}
    return null;
}

function clearLastUserSnapshot() {
    try { localStorage.removeItem(LAST_USER_SNAP_KEY); } catch {}
}

function setAuthRetryBanner(show, msg = 'Menyambungkan profil akun...') {
    const el = document.getElementById('auth-retry-banner');
    const txt = document.getElementById('auth-retry-banner-text');
    if (txt && msg) txt.textContent = msg;
    if (el) el.classList.toggle('hidden', !show);
}

window.retryInitialAuthCheck = () => {
    const statusTxt = document.getElementById('splash-status-text');
    const retryWrap = document.getElementById('splash-retry-wrap');
    if (statusTxt) statusTxt.textContent = 'Menyambungkan ulang...';
    if (retryWrap) retryWrap.classList.add('hidden');
    if (auth.currentUser) {
        loadUserProfileWithRetry(auth.currentUser, 0);
    } else {
        window.location.reload();
    }
};

window.retryAuthProfileSync = () => {
    if (currentUser) {
        setAuthRetryBanner(true, 'Menyambungkan ulang profil...');
        loadUserProfileWithRetry(currentUser, 0);
    }
};

let initialUserSnapshot = null;

function withTimeout(promise, ms = 5500, label = 'TIMEOUT') {
    return new Promise((resolve, reject) => {
        let done = false;
        const tid = setTimeout(() => {
            if (!done) {
                done = true;
                const err = new Error(label);
                err.code = 'TIMEOUT';
                reject(err);
            }
        }, ms);
        Promise.resolve(promise).then(
            (val) => { if (!done) { done = true; clearTimeout(tid); resolve(val); } },
            (err) => { if (!done) { done = true; clearTimeout(tid); reject(err); } }
        );
    });
}

function resolveAuthReadyOnce(user) {
    clearTimeout(authConnectTimer);
    if (!authResolved) {
        authResolved = true;
        if (typeof authReadyResolve === 'function') authReadyResolve(user || null);
    }
}

async function proceedToHome(user, pData, adminAlreadyChecked = false) {
     try {
         currentUsername = pData.username || currentUsername || 'User';
         if (!parseTimestampMs(pData.joinedAt || pData.createdAt) && user && user.metadata && user.metadata.creationTime) {
             const authCreatedMs = parseTimestampMs(user.metadata.creationTime);
             if (authCreatedMs > 0) {
                 pData.joinedAt = authCreatedMs;
                 update(ref(db, `profiles/${user.uid}`), { joinedAt: authCreatedMs }).catch(() => {});
             }
         }
         if (!adminAlreadyChecked) {
             let inAdminsNode = isAdmin;
             try {
                 const admSnap = await withTimeout(get(ref(db, `admins/${user.uid}`)), 4000, 'ADM_TIMEOUT');
                 inAdminsNode = admSnap.exists() && admSnap.val() === true;
             } catch (e) {}
             isAdmin = inAdminsNode;
         }

         resolveAuthReadyOnce(user);
         setAuthRetryBanner(false);
         updateCurrentUserProfileDisplay(pData);

         const dp = pData.avatar || user.photoURL || generateDefaultAvatar(currentUsername);
         const profImgEl = document.getElementById('profile-img');
         const sideImgEl = document.getElementById('sidebar-profile-img');
         if (profImgEl) profImgEl.src = dp;
         if (sideImgEl) sideImgEl.src = dp;

         const iUserEl = document.getElementById('input-self-username');
         if (iUserEl) iUserEl.value = currentUsername;
         const iBio = document.getElementById('input-self-bio');
         if (iBio) iBio.value = pData.bio || '';

         updateHeaderAuthUI();
         updateUsernameSettingsLabelForRole();
         loadNotifications();

         if (activeScreenId === 'screen-login' || activeScreenId === 'screen-username' || activeScreenId === 'screen-error') {
             window.switchScreen('screen-home');
         } else if (document.getElementById(activeScreenId)?.classList.contains('hidden')) {
             window.switchScreen('screen-home');
         }
         hideSplashScreen();
         fetchAllItemsAndRender();
     } catch (e) {
         resolveAuthReadyOnce(user);
         hideSplashScreen();
         fetchAllItemsAndRender();
     }
}

async function loadUserProfileWithRetry(user, attempt = 0) {
    if (!user || !currentUser || currentUser.uid !== user.uid) return;
    clearTimeout(profileRetryTimer);
    // Pastikan authReady LANGSUNG selesai agar tombol Profil / Upload tidak pernah menggantung
    resolveAuthReadyOnce(user);
    hideSplashScreen();

    try {
        // Jalankan cek banned & admins di jalur paralel ringan (timeout cepat 3 detik)
        const [banRes, profRes, admRes] = await Promise.allSettled([
            withTimeout(get(ref(db, `banned/${user.uid}`)), 3000, 'BAN_TIMEOUT'),
            withTimeout(get(ref(db, `profiles/${user.uid}`)), 3200, 'PROF_TIMEOUT'),
            withTimeout(get(ref(db, `admins/${user.uid}`)), 3000, 'ADM_TIMEOUT')
        ]);

        if (banRes.status === 'fulfilled' && banRes.value.exists()) {
            const bVal = banRes.value.val() || {};
            const until = Number(bVal.until) || 0;
            if (until === 0 || until > Date.now()) {
                const rEl = document.getElementById('banned-reason-text');
                const uEl = document.getElementById('banned-until-text');
                if (rEl) rEl.textContent = t('Alasan: ', 'Reason: ') + (bVal.reason || t('Melanggar aturan komunitas.', 'Community guideline violation.'));
                if (uEl) uEl.textContent = until === 0 ? t('Durasi: Permanen', 'Duration: Permanent') : (t('Berakhir pada: ', 'Ends at: ') + formatDate(until));
                clearLastUserSnapshot();
                document.documentElement.classList.remove('has-auth-snap');
                await signOut(auth);
                window.switchScreen('screen-banned');
                return;
            }
        }
        if (admRes.status === 'fulfilled') {
            isAdmin = admRes.value.exists() && admRes.value.val() === true;
            if (isAdmin) allAdminsMap[user.uid] = true;
            updateHeaderAuthUI();
        }
        if (profRes.status === 'rejected') throw profRes.reason;
        const pSnap = profRes.value;
        const googleIntent = sessionStorage.getItem('stecy_google_intent') || '';
        const isGoogleUser = Array.isArray(user.providerData) && user.providerData.some(p => p.providerId === 'google.com');

        if (pSnap.exists() && pSnap.val().username) {
            sessionStorage.removeItem('stecy_google_intent');
            allProfilesMap[user.uid] = pSnap.val();
            globalProfilesCache[user.uid] = pSnap.val();
            if (isGoogleUser && googleIntent === 'register') {
                window.showToast(t('Akun sudah terdaftar, kamu langsung masuk.', 'Account already registered, signed in directly.'), 'success');
            }
            await proceedToHome(user, pSnap.val(), admRes.status === 'fulfilled');
            // Pasang listener live SETELAH tampilan profil siap agar tidak memperlambat boot
            bindOwnProfileRealtimeListener(user.uid);
        } else {
            const uSnap = await get(ref(db, `users/${user.uid}/username`));
            if (uSnap.exists() && uSnap.val()) {
                sessionStorage.removeItem('stecy_google_intent');
                const oldUsername = uSnap.val();
                const oldUserLower = oldUsername.toLowerCase();
                const isAdm = (await get(ref(db, `admins/${user.uid}`))).val() === true;
                const updates = {};
                updates[`profiles/${user.uid}`] = { username: oldUsername, role: isAdm ? 'admin' : 'user', joinedAt: serverTimestamp(), avatar: user.photoURL || '', itemCount: 0, approvedCount: 0, points: 0 };
                updates[`usernames/${oldUserLower}`] = user.uid;
                await update(ref(db), updates);
                await proceedToHome(user, updates[`profiles/${user.uid}`]);
                bindOwnProfileRealtimeListener(user.uid);
            } else if (isGoogleUser && googleIntent === 'login') {
                window.switchScreen('screen-login');
                window.openDialog('dialog-google-unregistered');
            } else {
                sessionStorage.removeItem('stecy_google_intent');
                window.switchScreen('screen-username');
            }
        }
    } catch (err) {
        console.warn('[loadUserProfileWithRetry] Transient error, keeping session:', err);
        // Tetap tampilkan profil dari snapshot lokal, coba sinkron diam-diam di latar belakang
        bindOwnProfileRealtimeListener(user.uid);
        if (attempt >= 1) {
            setAuthRetryBanner(true, t('Menyinkronkan profil di latar belakang...', 'Syncing profile in background...'));
        }
        const delays = [1500, 3500, 7000];
        if (attempt < delays.length) {
            profileRetryTimer = setTimeout(() => loadUserProfileWithRetry(user, attempt + 1), delays[attempt]);
        }
    }
}

let splashForceExitTimer = null;

function bootstrapAuthAndApp() {
    try {
        window.applyTheme();
        window.setLang(currentLang);
        renderCategoryChips();
        updateWebViewOAuthNotice();
    } catch (uiInitErr) {
        console.warn('[UIInit]', uiInitErr);
    }

    // 1. Hydrate instan (0ms) seluruh UI Profil, Sidebar & Beranda dari snapshot lokal!
    initialUserSnapshot = loadLastUserSnapshot();
    if (initialUserSnapshot) {
        try {
            currentUsername = initialUserSnapshot.username;
            isAdmin = !!initialUserSnapshot.isAdmin;
            if (isAdmin && initialUserSnapshot.uid) allAdminsMap[initialUserSnapshot.uid] = true;
            const cachedProfile = {
                username: initialUserSnapshot.username,
                avatar: initialUserSnapshot.avatar || '',
                bio: initialUserSnapshot.bio || '',
                verified: !!initialUserSnapshot.verified,
                approvedCount: Number(initialUserSnapshot.approvedCount) || 0,
                badges: initialUserSnapshot.badges || {},
                equippedBadge: initialUserSnapshot.equippedBadge !== undefined ? initialUserSnapshot.equippedBadge : null,
                pinnedItems: initialUserSnapshot.pinnedItems || null
            };
            if (initialUserSnapshot.uid) {
                allProfilesMap[initialUserSnapshot.uid] = cachedProfile;
                globalProfilesCache[initialUserSnapshot.uid] = cachedProfile;
            }
            const pImg = document.getElementById('profile-img');
            const sImg = document.getElementById('sidebar-profile-img');
            const dp = cachedProfile.avatar || generateDefaultAvatar(currentUsername);
            if (pImg) pImg.src = dp;
            if (sImg) sImg.src = dp;
            const iUserEl = document.getElementById('input-self-username');
            if (iUserEl) iUserEl.value = currentUsername;
            const iBio = document.getElementById('input-self-bio');
            if (iBio) iBio.value = cachedProfile.bio || '';

            document.getElementById('btn-login-header')?.classList.add('hidden');
            document.getElementById('sidebar-auth-section')?.classList.add('hidden');
            // Render nama, role, badge, progress bar profil langsung dari snapshot
            const profNameEl = document.getElementById('profile-name');
            const sideNameEl = document.getElementById('sidebar-name');
            const bHtml = renderEquippedBadgeForProfile(cachedProfile, 'sm', initialUserSnapshot.uid);
            if (profNameEl) profNameEl.innerHTML = `${escapeHtml(currentUsername)}${bHtml}`;
            if (sideNameEl) sideNameEl.innerHTML = `${escapeHtml(currentUsername)}${bHtml}`;
            const roleSub = `<span style="font-size:11px; color:var(--text-muted); font-weight:600;">${escapeHtml(initialUserSnapshot.role || 'Anggota')}</span>`;
            const prb = document.getElementById('profile-role-badge');
            const srb = document.getElementById('sidebar-role');
            if (prb) prb.innerHTML = roleSub;
            if (srb) srb.innerHTML = roleSub;
            renderCreatorJourneyAndCollection(cachedProfile);
        } catch (bootErr) {
            console.warn('[OptimisticBoot]', bootErr);
        }
    }
    window.switchScreen('screen-home');
    fetchAllItemsAndRender();
    hideSplashScreen();

    // 2. Pasang onAuthStateChanged LANGSUNG (resolve authReady seketika tanpa tunggu RTDB!)
    if (!authListenerInitialized) {
        authListenerInitialized = true;
        onAuthStateChanged(auth, async (user) => {
            clearTimeout(authConnectTimer);
            clearTimeout(splashForceExitTimer);
            if (user) {
                currentUser = user;
                resolveAuthReadyOnce(user);
                updateHeaderAuthUI();
                updateMyProfileStats();
                loadUserProfileWithRetry(user, 0);
            } else {
                initialUserSnapshot = null;
                clearLastUserSnapshot();
                document.documentElement.classList.remove('has-auth-snap');
                setAuthRetryBanner(false);
                currentUser = null;
                currentUsername = null;
                isAdmin = false;
                resolveAuthReadyOnce(null);
                updateHeaderAuthUI();
                fetchAllItemsAndRender();
                if (activeScreenId === 'screen-profile' || activeScreenId === 'screen-add' || activeScreenId === 'screen-admin') {
                    window.switchScreen('screen-login');
                }
                hideSplashScreen();
            }
        });
    }

    setPersistence(auth, browserLocalPersistence).catch(() => {});
    if (sessionStorage.getItem('stecy_google_redirect_pending') === '1') {
        Promise.race([
            getRedirectResult(auth),
            new Promise(resolve => setTimeout(resolve, 3500))
        ]).catch((redErr) => {
            if (redErr && redErr.code && redErr.code !== 'auth/no-current-user') {
                const errEl = document.getElementById('login-error');
                if (errEl) errEl.innerText = 'Login Google gagal: ' + redErr.message;
            }
        }).finally(() => {
            sessionStorage.removeItem('stecy_google_redirect_pending');
        });
    }
}

// Listener visibilitychange digabung ke dispatcher terpusat di bawah

window.saveUsername = async () => {
  const username = document.getElementById('input-username').value.trim();
  const usernameLower = username.toLowerCase();
  const errEl = document.getElementById('username-error');
  const btn = document.getElementById('btn-save-username');
  if (!/^[a-zA-Z0-9_]{3,16}$/.test(username)) {
      if (errEl) errEl.innerText = currentLang === 'id' ? "Hanya huruf, angka, dan underscore (3-16 karakter)." : "Letters, numbers, and underscores only (3-16 chars).";
      return;
  }
  if (btn) {
      btn.disabled = true;
      btn.innerText = currentLang === 'id' ? "Menyimpan..." : "Saving...";
  }
  if (errEl) errEl.innerText = "";
  try {
    const unSnap = await get(ref(db, `usernames/${usernameLower}`));
    if (unSnap.exists() && unSnap.val() !== currentUser.uid) {
        if (errEl) errEl.innerText = currentLang === 'id' ? "Username sudah dipakai orang lain." : "Username already taken.";
        if (btn) {
            btn.disabled = false;
            btn.innerText = currentLang === 'id' ? "Simpan Username" : "Save Username";
        }
        return;
    }
    const isAdm = (await get(ref(db, `admins/${currentUser.uid}`))).val() === true;
    const dp = currentUser.photoURL || generateDefaultAvatar(username);
    const updates = {};
    updates[`usernames/${usernameLower}`] = currentUser.uid;
    updates[`profiles/${currentUser.uid}`] = { username: username, avatar: dp, role: isAdm ? 'admin' : 'user', joinedAt: serverTimestamp(), itemCount: 0, points: 0 };
    await update(ref(db), updates);
    proceedToHome(currentUser, updates[`profiles/${currentUser.uid}`]);
  } catch (e) {
      if (errEl) errEl.innerText = "Akses ditolak: " + e.message;
      if (btn) {
          btn.disabled = false;
          btn.innerText = currentLang === 'id' ? "Simpan Username" : "Save Username";
      }
  }
};

window.handleProfileUpload = async (event) => {
  const file = event.target.files && event.target.files[0];
  if (event && event.target) event.target.value = '';
  if (!file || !file.type.startsWith('image/')) return;
  try {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = async () => {
          try {
              const canvas = document.createElement('canvas');
              const size = Math.min(img.width, img.height);
              const targetSize = 256;
              canvas.width = targetSize;
              canvas.height = targetSize;
              const ctx = canvas.getContext('2d');
              const offsetX = (img.width - size) / 2;
              const offsetY = (img.height - size) / 2;
              ctx.drawImage(img, offsetX, offsetY, size, size, 0, 0, targetSize, targetSize);
              let q = 0.8;
              let base64Image = canvas.toDataURL('image/jpeg', q);
              while (base64Image.length > 80000 && q > 0.45) {
                  q -= 0.1;
                  base64Image = canvas.toDataURL('image/jpeg', q);
              }
              await update(ref(db, `profiles/${currentUser.uid}`), { avatar: base64Image });
              const imgEl1 = document.getElementById('profile-img');
              const imgEl2 = document.getElementById('sidebar-profile-img');
              if (imgEl1) imgEl1.src = base64Image;
              if (imgEl2) imgEl2.src = base64Image;
          } catch (err) {
              window.showModalAlert(currentLang==='id'?"Gagal upload foto profil.":"Failed to upload profile picture.");
          }
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
  } catch (error) {}
};

window.switchProfileTab = (tab, autoScroll = true) => {
    document.querySelectorAll('.profile-content-section').forEach(el => {
        el.classList.remove('active');
        el.classList.add('hidden');
    });
    document.querySelectorAll('.profile-menu-item').forEach(item => {
        item.classList.remove('active');
    });

    const menuEl = document.getElementById(`menu-profile-${tab}`);
    if (menuEl) menuEl.classList.add('active');

    const target = document.getElementById(`tab-${tab}`);
    if (target) {
        target.classList.remove('hidden');
        target.classList.add('active');
        if (autoScroll && window.innerWidth / (window.uiZoom || 1) < 900) {
            requestAnimationFrame(() => {
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        }
    }

    if (tab === 'content') {
        window.loadMyContent();
    } else if (tab === 'notif') {
        loadNotifications(true);
        renderNotificationsUI();
        // Otomatis tandai notifikasi yang belum dibaca sebagai sudah dibaca setelah dibuka
        setTimeout(() => {
            window.markAllNotificationsRead(true);
        }, 700);
    }
};

window.loadMyContent = () => {
    const cont = document.getElementById('my-content-list');
    if (!cont || !currentUser) return;
    
    let myItems = globalAllItems.filter(i => i.uid === currentUser.uid).map(i => ({...i, status: 'Approved'}));
    const approvedIds = new Set(myItems.map(i => i.id));
    optimisticPendingItems = optimisticPendingItems.filter(op => !approvedIds.has(op.id));
    
    get(query(ref(db, 'items_pending'), orderByChild('uid'), equalTo(currentUser.uid))).then(snap => {
        const seenPending = new Set();
        if (snap.exists()) {
            snap.forEach(child => {
                const val = child.val();
                if (val && val.uid === currentUser.uid) {
                    seenPending.add(child.key);
                    myItems.push({ id: child.key, status: 'Pending', ...val });
                }
            });
        }
        optimisticPendingItems.forEach(op => {
            if (op.uid === currentUser.uid && !seenPending.has(op.id) && !approvedIds.has(op.id)) {
                myItems.push({ ...op, status: 'Pending' });
            }
        });
        
        if (myItems.length === 0) {
            cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px;" data-i18n="no_content">${currentLang==='id'?'Belum ada konten.':'No content yet.'}</p>`;
            return;
        }
        
        myItems.sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
        let html = '';
        myItems.forEach(item => {
            const statusBadge = item.status === 'Approved'
                ? `<span class="item-status-badge status-approved">${t('Disetujui', 'Approved')}</span>`
                : `<span class="item-status-badge status-pending">${t('Menunggu', 'Pending')}</span>`;

            const isSrv = String(item.category || '').toLowerCase() === 'server';
            const isStored = !isSrv && isDirectStoredFile(item.url_file);
            const linkHealthBadge = (!isSrv && !isStored && (item.linkStatus === 'dead' || item.linkStatus === 'broken' || safeIsTempHostUrl(item.url_file)))
                ? `<span class="link-status-badge dead">${t('Link bermasalah', 'Broken link')}</span>`
                : (isStored ? `<span class="link-status-badge stored">${t('File tersimpan langsung', 'Directly stored file')}</span>` : '');
            const editLinkBtn = !isSrv
                ? `<button type="button" class="btn btn-secondary" style="width:auto; min-height:30px; padding:4px 9px; font-size:11px; flex-shrink:0;" onclick="event.stopPropagation(); window.openOwnerEditLink('${item.id}', '${item.status}')">${t('Edit', 'Edit')}</button>${item.status === 'Approved' ? `<button type="button" class="btn btn-secondary" style="width:auto;min-height:30px;padding:4px 9px;font-size:11px;" onclick="event.stopPropagation(); window.openCollabSheet('${item.id}')">Kolaborator</button>` : ''}`
                : '';
            const myPerks = getUserActivePerks(allProfilesMap[currentUser.uid] || {}, currentUser.uid);
            const rawPins = allProfilesMap[currentUser.uid]?.pinnedItems;
            const pinArr = Array.isArray(rawPins) ? rawPins : (rawPins && typeof rawPins === 'object' ? Object.values(rawPins) : []);
            const isPinned = pinArr.includes(item.id);
            const pinBtn = (item.status === 'Approved' && !isSrv && myPerks.maxPinned > 0)
                ? `<button type="button" class="btn ${isPinned ? 'btn-primary' : 'btn-secondary'}" style="width:auto; min-height:30px; padding:4px 9px; font-size:11px; flex-shrink:0;" onclick="event.stopPropagation(); window.togglePinItem('${item.id}')">${isPinned ? t('Unggulan', 'Featured') : t('Sematkan', 'Pin')}</button>`
                : '';
            const dlPillMy = !isSrv
                ? `<span class="dl-count-pill" data-dl-count-item-id="${item.id}"><svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>${formatCompactCount(item.downloadCount || 0)}</span></span>`
                : '';

            html += `
            <div class="card-horizontal my-content-card" data-item-id="${item.id}">
                <div class="card-img-wrapper skeleton"><img src="${item.url_img}" class="card-img lazy-img" loading="lazy" decoding="async" onload="this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER; this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')"></div>
                <div class="card-body">
                    <div class="my-content-card-head">
                        <h3>${escapeHtml(item.title)}</h3>
                        <button type="button" class="icon-btn" style="color:var(--danger); border-color:var(--danger); width:32px; height:32px; min-width:32px; min-height:32px; padding:0; flex-shrink:0;" aria-label="${t('Hapus', 'Delete')}" onclick="event.stopPropagation(); window.deletePublicItem('${item.id}', '${jsArg(item.title)}', '${item.status}')"><svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg></button>
                    </div>
                    <div class="my-content-meta-row">
                        <span class="card-meta ${getCategoryBadgeClass(item.category)}">${escapeHtml(item.category || 'Lainnya')}</span>
                        ${statusBadge}
                        ${dlPillMy}
                        ${linkHealthBadge}
                    </div>
                    ${(pinBtn || editLinkBtn) ? `<div class="my-content-actions-row">${pinBtn}${editLinkBtn}</div>` : ''}
                </div>
            </div>`;
        });
        cont.innerHTML = html;
    });
};

let notifListenerUid = null;
let notifListenerRef = null;
let latestNotificationsList = [];

function detachNotificationListener() {
    if (notifListenerRef) {
        try { off(notifListenerRef); } catch (e) {}
        notifListenerRef = null;
    }
    notifListenerUid = null;
    latestNotificationsList = [];
    updateUnreadNotificationBadges(0);
}

function updateUnreadNotificationBadges(unreadCount) {
    const badge = document.getElementById('notif-badge-profile');
    const navDot = document.getElementById('nav-profile-notif-dot');
    if (badge) {
        badge.innerText = unreadCount > 99 ? '99+' : String(unreadCount);
        badge.style.display = unreadCount > 0 ? 'inline-flex' : 'none';
    }
    if (navDot) {
        navDot.classList.add('hidden'); // angka notifikasi pindah ke Kotak Masuk
    }
}

function updateNavBadge() {
    const btn = document.getElementById('nav-btn-profile');
    if (!btn) return;
    const n = document.querySelectorAll('#collab-invites [data-pending]').length;
    if (n) btn.dataset.badge = n > 9 ? '9+' : String(n); else delete btn.dataset.badge;
}

// Foto profil untuk kartu notifikasi/feedback; dimuat sekali lalu digambar ulang
const avatarRequested = new Set();
function cardAvatar(uid, name, redraw) {
    const clean = String(uid || '');
    if (clean && !allProfilesMap[clean] && !avatarRequested.has(clean)) {
        avatarRequested.add(clean);
        get(ref(db, `profiles/${clean}`)).then((s) => { if (s.exists()) { allProfilesMap[clean] = s.val(); redraw(); } }).catch(() => {});
    }
    const img = document.createElement('img');
    img.className = 'card-avatar';
    img.alt = '';
    img.src = resolveCreatorInfo(clean, name).avatar;
    img.onerror = () => { img.onerror = null; img.src = window.BROKEN_IMG_PLACEHOLDER; };
    if (clean) img.dataset.creatorUid = clean;
    return img;
}

window.renderNotificationsUI = () => renderNotificationsUI();
function renderNotificationsUI() {
    updateNavBadge();
    const source = document.getElementById('notif-list-profile');
    drawNotifications(source);
    const inbox = document.getElementById('sc-notif-list');
    if (inbox) drawNotifications(inbox);
    window.dispatchEvent(new CustomEvent('stecy:notifs', { detail: { unread: currentUser ? latestNotificationsList.filter(n => !n.read).length : 0 } }));
}

function drawNotifications(cont) {
    const markAllBtn = document.getElementById('btn-mark-all-notifs');
    let unreadCount = 0;
    latestNotificationsList.forEach(n => {
        if (!n.read) unreadCount++;
    });
    updateUnreadNotificationBadges(unreadCount);

    if (markAllBtn) {
        markAllBtn.style.display = unreadCount > 0 ? 'inline-flex' : 'none';
    }
    if (!cont) return;

    if (!currentUser) {
        cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; margin-top:20px;">Silakan masuk untuk melihat notifikasi.</p>`;
        return;
    }

    if (latestNotificationsList.length === 0) {
        cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; margin-top:20px;">${currentLang === 'id' ? 'Belum ada notifikasi.' : 'No notifications yet.'}</p>`;
        return;
    }

    let html = '';
    latestNotificationsList.forEach(n => {
        const unreadCls = n.read ? '' : ' unread';
        const timeStr = formatDate(n.time || n.createdAt);
        if (n.type === 'category_changed') {
            const catIcon = '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>';
            const safeItemId = escapeHtml(n.itemId || '');
            html += `
            <div class="notif-card${unreadCls}" onclick="window.openNotificationTarget('${n.id}', '${safeItemId}')">
                <div style="font-weight:700; color:var(--primary); margin-bottom:4px; display:flex; align-items:center; gap:6px;">${catIcon} ${currentLang === 'id' ? 'Perubahan Kategori' : 'Category Updated'}</div>
                <div style="font-size:13px; color:var(--text-main); margin-bottom:4px;"><b>${escapeHtml(n.title || 'Item')}</b></div>
                <div style="font-size:12px; color:var(--text-muted);">${escapeHtml(n.reason || '')}</div>
                <div class="notif-card-meta"><span>${timeStr}</span><span>${n.read ? 'Dibaca' : 'Baru'}</span></div>
            </div>`;
        } else if (n.type === 'link_dead') {
            const warnIcon = '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
            const safeItemId = escapeHtml(n.itemId || '');
            const msgText = escapeHtml(n.reason || `Link download item "${n.title || 'Item'}" tidak dapat diakses. Mohon perbarui link.`);
            html += `
            <div class="notif-card${unreadCls}" onclick="window.openDeadLinkNotifEdit('${n.id}', '${safeItemId}')">
                <div style="font-weight:700; color:var(--danger); margin-bottom:4px; display:flex; align-items:center; gap:6px;">${warnIcon} Link Download Bermasalah</div>
                <div style="font-size:13px; color:var(--text-main); margin-bottom:6px;">${msgText}</div>
                <div style="font-size:11.5px; color:var(--primary); font-weight:700;">Ketuk untuk perbarui link item →</div>
                <div class="notif-card-meta"><span>${timeStr}</span><span>${n.read ? 'Dibaca' : 'Baru'}</span></div>
            </div>`;
        } else if (n.type === 'comment_reply') {
            const replyIcon = '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>';
            const fromUser = escapeHtml(n.fromUsername || 'User');
            const itemTitle = escapeHtml(n.title || 'Item');
            const excerpt = escapeHtml(n.reason || n.commentText || '');
            const safeItemId = escapeHtml(n.itemId || '');
            html += `
            <div class="notif-card${unreadCls}" onclick="window.openNotificationTarget('${n.id}', '${safeItemId}')">
                <div style="font-weight:700; color:var(--info); margin-bottom:4px; display:flex; align-items:center; gap:6px;">${replyIcon} ${currentLang === 'id' ? 'Balasan Komentar' : 'Comment Reply'}</div>
                <div style="font-size:13px; color:var(--text-main); margin-bottom:4px;"><b>@${fromUser}</b> ${currentLang === 'id' ? 'membalas komentar Anda di' : 'replied to your comment on'} <b>${itemTitle}</b></div>
                ${excerpt ? `<div style="font-size:12px; color:var(--text-muted); background:var(--bg-dark); padding:7px 9px; border-radius:6px; margin-top:4px;">"${excerpt}"</div>` : ''}
                <div class="notif-card-meta"><span>${timeStr}</span><span>${n.read ? 'Dibaca' : 'Baru'}</span></div>
            </div>`;
        } else if (n.type === 'deleted') {
            const binIcon = '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3"/></svg>';
            html += `
            <div class="notif-card${unreadCls}" onclick="window.openNotificationTarget('${n.id}', '')">
                <div style="font-weight:700; color:var(--danger); margin-bottom:4px; display:flex; align-items:center; gap:6px;">${binIcon} ${currentLang === 'id' ? 'Item Dihapus Admin' : 'Item Removed by Admin'}</div>
                <div style="font-size:13px; color:var(--text-main); margin-bottom:4px;"><b>${escapeHtml(n.title || 'Item')}</b></div>
                <div style="font-size:12.5px; color:var(--text-main); background:var(--bg-dark); padding:8px 10px; border-radius:6px;">${currentLang === 'id' ? 'Alasan' : 'Reason'}: ${escapeHtml(n.reason || '-')}</div>
                <div class="notif-card-meta"><span>${timeStr}</span><span>${n.read ? 'Dibaca' : 'Baru'}</span></div>
            </div>`;
        } else {
            const isAccepted = n.type === 'accepted';
            const color = isAccepted ? 'var(--success)' : 'var(--danger)';
            const icon = isAccepted
                ? '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>'
                : '<svg class="icon icon-sm" style="width:14px !important; height:14px !important;" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
            const statusLbl = isAccepted
                ? (currentLang === 'id' ? 'Item Disetujui' : 'Item Approved')
                : (currentLang === 'id' ? 'Item Ditolak' : 'Item Rejected');
            html += `
            <div class="notif-card${unreadCls}" onclick="window.markNotifRead('${n.id}')">
                <div style="font-weight:700; color:${color}; margin-bottom:4px; display:flex; align-items:center; gap:6px;">${icon} ${statusLbl}</div>
                <div style="font-size:13px; color:var(--text-main); margin-bottom:4px;">${escapeHtml(n.title || '')}</div>
                ${n.reason && n.reason !== '-' ? `<div style="font-size:11.5px; color:var(--text-muted); background:var(--bg-dark); padding:6px 8px; border-radius:6px; margin-top:4px;">Alasan: ${escapeHtml(n.reason)}</div>` : ''}
                <div class="notif-card-meta"><span>${timeStr}</span><span>${n.read ? 'Dibaca' : 'Baru'}</span></div>
            </div>`;
        }
    });
    cont.innerHTML = html;
    [...cont.querySelectorAll('.notif-card')].forEach((card, i) => {
        const n = latestNotificationsList[i];
        if (!n) return;
        const body = document.createElement('div');
        body.className = 'card-body-text';
        body.append(...card.childNodes);
        card.classList.add('with-avatar');
        card.append(cardAvatar(n.fromUid, n.fromUid ? n.fromUsername : 'system', renderNotificationsUI), body);
    });
}

function loadNotifications(forceRebind = false) {
    if (!currentUser) return;
    if (!forceRebind && notifListenerUid === currentUser.uid && notifListenerRef) return;
    if (notifListenerRef) {
        try { off(notifListenerRef); } catch (e) {}
    }
    notifListenerUid = currentUser.uid;
    notifListenerRef = query(ref(db, `notifications/${currentUser.uid}`), limitToLast(30));

    onValue(
        notifListenerRef,
        (snapshot) => {
            const notifs = [];
            if (snapshot.exists()) {
                snapshot.forEach(c => {
                    const val = c.val();
                    if (val && typeof val === 'object') {
                        notifs.push({ id: c.key, ...val });
                    }
                });
            }
            notifs.sort((a, b) => (Number(b.time || b.createdAt) || 0) - (Number(a.time || a.createdAt) || 0));
            latestNotificationsList = notifs;
            renderNotificationsUI();
        },
        (err) => {
            const cont = document.getElementById('notif-list-profile');
            if (cont) {
                cont.innerHTML = `<p style="text-align:center; color:var(--danger); font-size:12px; margin-top:20px;">Gagal memuat notifikasi: ${escapeHtml(err && err.message ? err.message : 'Periksa Database Rules')}</p>`;
            }
        }
    );
}

window.openNotificationTarget = async (notifId, itemId) => {
    await window.markNotifRead(notifId);
    if (itemId) {
        const exists = globalAllItems.some(i => String(i.id) === String(itemId));
        if (exists) {
            window.openDetail(itemId);
        }
    }
};

window.markNotifRead = async (id) => {
    if (!currentUser || !id) return;
    try {
        await update(ref(db, `notifications/${currentUser.uid}/${id}`), { read: true });
    } catch (e) {}
};

window.markAllNotificationsRead = async (silent = false) => {
    if (!currentUser) return;
    const unreadIds = latestNotificationsList.filter(n => !n.read).map(n => n.id);
    if (unreadIds.length === 0) return;
    try {
        const patch = {};
        unreadIds.forEach(nid => {
            patch[`notifications/${currentUser.uid}/${nid}/read`] = true;
        });
        await update(ref(db), patch);
    } catch (e) {
        if (!silent) window.showModalAlert('Gagal menandai notifikasi sebagai dibaca.');
    }
};

window.saveBioSelf = async () => {
    const el = document.getElementById('input-self-bio');
    if (!el) return;
    const bio = el.value.trim();
    if (bio.length > 80) return;
    try {
        await update(ref(db, `profiles/${currentUser.uid}`), { bio: bio });
        window.showModalAlert(currentLang==='id'?"Bio berhasil disimpan.":"Bio saved successfully.");
    } catch (e) {}
};

window.changeUserPassword = async () => {
    if (!currentUser) return;
    const oldPass = document.getElementById('input-old-password').value;
    const newPass = document.getElementById('input-new-password').value;
    const confPass = document.getElementById('input-confirm-password').value;

    if (!oldPass || !newPass || !confPass) { window.showModalAlert(currentLang==='id'?"Harap isi semua kolom password.":"Please fill all password fields."); return; }
    if (newPass !== confPass) { window.showModalAlert(currentLang==='id'?"Password baru dan konfirmasi tidak cocok.":"Passwords do not match."); return; }
    if (newPass.length < 8) { window.showModalAlert(currentLang==='id'?"Password baru minimal 8 karakter.":"New password must be at least 8 characters."); return; }

    try {
        const credential = EmailAuthProvider.credential(currentUser.email, oldPass);
        await reauthenticateWithCredential(currentUser, credential);
        await updatePassword(currentUser, newPass);
        
        window.showModalAlert(currentLang==='id'?"Password berhasil diubah!":"Password changed successfully!");
        document.getElementById('input-old-password').value = '';
        document.getElementById('input-new-password').value = '';
        document.getElementById('input-confirm-password').value = '';
    } catch (error) {
        if (error.code === 'auth/invalid-credential') window.showModalAlert(currentLang==='id'?"Password lama salah atau mendaftar menggunakan Google.":"Wrong old password or registered via Google.");
        else window.showModalAlert(currentLang==='id'?"Gagal mengubah password: ":"Failed changing password: " + error.message);
    }
};

function toUsernameDbKey(uname) {
    return String(uname || '').trim().toLowerCase().replace(/\./g, '__dot__');
}

function updateUsernameSettingsLabelForRole() {
    const lbl = document.getElementById('label-change-username');
    if (!lbl) return;
    if (isAdmin) {
        lbl.innerText = currentLang === 'id'
            ? "Ganti Username (Admin: Bebas tanpa batas waktu, boleh pakai titik '.'):"
            : "Change Username (Admin: Unlimited, dots '.' allowed):";
    } else {
        const pData = currentUser ? (allProfilesMap[currentUser.uid] || {}) : {};
        const maxChg = getUserActivePerks(pData, currentUser?.uid || '').usernameChangesPerMonth;
        lbl.innerText = currentLang === 'id'
            ? `Ganti Username (Batas ${maxChg}x / 30 Hari):`
            : `Change Username (Limit ${maxChg}x / 30 Days):`;
    }
}

window.changeUsernameSettings = async () => {
    if (!currentUser) return;
    const newName = (document.getElementById('input-self-username')?.value || '').trim();

    if (isAdmin) {
        const validAdminFormat = /^[a-zA-Z0-9_.]{3,20}$/.test(newName)
            && !newName.startsWith('.')
            && !newName.endsWith('.')
            && !newName.includes('..');
        if (!validAdminFormat) {
            window.showModalAlert(
                currentLang === 'id'
                    ? "Format username Admin: 3-20 karakter (huruf, angka, underscore, titik '.'), tidak diawali/diakhiri titik atau titik ganda."
                    : "Admin username format: 3-20 chars (letters, numbers, underscore, dot '.'), cannot start/end with dot or contain '..'."
            );
            return;
        }
    } else {
        if (!/^[a-zA-Z0-9_]{3,16}$/.test(newName)) {
            window.showModalAlert(currentLang === 'id' ? "Username hanya boleh berisi huruf, angka, underscore (3-16 karakter)." : "Letters, numbers, and underscores only (3-16 chars).");
            return;
        }
    }

    if (newName === currentUsername) {
        window.showModalAlert(currentLang === 'id' ? "Username masih sama dengan yang sekarang." : "Username is still the same.");
        return;
    }

    try {
        const pSnap = await get(ref(db, `profiles/${currentUser.uid}`));
        const pData = pSnap.exists() ? pSnap.val() : {};
        const now = Date.now();

        const perks = getUserActivePerks(pData, currentUser.uid);
        const maxPerMonth = perks.usernameChangesPerMonth;
        const windowMs = 30 * 24 * 60 * 60 * 1000;
        const winStart = Number(pData.usernameChangeWindowStart || pData.lastUsernameChange) || 0;
        const winExpired = !winStart || (now - winStart >= windowMs);
        const curCount = winExpired ? 0 : (Number(pData.usernameChangeCount) || (pData.lastUsernameChange ? 1 : 0));

        // Hanya User biasa yang kena batas bulanan (1x dasar, 2x untuk Tingkat 1+); Admin bebas
        if (!isAdmin && curCount >= maxPerMonth) {
            const remaining = Math.max(1, Math.ceil((windowMs - (now - winStart)) / (1000 * 60 * 60 * 24)));
            const cdEl = document.getElementById('username-cooldown-text');
            if (cdEl) {
                cdEl.style.color = "var(--danger)";
                cdEl.innerText = currentLang === 'id'
                    ? `Kuota ganti username (${maxPerMonth}x/30 hari) sudah habis. Coba lagi dalam ${remaining} hari.`
                    : `Username change limit (${maxPerMonth}x/30 days) reached. Try again in ${remaining} days.`;
            }
            document.getElementById('input-self-username').value = currentUsername;
            return;
        }

        const newKey = toUsernameDbKey(newName);
        const newLower = newName.toLowerCase();
        const unSnap = await get(ref(db, `usernames/${newKey}`));
        const duplicateInProfiles = Object.entries(allProfilesMap || {}).some(
            ([uid, prof]) => uid !== currentUser.uid && prof && String(prof.username || '').trim().toLowerCase() === newLower
        );
        if ((unSnap.exists() && unSnap.val() !== currentUser.uid) || duplicateInProfiles) {
            window.showModalAlert(currentLang === 'id' ? "Username ini sudah dipakai orang lain." : "Username already taken.");
            return;
        }

        const updates = {};
        if (currentUsername) {
            const oldKey = toUsernameDbKey(currentUsername);
            if (oldKey && oldKey !== newKey) {
                updates[`usernames/${oldKey}`] = null;
            }
        }
        updates[`usernames/${newKey}`] = currentUser.uid;
        updates[`profiles/${currentUser.uid}/username`] = newName;
        if (!isAdmin) {
            updates[`profiles/${currentUser.uid}/lastUsernameChange`] = serverTimestamp();
            updates[`profiles/${currentUser.uid}/usernameChangeWindowStart`] = winExpired ? serverTimestamp() : winStart;
            updates[`profiles/${currentUser.uid}/usernameChangeCount`] = winExpired ? 1 : (curCount + 1);
        }

        await update(ref(db), updates);
        currentUsername = newName;
        updateCurrentUserProfileDisplay({ ...pData, username: newName });
        const cdEl = document.getElementById('username-cooldown-text');
        if (cdEl) {
            cdEl.innerText = currentLang === 'id' ? "Username berhasil diperbarui!" : "Username updated!";
            cdEl.style.color = "var(--success)";
        }
    } catch (error) {
        window.showModalAlert((currentLang === 'id' ? "Gagal mengganti username: " : "Failed changing username: ") + (error && error.message ? error.message : ""));
    }
};

// ==========================================
// RENDERING & KELOLA ITEM
// ==========================================
let searchDebounceTimer = null;
const ITEMS_PER_PAGE = 20;
let renderedItemLimit = ITEMS_PER_PAGE;
let lastCatalogStructureSig = '';
let catalogLoadMoreObserver = null;

window.getCatalog = () => globalAllItems.filter(i => !i.isHidden && getItemValidationErrors(i).length === 0);
window.handleSearch = (query) => {
    const normalized = String(query || '').toLowerCase();
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(async () => {
        if (currentSearchQuery === normalized) return;
        currentSearchQuery = normalized;
        renderedItemLimit = ITEMS_PER_PAGE;
        if (normalized.trim().length > 0 && !fullPublicCatalogLoaded) {
            await loadFullPublicCatalogFallback(true);
            window.dispatchEvent(new CustomEvent('stecy:catalog'));
        }
        renderItemsToUI(true);
    }, 250);
};

window.setCategoryFilter = (category, btnElement) => {
    currentCategoryFilter = category;
    renderedItemLimit = ITEMS_PER_PAGE;
    TopLoader.start();
    renderCategoryChips();
    const cont = document.getElementById('public-items-container');
    if (cont && globalAllItems.length === 0) renderCatalogSkeletons();
    renderItemsToUI(true);
    if (String(category || '').toLowerCase() === 'artikel') {
        loadArticlesAndCoversOnce();
    } else {
        fetchCategoryItemsOnDemand(category);
    }
    syncServerPollingLifecycle();
    requestAnimationFrame(() => {
        TopLoader.done();
    });
};

function updateSingleItemStarUI(itemId) {
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item) return;
    const starsCount = typeof item.stars === 'number' ? item.stars : (item.votes ? Object.keys(item.votes).length : 0);
    const isVoted = !!(currentUser && item.votes && item.votes[currentUser.uid]);
    const sel = `[data-star-item-id="${CSS.escape(String(itemId))}"]`;
    document.querySelectorAll(sel).forEach(el => {
        el.classList.toggle('voted', isVoted);
        const span = el.querySelector('span');
        if (span) span.innerText = String(starsCount);
        const svg = el.querySelector('svg');
        if (svg && el.classList.contains('badge-star')) {
            svg.setAttribute('fill', isVoted ? '#fbc02d' : 'none');
        }
    });
}

function patchAllVisibleStarCounts() {
    document.querySelectorAll('[data-star-item-id]').forEach(el => {
        const iid = el.getAttribute('data-star-item-id');
        if (iid) updateSingleItemStarUI(iid);
    });
}

let latestDynamicItems = [];
let latestStaticVotes = {};

const OFFICIAL_ITEM_CATEGORIES_LOWER = new Set([
    'mod',
    'texture',
    'map',
    'launcher',
    'plugin server',
    'mcpe and craftman',
    'server'
]);

const LEGACY_CATEGORY_MAP = {
    'mod': 'Mod', 'mods': 'Mod', 'modpe': 'Mod', 'addon': 'Mod', 'addons': 'Mod', 'script': 'Mod',
    'texture': 'Texture', 'textures': 'Texture', 'texture pack': 'Texture', 'texturepack': 'Texture', 'shader': 'Texture', 'shaders': 'Texture',
    'map': 'Map', 'maps': 'Map', 'world': 'Map',
    'launcher': 'Launcher', 'launchers': 'Launcher', 'client': 'Launcher',
    'plugin server': 'Plugin Server', 'plugin': 'Plugin Server', 'plugins': 'Plugin Server', 'pocketmine': 'Plugin Server',
    'mcpe and craftman': 'MCPE and Craftman', 'mcpe & craftman': 'MCPE and Craftman', 'mcpe and craftsman': 'MCPE and Craftman', 'mcpe': 'MCPE and Craftman', 'craftman': 'MCPE and Craftman', 'craftsman': 'MCPE and Craftman', 'apk': 'MCPE and Craftman',
    'server': 'Server', 'servers': 'Server'
};

function normalizeLegacyCategory(rawCat) {
    const clean = String(rawCat || '').trim();
    if (!clean) return '';
    return LEGACY_CATEGORY_MAP[clean.toLowerCase()] || '';
}

const FB_PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
function decodeFirebasePushIdTimestamp(id) {
    if (typeof id !== 'string' || id.length < 8) return 0;
    let ts = 0;
    for (let i = 0; i < 8; i++) {
        const idx = FB_PUSH_CHARS.indexOf(id.charAt(i));
        if (idx === -1) return 0;
        ts = ts * 64 + idx;
    }
    // Validasi rentang timestamp masuk akal: 2020-01-01 .. 2035-01-01
    if (ts >= 1577836800000 && ts <= 2051222400000) return ts;
    return 0;
}

function getEffectiveItemTimestamp(item) {
    const explicit = parseTimestampMs(item?.createdAt);
    if (explicit > 0) return explicit;
    return decodeFirebasePushIdTimestamp(String(item?.id || ''));
}

function isBlobRefUrl(rawUrl) {
    return typeof rawUrl === 'string' && /^blob:\/\/item_blobs\/[a-zA-Z0-9_-]+$/.test(rawUrl.trim());
}
function isItemsFilesRefUrl(rawUrl) {
    return typeof rawUrl === 'string' && /^file:\/\/items_files\/[a-zA-Z0-9_-]+$/.test(rawUrl.trim());
}
function isStoredFileRefUrl(rawUrl) {
    return isBlobRefUrl(rawUrl) || isItemsFilesRefUrl(rawUrl);
}

function isValidDownloadUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    const s = rawUrl.trim();
    if (!s || s === '#' || s.toLowerCase() === 'undefined' || s.toLowerCase() === 'null') return false;
    if (isStoredFileRefUrl(s)) return true;
    if (s.startsWith('data:') && s.includes(';base64,') && s.length > 32) return true;
    try {
        const u = new URL(s);
        return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname && u.hostname.includes('.');
    } catch {
        return false;
    }
}

function isValidPreviewUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    const s = rawUrl.trim();
    if (!s || s === '#' || s.toLowerCase() === 'undefined' || s.toLowerCase() === 'null') return false;
    if (s.toLowerCase().includes('via.placeholder.com')) return false;
    if (s.startsWith('data:image/') || s.startsWith('data:video/')) return s.includes(';base64,') && s.length > 32;
    if (s.startsWith('assets/') || s.startsWith('icons/') || s.startsWith('./') || s.startsWith('/')) return true;
    try {
        const u = new URL(s);
        return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname;
    } catch {
        return false;
    }
}

function getItemValidationErrors(item) {
    const reasons = [];
    if (!item || typeof item !== 'object') {
        return ['Objek item kosong/tidak valid'];
    }
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const titleLower = title.toLowerCase();
    if (!title || titleLower === 'tanpa judul' || titleLower === 'undefined' || titleLower === 'null') {
        reasons.push('Judul kosong/tidak valid');
    }

    const rawCat = typeof item.category === 'string' ? item.category.trim() : '';
    const normCat = normalizeLegacyCategory(rawCat);
    const catLower = (normCat || rawCat).toLowerCase();
    if (!normCat) {
        reasons.push(`Kategori tidak resmi ("${rawCat || 'kosong'}")`);
    }

    if (!isValidPreviewUrl(item.url_img)) {
        reasons.push('Gambar preview kosong/placeholder');
    }

    if (catLower === 'server') {
        const hasIp = (typeof item.server_ip === 'string' && item.server_ip.trim().length > 0)
            || (typeof item.version === 'string' && /[.:]/.test(item.version.trim()));
        if (!hasIp) {
            reasons.push('IP Server kosong');
        }
    } else {
        if (!isValidDownloadUrl(item.url_file)) {
            reasons.push('url_file kosong/tidak valid');
        }
    }
    return reasons;
}

function isValidCatalogItem(item) {
    return getItemValidationErrors(item).length === 0;
}

const CATALOG_CACHE_KEY = 'stecy_catalog_cache_v6';
try { localStorage.removeItem('stecy_catalog_cache_v5'); } catch {}
try { localStorage.removeItem('stecy_catalog_cache_v3'); localStorage.removeItem('stecy_catalog_cache_v4'); } catch {}
const EXCLUDED_FROM_ALL = ['server'];

try {
    localStorage.removeItem('stecy_catalog_cache_v1');
    localStorage.removeItem('stecy_catalog_cache_v2');
} catch {}

// SATU FUNGSI BERSAMA UNTUK SEMUA JALUR RENDER (CACHE, AWAL, REALTIME, PENCARIAN, PAGINASI)
function getVisibleItems(activeCategory = currentCategoryFilter, queryStr = currentSearchQuery) {
    const cat = String(activeCategory || 'Semua').trim();
    const catLower = cat.toLowerCase();
    const isSemua = catLower === 'semua';
    const isServerTab = catLower === 'server';
    const qLower = String(queryStr || '').trim().toLowerCase();

    let items = globalAllItems.filter(it => isValidCatalogItem(it) && (!it.isHidden || (isAdmin && adminModeActive)));

    if (isSemua) {
        items = items.filter(it => {
            const nc = (normalizeLegacyCategory(it.category) || String(it.category || '')).toLowerCase();
            return !EXCLUDED_FROM_ALL.includes(nc);
        });
    } else {
        items = items.filter(it => {
            const nc = (normalizeLegacyCategory(it.category) || String(it.category || '')).toLowerCase();
            return nc === catLower;
        });
    }

    if (qLower !== '') {
        items = items.filter(it => {
            const matchTitle = (it.title || '').toLowerCase().includes(qLower);
            const matchIp = isServerTab && (it.server_ip || '').toLowerCase().includes(qLower);
            return matchTitle || matchIp;
        });
    }

    items.sort((a, b) => {
        if (window.sortMode) {
            const k = window.sortMode === 'stars' ? 'stars' : 'downloadCount';
            const diff = (Number(b[k]) || 0) - (Number(a[k]) || 0);
            if (diff) return diff;
        }
        const tb = getEffectiveItemTimestamp(b);
        const ta = getEffectiveItemTimestamp(a);
        if (tb !== ta) return tb - ta;
        return String(b.id || '').localeCompare(String(a.id || ''));
    });
    return items;
}

function hydrateCatalogFromCache() {
    try {
        const raw = localStorage.getItem(CATALOG_CACHE_KEY);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
            latestDynamicItems = parsed.filter(isValidCatalogItem);
            rebuildAllItems(false);
            return true;
        }
    } catch {}
    return false;
}

function saveCatalogCache(items) {
    try {
        const compact = (items || []).slice(0, 20).map(it => ({
            id: it.id,
            source: it.source || 'firebase',
            title: it.title,
            category: it.category,
            version: it.version || '',
            desc_id: it.desc_id || '',
            desc_short: it.desc_short || '',
            url_img: (typeof it.url_img === 'string' && it.url_img.length < 16000) ? it.url_img : '',
            url_file: (typeof it.url_file === 'string' && !it.url_file.startsWith('data:') && it.url_file.length < 400) ? it.url_file : (isStoredFileRefUrl(it.url_file) ? it.url_file : ''),
            server_ip: it.server_ip || '',
            server_port: it.server_port || '',
            country: it.country || '',
            uid: it.uid || '',
            username: it.username || '',
            createdAt: it.createdAt || 0,
            stars: it.stars || 0,
            downloadCount: Math.max(0, Math.floor(Number(it.downloadCount) || 0)),
            fileName: it.fileName || '',
            fileExt: it.fileExt || '',
            linkStatus: it.linkStatus || 'active',
            isHidden: !!it.isHidden
        })).filter(it => it.url_img);
        localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(compact));
    } catch {}
}

function renderCatalogSkeletons() {
    const container = document.getElementById('public-items-container');
    if (!container || container.children.length > 1) return;
    let sk = '';
    for (let i = 0; i < 4; i++) {
        sk += `<div class="skeleton-catalog-card">
            <div class="skeleton-catalog-thumb skeleton"></div>
            <div class="skeleton-catalog-lines">
                <div class="skeleton-catalog-line skeleton" style="width:72%;"></div>
                <div class="skeleton-catalog-line skeleton" style="width:44%;"></div>
            </div>
        </div>`;
    }
    container.innerHTML = sk;
}

function rebuildAllItems(persistCache = true) {
    const mergedStatic = staticItems
        .map(st => {
            const vMap = latestStaticVotes[st.id] || {};
            const vCount = Object.keys(vMap).length;
            return {
                ...st,
                votes: vMap,
                stars: Math.max(st.stars || 0, vCount)
            };
        })
        .filter(isValidCatalogItem);
    const cleanDynamic = latestDynamicItems.filter(isValidCatalogItem);
    if (persistCache && cleanDynamic.length > 0) {
        saveCatalogCache(cleanDynamic);
    }
    globalAllItems = [...mergedStatic, ...cleanDynamic];
    renderItemsToUI();
    if (isAdmin && adminModeActive) {
        renderAdminBrokenLinksList();
        if (activeAdminTab === 'konten' && activeAdminContentSubTab === 'items') {
            renderAdminContentItemsList();
        }
    }
    hideSplashScreen();
}

let profilesListenerBound = false;
const APP_CONFIG_CACHE_KEY = 'stecy_app_config_cache_v1';
const APP_CONFIG_TTL_MS = 10 * 60 * 1000;

function applyLoadedAppConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  if (cfg.admins && typeof cfg.admins === 'object') {
    allAdminsMap = { ...allAdminsMap, ...cfg.admins };
    if (currentUser) {
      isAdmin = isUidAdmin(currentUser.uid);
      updateHeaderAuthUI();
    }
  }
  if (cfg.badgeTiers && typeof cfg.badgeTiers === 'object') {
    badgeTierConfig = {
      tier1: Number(cfg.badgeTiers.tier1) || 11,
      tier2: Number(cfg.badgeTiers.tier2) || 21,
      tier3: Number(cfg.badgeTiers.tier3) || 30
    };
  }
  if (cfg.badgePerks && typeof cfg.badgePerks === 'object') {
    const val = cfg.badgePerks;
    badgePerksConfig = {
      baseCommentLimit: Number(val.baseCommentLimit) || 160,
      tier1CommentLimit: Number(val.tier1CommentLimit) || 300,
      baseUsernameChangesPerMonth: Number(val.baseUsernameChangesPerMonth) || 1,
      tier1UsernameChangesPerMonth: Number(val.tier1UsernameChangesPerMonth) || 2,
      baseDailyUploadLimit: Number(val.baseDailyUploadLimit) || 5,
      tier2DailyUploadLimit: Number(val.tier2DailyUploadLimit) || 15,
      tier2MaxPinned: Number(val.tier2MaxPinned) || 1,
      tier3MaxPinned: Number(val.tier3MaxPinned) || 3
    };
  }
  if (cfg.uploadLimits && typeof cfg.uploadLimits === 'object') {
    uploadLimitsConfig = {
      maxFileMB: Math.min(20, Math.max(1, Number(cfg.uploadLimits.maxFileMB) || 5)),
      maxImageMB: Math.min(20, Math.max(1, Number(cfg.uploadLimits.maxImageMB) || 5)),
      maxServerBannerMB: Math.min(20, Math.max(1, Number(cfg.uploadLimits.maxServerBannerMB) || 8))
    };
  }
  if (cfg.announcement && typeof cfg.announcement === 'object') {
    homeAnnouncementConfig = cfg.announcement;
  }

  const syncField = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = String(v); };
  syncField('perk-base-comment', badgePerksConfig.baseCommentLimit);
  syncField('perk-t1-comment', badgePerksConfig.tier1CommentLimit);
  syncField('perk-base-uname', badgePerksConfig.baseUsernameChangesPerMonth);
  syncField('perk-t1-uname', badgePerksConfig.tier1UsernameChangesPerMonth);
  syncField('perk-base-upload', badgePerksConfig.baseDailyUploadLimit);
  syncField('perk-t2-upload', badgePerksConfig.tier2DailyUploadLimit);
  syncField('perk-t2-pin', badgePerksConfig.tier2MaxPinned);
  syncField('perk-t3-pin', badgePerksConfig.tier3MaxPinned);
  syncField('limit-max-file-mb', uploadLimitsConfig.maxFileMB);
  syncField('limit-max-img-mb', uploadLimitsConfig.maxImageMB);
  syncHomeAnnouncementUI();
  updateCommentInputMaxLength();
  updateUsernameSettingsLabelForRole();
  if (currentUser && allProfilesMap[currentUser.uid]) {
    renderCreatorJourneyAndCollection(allProfilesMap[currentUser.uid]);
    renderProfilePinnedSection(allProfilesMap[currentUser.uid]);
  }
}

async function startProfilesRealtimeListener() {
  if (profilesListenerBound) return;
  profilesListenerBound = true;

  // 1. Terapkan config dari cache lokal secara instan (0ms) agar WebSocket RTDB tidak antre saat boot login!
  let cacheFresh = false;
  try {
    const raw = localStorage.getItem(APP_CONFIG_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        applyLoadedAppConfig(parsed);
        cacheFresh = (Date.now() - (Number(parsed.savedAt) || 0)) < APP_CONFIG_TTL_MS;
      }
    }
  } catch {}

  // 2. Refresh config diam-diam setelah boot selesai (1 request get('config') + 1 get('admins'), bukan 5 request terpisah!)
  const refreshRemoteConfig = async () => {
    const [admRes, cfgRes] = await Promise.allSettled([
      withTimeout(get(ref(db, 'admins')), 4000, 'ADM_CFG_TIMEOUT'),
      withTimeout(get(ref(db, 'config')), 4000, 'CFG_TIMEOUT')
    ]);
    const nextCfg = { savedAt: Date.now() };
    if (admRes.status === 'fulfilled' && admRes.value.exists()) nextCfg.admins = admRes.value.val() || {};
    if (cfgRes.status === 'fulfilled' && cfgRes.value.exists()) {
      const cVal = cfgRes.value.val() || {};
      if (cVal.badgeTiers) nextCfg.badgeTiers = cVal.badgeTiers;
      if (cVal.badgePerks) nextCfg.badgePerks = cVal.badgePerks;
      if (cVal.uploadLimits) nextCfg.uploadLimits = cVal.uploadLimits;
      if (cVal.announcement) nextCfg.announcement = cVal.announcement;
    }
    applyLoadedAppConfig(nextCfg);
    try { localStorage.setItem(APP_CONFIG_CACHE_KEY, JSON.stringify(nextCfg)); } catch {}
  };

  if (cacheFresh) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(refreshRemoteConfig, { timeout: 4000 });
    else setTimeout(refreshRemoteConfig, 2000);
  } else {
    setTimeout(refreshRemoteConfig, 450);
  }
}

let coreRealtimeListenersBound = false;
let publicItemsUnsubscribers = [];
let articlesUnsub = null;
let articleCoversUnsub = null;
let votesStaticUnsub = null;
let publicItemsInitialLoaded = false;
let publicItemsRetryStep = 0;
let publicItemsRetryTimer = null;
let homeBackupSyncTimer = null;
let optimisticPendingItems = [];
let dynamicItemsMap = new Map();
let bannerAutoTimer = null;
let bannerCurrentIndex = 0;
let bannerSlidesCount = 0;
let bannerUserInteracting = false;

function normalizeDynamicItem(key, val) {
    if (!key || String(key).startsWith('_perm') || !val || typeof val !== 'object') return null;
    const votes = (val.votes && typeof val.votes === 'object') ? val.votes : {};
    const voteLen = Object.keys(votes).length;
    const rawStarNum = typeof val.starCount === 'number' ? val.starCount : (typeof val.stars === 'number' ? val.stars : 0);
    const starVal = Math.max(0, rawStarNum, voteLen);
    const normCat = normalizeLegacyCategory(val.category);
    const effTs = parseTimestampMs(val.createdAt) || decodeFirebasePushIdTimestamp(key) || 0;
    const candidate = {
        id: key,
        source: 'firebase',
        ...val,
        rawCategory: val.category || '',
        category: normCat || val.category || '',
        rawCreatedAt: val.createdAt,
        effectiveCreatedAt: effTs,
        votes,
        stars: starVal,
        downloadCount: Math.max(0, Math.floor(Number(val.downloadCount) || 0))
    };
    return isValidCatalogItem(candidate) ? candidate : null;
}

function setCatalogSyncIndicator(show) {
    const ind = document.getElementById('catalog-sync-indicator');
    if (ind) ind.classList.toggle('hidden', !show);
}

function doesItemMatchActiveFilter(item) {
    if (!item || !isValidCatalogItem(item)) return false;
    if (item.isHidden && !(isAdmin && adminModeActive)) return false;
    const cat = String(currentCategoryFilter || 'Semua').trim().toLowerCase();
    if (cat === 'artikel') return false;
    const itemCat = String(item.category || '').trim().toLowerCase();
    if (cat === 'semua') {
        if (EXCLUDED_FROM_ALL.includes(itemCat)) return false;
    } else if (itemCat !== cat) {
        return false;
    }
    const qLower = String(currentSearchQuery || '').trim().toLowerCase();
    if (qLower !== '') {
        const matchTitle = (item.title || '').toLowerCase().includes(qLower);
        const matchIp = (cat === 'server') && (item.server_ip || '').toLowerCase().includes(qLower);
        if (!matchTitle && !matchIp) return false;
    }
    return true;
}

function syncGlobalArraysFromDynamicMap(persistCache = true) {
    latestDynamicItems = Array.from(dynamicItemsMap.values());
    const mergedStatic = staticItems
        .map(st => {
            const vMap = latestStaticVotes[st.id] || {};
            const vCount = Object.keys(vMap).length;
            return { ...st, votes: vMap, stars: Math.max(st.stars || 0, vCount) };
        })
        .filter(isValidCatalogItem);
    const cleanDynamic = latestDynamicItems.filter(isValidCatalogItem);
    if (persistCache && cleanDynamic.length > 0) saveCatalogCache(cleanDynamic);
    globalAllItems = [...mergedStatic, ...cleanDynamic];
    updateMyProfileStats();
    if (isAdmin && adminModeActive) {
        renderAdminBrokenLinksList();
        if (activeAdminTab === 'konten' && activeAdminContentSubTab === 'items') {
            renderAdminContentItemsList();
        }
    }
}

function buildCatalogStructureSignature(displayItems) {
    return [
        currentCategoryFilter,
        currentSearchQuery,
        currentLang,
        isAdmin && adminModeActive ? '1' : '0',
        displayItems.map(i => `${i.id}:${collabSig(i)}:${i.title}:${i.category}:${i.version || ''}:${i.url_img}:${i.url_file}`).join('|')
    ].join('::');
}

function createCardElementFromItem(item, animateEnter = false) {
    const isSemua = String(currentCategoryFilter || 'Semua').trim().toLowerCase() === 'semua';
    const dlIconSVG = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    const textDl = currentLang === 'id' ? 'Unduh' : 'Download';
    const tpl = document.createElement('template');
    tpl.innerHTML = buildCatalogCardHTML(item, isSemua, dlIconSVG, textDl).trim();
    const el = tpl.content.firstElementChild;
    if (el && animateEnter) {
        el.classList.add('card-live-enter');
        setTimeout(() => el.classList.remove('card-live-enter'), 260);
    }
    return el;
}

// Sisipkan satu card baru secara inkremental di posisi createdAt yang benar + scroll anchoring (tanpa loncatan & tanpa re-render penuh)
function insertItemCardIncrementally(item, animateEnter = true) {
    syncGlobalArraysFromDynamicMap(true);
    const container = document.getElementById('public-items-container');
    if (!container || activeScreenId !== 'screen-home' || String(currentCategoryFilter || '').toLowerCase() === 'artikel') {
        lastCatalogStructureSig = '';
        return;
    }

    const displayItems = getVisibleItems(currentCategoryFilter || 'Semua', currentSearchQuery);
    cachedFilteredItems = displayItems;
    lastCatalogStructureSig = buildCatalogStructureSignature(displayItems);

    if (!doesItemMatchActiveFilter(item)) return;

    const existingEl = container.querySelector(`[data-card-id="${CSS.escape(String(item.id))}"]`);
    if (existingEl) {
        const replacement = createCardElementFromItem(item, false);
        if (replacement) existingEl.replaceWith(replacement);
        DownloadManager.syncAllVisibleButtons();
        return;
    }

    const targetIdx = displayItems.findIndex(i => String(i.id) === String(item.id));
    if (targetIdx === -1 || targetIdx >= renderedItemLimit) return;

    // Bersihkan teks kosong atau skeleton awal bila ada
    if (container.querySelector('.skeleton-catalog-card') || container.querySelector('.loader') || (container.children.length === 1 && container.firstElementChild.tagName === 'P')) {
        container.innerHTML = '';
    }

    const cardEl = createCardElementFromItem(item, animateEnter);
    if (!cardEl) return;

    const prevScrollY = window.scrollY || 0;
    const prevScrollHeight = document.documentElement.scrollHeight;

    // Cari node kartu tepat setelah posisi targetIdx
    const cardNodes = Array.from(container.children).filter(c => c.hasAttribute('data-card-id'));
    const refNode = cardNodes[targetIdx] || document.getElementById('catalog-load-more-sentinel') || null;
    container.insertBefore(cardEl, refNode);

    // Scroll anchoring: jika user sedang menggulir ke bawah dan card masuk di atas layar, koreksi scrollTop persis sebesar delta tinggi
    if (prevScrollY > 40) {
        const rect = cardEl.getBoundingClientRect();
        if (targetIdx === 0 || rect.top <= 80) {
            const deltaH = document.documentElement.scrollHeight - prevScrollHeight;
            if (deltaH > 0) {
                window.scrollTo(0, prevScrollY + deltaH);
            }
        }
    }

    attachLoadMoreSentinel(container);
    DownloadManager.syncAllVisibleButtons();
}

// Perbarui satu card yang berubah secara inkremental (tanpa re-render seluruh daftar)
function updateItemCardIncrementally(prevItem, nextItem) {
    syncGlobalArraysFromDynamicMap(true);
    const container = document.getElementById('public-items-container');
    if (!container || activeScreenId !== 'screen-home' || String(currentCategoryFilter || '').toLowerCase() === 'artikel') {
        lastCatalogStructureSig = '';
        return;
    }

    const displayItems = getVisibleItems(currentCategoryFilter || 'Semua', currentSearchQuery);
    cachedFilteredItems = displayItems;
    lastCatalogStructureSig = buildCatalogStructureSignature(displayItems);

    const existingEl = container.querySelector(`[data-card-id="${CSS.escape(String(nextItem.id))}"]`);
    const shouldBeVisible = doesItemMatchActiveFilter(nextItem);

    if (!shouldBeVisible) {
        if (existingEl) removeItemCardElementWithAnchor(existingEl, container, displayItems.length);
        return;
    }
    if (!existingEl) {
        insertItemCardIncrementally(nextItem, true);
        return;
    }

    // Jika hanya bintang/vote yang berubah, patch langsung tombol bintangnya tanpa menyentuh DOM card
    const visualSame = prevItem &&
        prevItem.title === nextItem.title &&
        prevItem.category === nextItem.category &&
        (prevItem.version || '') === (nextItem.version || '') &&
        prevItem.url_img === nextItem.url_img &&
        prevItem.url_file === nextItem.url_file &&
        (prevItem.desc_id || '') === (nextItem.desc_id || '') &&
        (prevItem.server_ip || '') === (nextItem.server_ip || '') &&
        (prevItem.desc_short || '') === (nextItem.desc_short || '') &&
        (prevItem.country || '') === (nextItem.country || '') &&
        String(prevItem.server_port || '') === String(nextItem.server_port || '') &&
        Boolean(prevItem.isHidden) === Boolean(nextItem.isHidden);

    if (visualSame) {
        updateSingleItemStarUI(nextItem.id);
        updateSingleItemDownloadCountUI(nextItem.id);
        return;
    }

    const prevScrollY = window.scrollY || 0;
    const prevScrollHeight = document.documentElement.scrollHeight;
    const wasAbove = existingEl.getBoundingClientRect().top < 0;
    const replacement = createCardElementFromItem(nextItem, false);
    if (replacement) {
        existingEl.replaceWith(replacement);
        if (prevScrollY > 40 && wasAbove) {
            const deltaH = document.documentElement.scrollHeight - prevScrollHeight;
            if (deltaH !== 0) window.scrollTo(0, Math.max(0, prevScrollY + deltaH));
        }
    }
    DownloadManager.syncAllVisibleButtons();
}

function removeItemCardElementWithAnchor(cardEl, container, remainingCount) {
    const prevScrollY = window.scrollY || 0;
    const prevScrollHeight = document.documentElement.scrollHeight;
    const wasAbove = cardEl.getBoundingClientRect().top < 0;
    cardEl.remove();
    if (prevScrollY > 40 && wasAbove) {
        const deltaH = document.documentElement.scrollHeight - prevScrollHeight;
        if (deltaH !== 0) window.scrollTo(0, Math.max(0, prevScrollY + deltaH));
    }
    if (remainingCount === 0) {
        container.innerHTML = `<p style="grid-column:1/-1; text-align:center; color: var(--text-muted); padding:28px;" data-i18n="no_content">${currentLang === 'id' ? 'Tidak ditemukan.' : 'No items found.'}</p>`;
    } else {
        attachLoadMoreSentinel(container);
    }
}

function removeItemCardIncrementally(itemId) {
    syncGlobalArraysFromDynamicMap(true);
    const container = document.getElementById('public-items-container');
    if (!container || activeScreenId !== 'screen-home' || String(currentCategoryFilter || '').toLowerCase() === 'artikel') {
        lastCatalogStructureSig = '';
        return;
    }
    const displayItems = getVisibleItems(currentCategoryFilter || 'Semua', currentSearchQuery);
    cachedFilteredItems = displayItems;
    lastCatalogStructureSig = buildCatalogStructureSignature(displayItems);

    const existingEl = container.querySelector(`[data-card-id="${CSS.escape(String(itemId))}"]`);
    if (existingEl) {
        removeItemCardElementWithAnchor(existingEl, container, displayItems.length);
    }
}

let isUserScrolling = false;
let scrollIdleTimer = null;
const pendingRealtimeOps = new Map();

function flushPendingRealtimeOps() {
    if (pendingRealtimeOps.size === 0) return;
    const fns = Array.from(pendingRealtimeOps.values());
    pendingRealtimeOps.clear();
    requestAnimationFrame(() => {
        fns.forEach(fn => { try { fn(); } catch {} });
    });
}

function enqueueRealtimeDomOp(key, fn) {
    if (isUserScrolling) {
        pendingRealtimeOps.set(key, fn);
    } else {
        requestAnimationFrame(() => { try { fn(); } catch {} });
    }
}

window.addEventListener('scroll', () => {
    isUserScrolling = true;
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => {
        isUserScrolling = false;
        flushPendingRealtimeOps();
    }, 150);
}, { passive: true });

let rebuildDebounceTimer = null;
function scheduleInitialBatchRebuild(immediate = false) {
    if (immediate) {
        clearTimeout(rebuildDebounceTimer);
        latestDynamicItems = Array.from(dynamicItemsMap.values());
        rebuildAllItems(true);
        return;
    }
    clearTimeout(rebuildDebounceTimer);
    rebuildDebounceTimer = setTimeout(() => {
        latestDynamicItems = Array.from(dynamicItemsMap.values());
        rebuildAllItems(true);
    }, 60);
}

function upsertDynamicItemLive(item, animateIfLive = true) {
    if (!item || !item.id) return;
    optimisticPendingItems = optimisticPendingItems.filter(op => op.id !== item.id);
    const prev = dynamicItemsMap.get(item.id);
    dynamicItemsMap.set(item.id, item);

    if (!publicItemsInitialLoaded) {
        scheduleInitialBatchRebuild(false);
        return;
    }

    if (!prev) {
        enqueueRealtimeDomOp(`add_${item.id}`, () => insertItemCardIncrementally(item, animateIfLive));
    } else {
        enqueueRealtimeDomOp(`upd_${item.id}`, () => updateItemCardIncrementally(prev, item));
    }
}

function detachPublicItemsListeners() {
    publicItemsUnsubscribers.forEach(fn => { try { fn(); } catch {} });
    publicItemsUnsubscribers = [];
}

let oldestLoadedCreatedAt = null;
let hasMoreServerItems = true;
let isFetchingNextCatalogPage = false;
const loadedCategoryQueries = new Set();
let articlesLoadedOnce = false;
let detailItemLiveRef = null;

function trackOldestCursor(item) {
    const ts = getEffectiveItemTimestamp(item);
    if (ts > 0 && (oldestLoadedCreatedAt === null || ts < oldestLoadedCreatedAt)) {
        oldestLoadedCreatedAt = ts;
    }
}

async function fetchCategoryItemsOnDemand(category) {
    const cat = String(category || '').trim();
    if (!cat || cat.toLowerCase() === 'semua' || cat.toLowerCase() === 'artikel') return;
    if (loadedCategoryQueries.has(cat)) return;
    loadedCategoryQueries.add(cat);
    TopLoader.start();
    try {
        const snap = await withTimeout(get(query(ref(db, 'items_public'), orderByChild('category'), equalTo(cat))), 8000, 'CAT_TIMEOUT');
        if (snap.exists()) {
            let added = 0;
            snap.forEach(c => {
                const item = normalizeDynamicItem(c.key, c.val());
                if (item && !dynamicItemsMap.has(item.id)) {
                    dynamicItemsMap.set(item.id, item);
                    added++;
                }
            });
            if (added > 0) {
                latestDynamicItems = Array.from(dynamicItemsMap.values());
                rebuildAllItems(false);
            }
        }
    } catch (err) {
        loadedCategoryQueries.delete(cat);
        console.warn('[categoryQuery]', cat, err);
    } finally {
        TopLoader.done();
    }
}

async function fetchNextCatalogPageFromServer() {
    if (isFetchingNextCatalogPage || !hasMoreServerItems || oldestLoadedCreatedAt === null) return 0;
    isFetchingNextCatalogPage = true;
    try {
        const pageQ = query(
            ref(db, 'items_public'),
            orderByChild('createdAt'),
            endBefore(oldestLoadedCreatedAt),
            limitToLast(ITEMS_PER_PAGE)
        );
        const snap = await withTimeout(get(pageQ), 8000, 'PAGE_TIMEOUT');
        let fetchedCount = 0;
        let newlyAdded = 0;
        if (snap.exists()) {
            snap.forEach(c => {
                fetchedCount++;
                const item = normalizeDynamicItem(c.key, c.val());
                if (item) {
                    trackOldestCursor(item);
                    if (!dynamicItemsMap.has(item.id)) {
                        dynamicItemsMap.set(item.id, item);
                        newlyAdded++;
                    }
                }
            });
        }
        if (fetchedCount < ITEMS_PER_PAGE) {
            hasMoreServerItems = false;
        }
        if (newlyAdded > 0) {
            syncGlobalArraysFromDynamicMap(false);
        }
        return newlyAdded;
    } catch (err) {
        console.warn('[fetchNextCatalogPage]', err);
        return 0;
    } finally {
        isFetchingNextCatalogPage = false;
    }
}

async function loadArticlesAndCoversOnce() {
    if (articlesLoadedOnce) return;
    articlesLoadedOnce = true;
    const [artRes, covRes] = await Promise.allSettled([
        get(query(ref(db, 'articles'), orderByChild('createdAt'), limitToLast(20))),
        get(ref(db, 'article_covers'))
    ]);
    if (artRes.status === 'fulfilled' && artRes.value.exists()) {
        const list = [];
        artRes.value.forEach(child => {
            const val = child.val() || {};
            list.push({
                id: child.key,
                isDynamic: true,
                badge: 'Artikel',
                title: val.title || 'Tanpa Judul',
                description: val.description || '',
                coverImageUrl: val.coverImageUrl || '',
                source: val.source || '',
                authorUid: val.authorUid || '',
                authorName: val.authorName || 'Admin',
                apk: val.apk && val.apk.url ? val.apk : null,
                createdAt: val.createdAt || 0
            });
        });
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        dynamicArticlesList = list;
    }
    if (covRes.status === 'fulfilled' && covRes.value.exists()) {
        customArticleCovers = { ...customArticleCovers, ...covRes.value.val() };
        try { localStorage.setItem('stecy_article_covers', JSON.stringify(customArticleCovers)); } catch {}
    }
    if ((currentCategoryFilter || '').toLowerCase() === 'artikel') renderItemsToUI(true);
    requestAnimationFrame(renderHomeNewsBanner);
}

function showCatalogError() {
    const box = document.getElementById('public-items-container');
    if (!box || dynamicItemsMap.size > 0) return;
    lastCatalogStructureSig = '';
    box.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:28px;"><p style="color:var(--text-muted);margin-bottom:12px;">Gagal memuat data. Periksa koneksi internet.</p><button type="button" class="btn" style="width:auto;" onclick="window.retryCatalog()">Coba Lagi</button></div>';
}
window.retryCatalog = () => {
    clearTimeout(publicItemsRetryTimer);
    publicItemsRetryStep = 0;
    detachPublicItemsListeners();
    attachPublicItemsListeners();
};

function attachPublicItemsListeners() {
    if (publicItemsUnsubscribers.length > 0) return;

    // Query berbatas limitToLast(20) sesuai prioritas efisiensi RTDB (tidak lagi mengunduh seluruh node!)
    const recentPubQuery = query(ref(db, 'items_public'), orderByChild('createdAt'), limitToLast(ITEMS_PER_PAGE));
    TopLoader.start();
    setCatalogSyncIndicator(true);

    const onListenerError = (ctx, err) => {
        console.warn(`[RTDB:${ctx}]`, err);
        detachPublicItemsListeners();
        setCatalogSyncIndicator(false);
        TopLoader.done();
        if (err && /permission/i.test(String(err.code || err.message)) || publicItemsRetryStep >= 3) { showCatalogError(); return; }
        const delays = [1500, 3000, 6000];
        const delay = delays[Math.min(publicItemsRetryStep, delays.length - 1)];
        publicItemsRetryStep++;
        clearTimeout(publicItemsRetryTimer);
        publicItemsRetryTimer = setTimeout(() => {
            if (authResolved && publicItemsUnsubscribers.length === 0) {
                attachPublicItemsListeners();
            }
        }, delay);
    };

    // 1. Muat halaman pertama sekali dengan get() -> cepat & hemat kuota
    withTimeout(get(recentPubQuery), 5500, 'PUB_INIT_TIMEOUT').then((snap) => {
        let count = 0;
        const freshMap = new Map();
        if (snap.exists()) {
            snap.forEach(c => {
                count++;
                const item = normalizeDynamicItem(c.key, c.val());
                if (item) {
                    trackOldestCursor(item);
                    freshMap.set(item.id, item);
                }
            });
        }
        // Gabungkan item baru dengan item paginasi sebelumnya yang valid, bersihkan cache lama yang stale
        if (freshMap.size > 0) {
            dynamicItemsMap = freshMap;
            fullPublicCatalogLoaded = false;
            ownStatsUid = '';
        }
        hasMoreServerItems = count >= ITEMS_PER_PAGE;
        publicItemsInitialLoaded = true;
        scheduleInitialBatchRebuild(true);
    }).catch((err) => {
        console.warn('[items_public initial page]', err);
        showCatalogError();
    }).finally(() => {
        setCatalogSyncIndicator(false);
        TopLoader.done();
    });

    // 2. Satu set listener terfokus (child_added / child_changed / child_removed) pada 20 item terbaru
    const uAdded = onChildAdded(recentPubQuery, (snap) => {
        publicItemsRetryStep = 0;
        const item = normalizeDynamicItem(snap.key, snap.val());
        if (item) {
            trackOldestCursor(item);
            upsertDynamicItemLive(item, publicItemsInitialLoaded);
        }
    }, (err) => onListenerError('child_added', err));

    const uChanged = onChildChanged(recentPubQuery, (snap) => {
        const item = normalizeDynamicItem(snap.key, snap.val());
        if (item) upsertDynamicItemLive(item, false);
    }, (err) => onListenerError('child_changed', err));

    const uRemoved = onChildRemoved(recentPubQuery, (snap) => {
        if (snap.key && dynamicItemsMap.has(snap.key)) {
            // keluar dari jendela 20 terbaru bukan berarti dihapus: cek dulu ke server
            const key = snap.key;
            get(ref(db, `items_public/${key}`)).then((now) => {
                if (now.exists()) return;
                dynamicItemsMap.delete(key);
                removeItemCardIncrementally(key);
            }).catch(() => {});
        }
    }, (err) => onListenerError('child_removed', err));

    publicItemsUnsubscribers = [uAdded, uChanged, uRemoved];

    // 3. Fallback ringan berindeks: hanya ambil item lama tanpa createdAt (createdAt <= 1000) agar tidak mengunduh seluruh database
    const scheduleLegacyLoad = () => loadMissingCreatedAtItemsLightweight();
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(scheduleLegacyLoad, { timeout: 3000 });
    } else {
        setTimeout(scheduleLegacyLoad, 1600);
    }
}

let missingCreatedAtChecked = false;
async function loadMissingCreatedAtItemsLightweight() {
    if (missingCreatedAtChecked || fullPublicCatalogLoaded) return;
    missingCreatedAtChecked = true;
    try {
        // Dalam urutan RTDB: nilai null/hilang dan 0 berada sebelum 1000 -> hemat kuota & nol lag!
        const qLegacy = query(ref(db, 'items_public'), orderByChild('createdAt'), endAt(1000), limitToLast(30));
        const snap = await withTimeout(get(qLegacy), 4500, 'LEGACY_TIMEOUT');
        let added = 0;
        if (snap.exists()) {
            snap.forEach(c => {
                if (c.key && c.key.startsWith('_perm')) return;
                const item = normalizeDynamicItem(c.key, c.val());
                if (item && !dynamicItemsMap.has(item.id)) {
                    dynamicItemsMap.set(item.id, item);
                    added++;
                }
            });
        }
        if (added > 0) {
            syncGlobalArraysFromDynamicMap(true);
            renderItemsToUI(true);
        }
    } catch (err) {
        console.warn('[legacyCreatedAtQuery]', err);
    }
}

let fullPublicCatalogLoaded = false;
let isFetchingFullPublicCatalog = false;
async function loadFullPublicCatalogFallback(showSpinner = false) {
    if (fullPublicCatalogLoaded || isFetchingFullPublicCatalog) return;
    isFetchingFullPublicCatalog = true;
    if (showSpinner) TopLoader.start();
    try {
        const snap = await withTimeout(get(ref(db, 'items_public')), 8000, 'FULL_TIMEOUT');
        let added = 0;
        if (snap.exists()) {
            snap.forEach(c => {
                if (c.key && c.key.startsWith('_perm')) return;
                const item = normalizeDynamicItem(c.key, c.val());
                if (item) {
                    trackOldestCursor(item);
                    const prev = dynamicItemsMap.get(item.id);
                    dynamicItemsMap.set(item.id, item);
                    if (!prev || prev.downloadCount !== item.downloadCount || prev.stars !== item.stars) added++;
                }
            });
            fullPublicCatalogLoaded = true;
            hasMoreServerItems = false;
        }
        if (added > 0) {
            syncGlobalArraysFromDynamicMap(true);
            renderItemsToUI(true);
            if (isAdmin && adminModeActive) {
                updateAdminStatsUI();
                renderAdminBrokenLinksList();
            }
        }
    } catch (err) {
        console.warn('[loadFullPublicCatalogFallback]', err);
    } finally {
        isFetchingFullPublicCatalog = false;
        if (showSpinner) TopLoader.done();
    }
}

async function checkLatestPublicItemSync(showIndicator = false) {
    if (!authResolved) return;
    if (publicItemsUnsubscribers.length === 0) {
        attachPublicItemsListeners();
        return;
    }
    if (showIndicator) setCatalogSyncIndicator(true);
    try {
        const snap = await get(query(ref(db, 'items_public'), orderByChild('createdAt'), limitToLast(8)));
        if (snap.exists()) {
            snap.forEach(c => {
                const item = normalizeDynamicItem(c.key, c.val());
                if (!item) return;
                const prev = dynamicItemsMap.get(item.id);
                if (!prev) {
                    upsertDynamicItemLive(item, true);
                } else if (
                    prev.stars !== item.stars ||
                    prev.downloadCount !== item.downloadCount ||
                    prev.title !== item.title ||
                    prev.url_file !== item.url_file ||
                    prev.url_img !== item.url_img ||
                    Boolean(prev.isHidden) !== Boolean(item.isHidden)
                ) {
                    upsertDynamicItemLive(item, false);
                }
            });
        }
    } catch (e) {
        console.warn('[backupSync]', e);
    } finally {
        if (showIndicator) setCatalogSyncIndicator(false);
    }
}

// ==========================================================
// BANNER CAROUSEL ARTIKEL / BERITA
// ==========================================================
function getBannerArticles() {
    const combined = [...dynamicArticlesList, ...mcpeArticlesData];
    combined.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    const release = latestApkRelease();
    return (release ? [release, ...combined.filter(a => a !== release)] : combined).slice(0, 5);
}

function stopBannerAutoSlide() {
    clearInterval(bannerAutoTimer);
    bannerAutoTimer = null;
}

function startBannerAutoSlide() {
    stopBannerAutoSlide();
    if (bannerSlidesCount <= 1) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    bannerAutoTimer = setInterval(() => {
        if (document.hidden || bannerUserInteracting || activeScreenId !== 'screen-home') return;
        window.goToHomeBanner((bannerCurrentIndex + 1) % bannerSlidesCount);
    }, 5000);
}

function syncBannerDots(idx) {
    bannerCurrentIndex = idx;
    const dots = document.querySelectorAll('#home-banner-dots .banner-dot-btn');
    dots.forEach((d, i) => {
        d.classList.toggle('active', i === idx);
        d.setAttribute('aria-selected', String(i === idx));
    });
}

window.goToHomeBanner = (idx) => {
    const track = document.getElementById('home-banner-track');
    if (!track || bannerSlidesCount === 0) return;
    const target = ((idx % bannerSlidesCount) + bannerSlidesCount) % bannerSlidesCount;
    const slideW = track.clientWidth + 12;
    track.scrollTo({ left: target * slideW, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    syncBannerDots(target);
};

window.stepHomeBanner = (delta) => {
    window.goToHomeBanner(bannerCurrentIndex + delta);
    startBannerAutoSlide();
};

function renderHomeNewsBanner() {
    const sec = document.getElementById('home-news-banner-section');
    const track = document.getElementById('home-banner-track');
    const dots = document.getElementById('home-banner-dots');
    if (!sec || !track || !dots) return;

    const slides = getBannerArticles();
    if (slides.length === 0) {
        sec.classList.add('hidden');
        stopBannerAutoSlide();
        return;
    }

    bannerSlidesCount = slides.length;
    sec.classList.remove('hidden');

    track.innerHTML = slides.map((art, i) => {
        const cov = art.isDynamic ? art.coverImageUrl : getArticleCover(art);
        const dateStr = art.createdAt ? formatShortDateOnly(art.createdAt) : 'Berita MCPE';
        const loadAttr = i === 0 ? 'eager' : 'lazy';
        const badgeLabel = art.apk ? `APK ${escapeHtml(art.apk.version || '')}` : currentLang === 'id' ? 'Berita' : 'News';
        return `<div class="banner-slide skeleton" role="button" tabindex="0" onclick="window.openArticleReader('${art.id}')" onkeydown="if(event.key==='Enter')window.openArticleReader('${art.id}')">
            <img src="${cov}" alt="" class="banner-slide-img lazy-img" loading="${loadAttr}" decoding="async" onload="this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER; this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')">
            <div class="banner-slide-gradient"></div>
            <div class="banner-slide-content">
                <div class="banner-slide-top-meta">
                    <span class="banner-news-badge">${badgeLabel}</span>
                    <span class="banner-slide-date">${escapeHtml(dateStr)}</span>
                </div>
                <div class="banner-slide-title">${escapeHtml(art.title || '')}</div>
            </div>
        </div>`;
    }).join('');

    dots.innerHTML = slides.length > 1
        ? slides.map((_, i) => `<button type="button" class="banner-dot-btn ${i === 0 ? 'active' : ''}" role="tab" aria-label="Slide ${i + 1}" aria-selected="${i === 0}" onclick="window.goToHomeBanner(${i})"></button>`).join('')
        : '';

    const prevBtn = document.getElementById('btn-banner-prev');
    const nextBtn = document.getElementById('btn-banner-next');
    if (prevBtn) prevBtn.classList.toggle('hidden', slides.length <= 1);
    if (nextBtn) nextBtn.classList.toggle('hidden', slides.length <= 1);

    if (track.dataset.boundScroll !== '1') {
        track.dataset.boundScroll = '1';
        let rafPending = false;
        track.addEventListener('scroll', () => {
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(() => {
                rafPending = false;
                const w = track.clientWidth + 12;
                if (w > 0) {
                    const idx = Math.max(0, Math.min(bannerSlidesCount - 1, Math.round(track.scrollLeft / w)));
                    if (idx !== bannerCurrentIndex) syncBannerDots(idx);
                }
            });
        }, { passive: true });
        track.addEventListener('pointerdown', () => { bannerUserInteracting = true; stopBannerAutoSlide(); }, { passive: true });
        track.addEventListener('pointerup', () => { bannerUserInteracting = false; startBannerAutoSlide(); }, { passive: true });
        track.addEventListener('pointercancel', () => { bannerUserInteracting = false; startBannerAutoSlide(); }, { passive: true });
        track.addEventListener('mouseenter', () => { bannerUserInteracting = true; stopBannerAutoSlide(); });
        track.addEventListener('mouseleave', () => { bannerUserInteracting = false; startBannerAutoSlide(); });
    }

    syncBannerDots(0);
    startBannerAutoSlide();
}

function fetchAllItemsAndRender() {
    startProfilesRealtimeListener();
    if (coreRealtimeListenersBound) {
        if (publicItemsUnsubscribers.length === 0) attachPublicItemsListeners();
        renderItemsToUI(true);
        requestAnimationFrame(renderHomeNewsBanner);
        return;
    }
    coreRealtimeListenersBound = true;

    if (!hydrateCatalogFromCache()) {
        renderCatalogSkeletons();
    } else {
        latestDynamicItems.forEach(it => {
            if (it && it.id && !dynamicItemsMap.has(it.id)) {
                dynamicItemsMap.set(it.id, it);
                trackOldestCursor(it);
            }
        });
    }

    // 1. Pasang listener daftar utama berbatas limitToLast(20)
    attachPublicItemsListeners();

    // 2. Tunda data sekunder (artikel & votes_static) via get() agar render daftar pertama super cepat
    const deferNonCritical = () => {
        loadArticlesAndCoversOnce();
        get(ref(db, 'votes_static')).then((vSnap) => {
            if (vSnap.exists()) {
                latestStaticVotes = vSnap.val() || {};
                rebuildAllItems(false);
            }
        }).catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(deferNonCritical, { timeout: 1200 });
    } else {
        setTimeout(deferNonCritical, 250);
    }

    requestAnimationFrame(renderHomeNewsBanner);
}

// Dispatcher tunggal untuk visibilitychange (mencegah listener ganda)
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        stopBannerAutoSlide();
        syncServerPollingLifecycle();
    } else {
        if (currentUser && typeof currentUser.getIdToken === 'function') {
            currentUser.getIdToken(false).catch(() => {
                setAuthRetryBanner(true, 'Koneksi sesi sedang diperbarui...');
            });
        }
        if (activeScreenId === 'screen-home') {
            startBannerAutoSlide();
            checkLatestPublicItemSync(true);
        }
        syncServerPollingLifecycle();
    }
});

const SERVER_CACHE_KEY = 'stecy_server_status_cache';
const SERVER_CACHE_TTL_MS = 20000;
const MAX_PARALLEL_SERVER_PINGS = 4;
let activeServerPings = 0;
const serverPingQueue = [];
const serverPingAbortControllers = new Map();

function abortAllPendingServerPings() {
  serverPingQueue.length = 0;
  serverPingAbortControllers.forEach(ctrl => { try { ctrl.abort(); } catch {} });
  serverPingAbortControllers.clear();
  activeServerPings = 0;
  inFlightServerChecks.clear();
}

function drainServerPingQueue() {
  while (activeServerPings < MAX_PARALLEL_SERVER_PINGS && serverPingQueue.length > 0) {
    const job = serverPingQueue.shift();
    if (!job) break;
    executeServerPing(job.id, job.target);
  }
}
let serverStatusCache = (() => {
  try {
    const parsed = JSON.parse(localStorage.getItem(SERVER_CACHE_KEY) || '{}');
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    return {};
  }
})();
const inFlightServerChecks = new Set();

function persistServerStatusCache() {
  try {
    localStorage.setItem(SERVER_CACHE_KEY, JSON.stringify(serverStatusCache));
  } catch (e) {}
}

function getCachedServerStatus(id) {
  const entry = serverStatusCache[id];
  if (!entry || !entry.updatedAt) return null;
  if (Date.now() - entry.updatedAt > SERVER_CACHE_TTL_MS) return null;
  return entry;
}

function applyServerStatusToDom(id, entry) {
  const statusEl = document.getElementById(`status-${id}`);
  const playersEl = document.getElementById(`players-${id}`);
  if (!statusEl || !entry) return;
  statusEl.className = entry.online ? 'badge-status online' : 'badge-status offline';
  statusEl.innerText = entry.label || (entry.online ? 'Online' : 'Offline');
  const root = document.getElementById('public-items-container');
  let card = statusEl;
  while (card.parentElement && card.parentElement !== root) card = card.parentElement;
  if (card.parentElement === root && card.dataset.srv !== String(entry.online)) {
      card.dataset.srv = String(entry.online);
      if (entry.online) root.insertBefore(card, root.querySelector(':scope > [data-srv]'));
      else root.append(card);
  }
  if (playersEl && typeof entry.playersText === 'string') {
    playersEl.innerText = entry.playersText;
  }
}

function fetchServerStatus(id, target, forceRefresh = false) {
  if (!id || !target) return;
  const cached = getCachedServerStatus(id);
  if (cached) {
    applyServerStatusToDom(id, cached);
    if (!forceRefresh) return;
  }
  if (inFlightServerChecks.has(id)) return;
  inFlightServerChecks.add(id);
  serverPingQueue.push({ id, target });
  drainServerPingQueue();
}

function executeServerPing(id, target) {
  activeServerPings++;
  const ctrl = new AbortController();
  serverPingAbortControllers.set(id, ctrl);
  const [host, portRaw] = String(target).split(':');
  const port = portRaw || '19132';
  const addr = `${host}:${port}`;

  const fetchWithApiTimeout = async (url, ms = 3500) => {
    const subCtrl = new AbortController();
    const onOuterAbort = () => subCtrl.abort();
    ctrl.signal.addEventListener('abort', onOuterAbort, { once: true });
    const tid = setTimeout(() => subCtrl.abort(), ms);
    try {
      return await fetch(url, { cache: 'no-store', signal: subCtrl.signal });
    } finally {
      clearTimeout(tid);
      ctrl.signal.removeEventListener('abort', onOuterAbort);
    }
  };

  const pingViaPublicApis = async () => {
    // 1. Utama: api.mcsrvstat.us (gratis, CORS terbuka, cocok untuk Cloudflare Workers)
    try {
      const r1 = await fetchWithApiTimeout(`https://api.mcsrvstat.us/bedrock/3/${encodeURIComponent(addr)}`, 3500);
      if (r1.ok) {
        const d1 = await r1.json();
        if (d1 && typeof d1.online === 'boolean') {
          return {
            online: d1.online,
            label: d1.online ? 'Online' : 'Offline',
            playersText: d1.online ? `${d1.players?.online ?? 0} / ${d1.players?.max ?? 0}` : '0 / 0',
            updatedAt: Date.now()
          };
        }
      }
    } catch (e1) {
      if (e1 && e1.name === 'AbortError') throw e1;
    }

    // 2. Cadangan: api.mcstatus.io
    try {
      const r2 = await fetchWithApiTimeout(`https://api.mcstatus.io/v2/status/bedrock/${encodeURIComponent(addr)}`, 3500);
      if (r2.ok) {
        const d2 = await r2.json();
        if (d2 && typeof d2.online === 'boolean') {
          return {
            online: d2.online,
            label: d2.online ? 'Online' : 'Offline',
            playersText: d2.online ? `${d2.players?.online ?? 0} / ${d2.players?.max ?? 0}` : '0 / 0',
            updatedAt: Date.now()
          };
        }
      }
    } catch (e2) {
      if (e2 && e2.name === 'AbortError') throw e2;
    }

    // 3. Cadangan terakhir: /api/server (hanya bila host mendukung JSON proxy seperti Vercel)
    try {
      const r3 = !location.hostname.endsWith('vercel.app') ? null : await fetchWithApiTimeout(`/api/server?host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`, 3000);
      const ct3 = (r3.headers.get('content-type') || '').toLowerCase();
      if (r3.ok && ct3.includes('application/json')) {
        const d3 = await r3.json();
        return {
          online: !!(d3 && d3.online),
          label: (d3 && d3.online) ? 'Online' : ((d3 && d3.error === 'Timeout') ? 'Timeout' : 'Offline'),
          playersText: (d3 && d3.online) ? `${d3.players?.online ?? 0} / ${d3.players?.max ?? 0}` : '0 / 0',
          updatedAt: Date.now()
        };
      }
    } catch (e3) {
      if (e3 && e3.name === 'AbortError') throw e3;
    }

    return { online: false, label: 'Offline', playersText: '0 / 0', updatedAt: Date.now() };
  };

  pingViaPublicApis()
    .then(entry => {
      serverStatusCache[id] = entry;
      persistServerStatusCache();
      applyServerStatusToDom(id, entry);
    })
    .catch((err) => {
      if (err && err.name === 'AbortError') return;
      const prev = getCachedServerStatus(id);
      if (prev) {
        applyServerStatusToDom(id, prev);
      } else {
        const errEntry = { online: false, label: 'Offline', playersText: '0 / 0', updatedAt: Date.now() };
        serverStatusCache[id] = errEntry;
        applyServerStatusToDom(id, errEntry);
      }
    })
    .finally(() => {
      serverPingAbortControllers.delete(id);
      inFlightServerChecks.delete(id);
      activeServerPings = Math.max(0, activeServerPings - 1);
      drainServerPingQueue();
    });
}

let serverPollTimer = null;
function syncServerPollingLifecycle() {
  const shouldPoll = !document.hidden && activeScreenId === 'screen-home' && (currentCategoryFilter || '').toLowerCase() === 'server';
  if (!shouldPoll) {
    if (serverPollTimer) {
      clearInterval(serverPollTimer);
      serverPollTimer = null;
    }
    return;
  }
  if (!serverPollTimer) {
    serverPollTimer = setInterval(() => {
      if (document.hidden || activeScreenId !== 'screen-home' || (currentCategoryFilter || '').toLowerCase() !== 'server') {
        syncServerPollingLifecycle();
        return;
      }
      document.querySelectorAll('.badge-status').forEach(el => {
        const tgt = el.getAttribute('data-target');
        const id = el.id.replace('status-', '');
        const r = el.getBoundingClientRect();
        if (tgt && r.bottom > 0 && r.top < window.innerHeight) fetchServerStatus(id, tgt, true);
      });
    }, 20000);
  }
}
// syncServerPollingLifecycle dipanggil dari dispatcher visibilitychange tunggal

// UNIFIED STAR VOTE SYSTEM (ALL ITEMS + SERVER, REAL-TIME + POINTS + ANTI-SPAM)
window.toggleVote = async (itemId) => {
    if (!allowClientAction('vote_' + itemId, 900)) return;
    if (!currentUser) {
        window.showModalAlert(currentLang === 'id' ? "Silakan masuk/login terlebih dahulu untuk memberi bintang!" : "Please login first to star this item!");
        window.switchScreen('screen-login');
        return;
    }
    const item = globalAllItems.find(i => i.id === itemId);
    if (!item || !isValidCatalogItem(item)) return;

    const isStatic = item.source === 'github' || String(itemId).startsWith('git_');

    if (!isStatic && item.uid === currentUser.uid) {
        window.showModalAlert(currentLang === 'id' ? "Kamu tidak bisa memberi bintang ke item milikmu sendiri." : "You cannot star your own item.");
        return;
    }

    const isVoted = !!(item.votes && item.votes[currentUser.uid]);
    const currentStars = typeof item.stars === 'number' ? item.stars : (item.votes ? Object.keys(item.votes).length : 0);
    const nextStars = isVoted ? Math.max(0, currentStars - 1) : currentStars + 1;

    // Optimistic UI update immediately
    item.votes = { ...(item.votes || {}) };
    if (isVoted) delete item.votes[currentUser.uid];
    else item.votes[currentUser.uid] = true;
    item.stars = nextStars;
    updateSingleItemStarUI(itemId);

    try {
        if (isStatic) {
            const voteNodeRef = ref(db, `votes_static/${itemId}/${currentUser.uid}`);
            if (isVoted) await remove(voteNodeRef);
            else await set(voteNodeRef, true);
        } else {
            const voteNodeRef = ref(db, `items_public/${itemId}/votes/${currentUser.uid}`);
            if (isVoted) await remove(voteNodeRef);
            else await set(voteNodeRef, true);
            await update(ref(db, `items_public/${itemId}`), { stars: nextStars, starCount: nextStars });

            if (item.uid && item.uid !== currentUser.uid) {
                const pSnap = await get(ref(db, `profiles/${item.uid}`));
                if (pSnap.exists()) {
                    let currentPoints = pSnap.val().points || 0;
                    currentPoints = isVoted ? Math.max(0, currentPoints - 1) : currentPoints + 1;
                    await update(ref(db, `profiles/${item.uid}`), { points: currentPoints });
                }
            }
        }
    } catch (e) {
        handleDbError('toggleVote', e, currentLang === 'id' ? 'Gagal menyimpan bintang. Coba lagi.' : 'Failed to save star.');
    }
};

let detailReturnScreenId = 'screen-home';
let detailReturnScrollY = 0;

window.openDetail = async (itemId) => {
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item || !isValidCatalogItem(item)) return;
    if ((item.category || '').toLowerCase() === 'server') {
        window.showToast('Item Server tidak memiliki halaman detail.', 'info');
        if (currentCategoryFilter !== 'Server') {
            window.setCategoryFilter('Server');
        }
        return;
    }

    detailReturnScrollY = window.scrollY || 0;
    currentDetailItemId = item.id;

    const imgEl = document.getElementById('detail-img');
    if (imgEl) {
        imgEl.classList.remove('loaded');
        imgEl.parentElement?.classList.add('skeleton');
        imgEl.src = item.url_img || BROKEN_IMG_PLACEHOLDER;
        if (item.hasFullImg && !String(item.id).startsWith('git_')) {
            get(ref(db, `items_files/${item.id}/imgData`)).then(fSnap => {
                if (fSnap.exists() && fSnap.val() && currentDetailItemId === item.id) {
                    imgEl.src = String(fSnap.val());
                }
            }).catch(() => {});
        }
    }
    // Pasang listener live item tunggal hanya selama halaman Detail terbuka
    if (detailItemLiveRef) { try { off(detailItemLiveRef); } catch {} detailItemLiveRef = null; }
    if (!String(item.id).startsWith('git_')) {
        detailItemLiveRef = ref(db, `items_public/${item.id}`);
        onValue(detailItemLiveRef, (snap) => {
            if (!snap.exists() || currentDetailItemId !== item.id) return;
            const live = normalizeDynamicItem(item.id, snap.val());
            if (!live) return;
            dynamicItemsMap.set(item.id, live);
            const idx = globalAllItems.findIndex(x => String(x.id) === String(item.id));
            if (idx >= 0) globalAllItems[idx] = live;
            updateSingleItemStarUI(item.id);
            updateSingleItemDownloadCountUI(item.id);
        });
    }
    const titleEl = document.getElementById('detail-title');
    if (titleEl) titleEl.innerText = item.title || '';

    // Pastikan profil uploader sudah ter-cache bila belum ada di allProfilesMap
    if (item.uid && item.uid !== 'deleted_user' && !allProfilesMap[item.uid]) {
        try {
            const pSnap = await get(ref(db, `profiles/${item.uid}`));
            if (pSnap.exists()) {
                allProfilesMap[item.uid] = pSnap.val();
            }
        } catch {}
    }

    // Kartu Kreator (komponen bersama CreatorCard)
    const creatorSlot = document.getElementById('detail-creator-card-slot');
    if (creatorSlot) {
        creatorSlot.innerHTML = renderCreatorCard(item.uid, item.username, item.createdAt) + (collabList(item).length ? '<p style="margin:8px 0 4px;font-size:12px;color:var(--text-muted);">' + t('Kolaborator', 'Collaborators') + '</p>' + collabList(item).map(c => renderCreatorCard(c.uid, '', null)).join('') : '');
    }

    const catEl = document.getElementById('detail-category');
    if (catEl) {
        catEl.innerText = item.category || '';
        catEl.className = 'card-meta ' + getCategoryBadgeClass(item.category);
    }
    const verEl = document.getElementById('detail-version');
    if (verEl) verEl.innerText = item.version || 'All Vers.';
    const dlBadge = document.getElementById('detail-download-count-badge');
    const dlText = document.getElementById('detail-download-count-text');
    if (dlBadge && dlText) {
        dlBadge.setAttribute('data-dl-count-item-id', String(item.id));
        dlText.textContent = formatCompactCount(item.downloadCount || 0);
        dlBadge.classList.remove('hidden');
    }
    const isStoredDetailFile = isDirectStoredFile(item.url_file);
    const storedBadge = document.getElementById('detail-stored-file-badge');
    if (storedBadge) {
        storedBadge.textContent = t('File tersimpan langsung', 'Directly stored file');
        storedBadge.classList.toggle('hidden', !isStoredDetailFile);
    }
    const autoBadge = document.getElementById('detail-autopub-badge');
    if (autoBadge) autoBadge.classList.toggle('hidden', !item.autoPublished);

    const descEl = document.getElementById('detail-desc');
    if (descEl) {
        descEl.innerText = item.desc_id || item.desc || '-';
        descEl.dataset.originalText = descEl.innerText;
        descEl.dataset.translated = 'false';
    }
    const transLbl = document.getElementById('text-translate-desc');
    if (transLbl) transLbl.innerText = currentLang === 'id' ? 'Terjemahkan' : 'Translate';

    const actionContainer = document.getElementById('detail-action-container');
    const dlIconSVG = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    const starsCount = item.stars || (item.votes ? Object.keys(item.votes).length : 0);
    const isVoted = currentUser && item.votes && item.votes[currentUser.uid];
    const starIconSVG = `<svg viewBox="0 0 24 24"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;

    let adminActionHTML = '';
    if (isAdmin && adminModeActive) {
        adminActionHTML = `<button type="button" class="btn btn-danger" onclick="window.deletePublicItem('${item.id}', '${jsArg(item.title)}', 'Approved'); window.closeDetail();" style="flex:1;">Hapus</button>`;
    }

    if (actionContainer) {
        const isStored = isDirectStoredFile(item.url_file);
        const isTempExpired = !isStored && safeIsTempHostUrl(item.url_file);
        const isHiddenBlocked = !!(item.isHidden && !(isAdmin && adminModeActive));
        const isDeadLink = !isStored && !isTempExpired && item.linkStatus === 'dead';
        const isBrokenLink = !isStored && !isTempExpired && item.linkStatus === 'broken';
        const hasValidFile = isValidDownloadUrl(item.url_file);
        const textDl = isHiddenBlocked
            ? t('Disembunyikan Admin', 'Hidden by Admin')
            : (isTempExpired
                ? t('Link Kedaluwarsa', 'Link Expired')
                : (hasValidFile ? t('Unduh', 'Download') : t('File tidak tersedia', 'File unavailable')));

        const deadBannerHtml = isHiddenBlocked
            ? `<div class="dead-link-banner"><span>${t('Item ini sedang disembunyikan sementara oleh Admin.', 'This item is temporarily hidden by Admin.')}</span></div>`
            : (isTempExpired
                ? `<div class="dead-link-banner expired-notice"><span>${t('Link kedaluwarsa, menunggu perbaikan uploader.', 'Link expired, waiting for the uploader to update it.')}</span></div>`
                : (isDeadLink
                    ? `<div class="dead-link-banner"><span>${t(DEAD_LINK_USER_MESSAGE, 'This download link is currently having issues. Admin has been notified.')}</span></div>`
                    : (isBrokenLink
                        ? `<div class="dead-link-banner"><span>${t('Perhatian: Link download item ini dilaporkan bermasalah.', 'Notice: This download link was reported broken.')}</span></div>`
                        : '')));

        const dlBtnHtml = (isHiddenBlocked || !hasValidFile || isTempExpired)
            ? `<button type="button" id="detail-download-btn" class="btn btn-secondary" disabled style="flex:2; opacity:0.6; cursor:not-allowed;"><span>${textDl}</span></button>`
            : `<button type="button" id="detail-download-btn" data-dl-item-id="${item.id}" class="btn btn-primary" style="flex:2;">${dlIconSVG} <span>${textDl}</span></button>`;

        const ownerBtnStyle = isTempExpired ? 'btn-primary' : 'btn-secondary';
        const ownerEditSelfBtn = (currentUser && item.uid && item.uid === currentUser.uid)
            ? `<button type="button" class="btn ${ownerBtnStyle}" style="width:auto; padding:6px 12px; font-size:11.5px; margin-right:auto;" onclick="window.openOwnerEditLink('${item.id}', 'Approved')">${t('Edit Item', 'Edit Item')}</button>`
            : '';

        const reportLinkBtn = !isStored
            ? (isTempExpired
                ? `<button type="button" class="btn-report-dead-link" disabled title="${t('Sudah terdeteksi kedaluwarsa', 'Already detected as expired')}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                    <span>${t('Sudah diketahui', 'Already flagged')}</span>
                </button>`
                : `<button type="button" class="btn-report-dead-link" onclick="window.reportDeadLink('${item.id}')">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                    <span>${t('Laporkan link mati', 'Report dead link')}</span>
                </button>`)
            : '';

        const reportBtnHtml = (ownerEditSelfBtn || reportLinkBtn)
            ? `<div class="detail-report-row">${ownerEditSelfBtn}${reportLinkBtn}</div>`
            : '';

        actionContainer.innerHTML = `
        ${deadBannerHtml}
        <div style="display:flex; width:100%; gap:10px;">
             ${dlBtnHtml}
             <button type="button" data-star-item-id="${item.id}" class="btn-star ${isVoted ? 'voted' : ''}" onclick="event.stopPropagation(); window.toggleVote('${item.id}')" style="padding:10px 16px;">
                 ${starIconSVG} <span>${starsCount}</span>
             </button>
             ${adminActionHTML}
        </div>
        ${reportBtnHtml}`;

        const detailDlBtn = document.getElementById('detail-download-btn');
        if (detailDlBtn && hasValidFile && !isHiddenBlocked) {
            detailDlBtn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (!currentUser) {
                    window.openDialog('dialog-guest-download');
                    return;
                }
                const latestItem = globalAllItems.find(i => String(i.id) === String(item.id)) || item;
                const fileUrl = latestItem && latestItem.url_file ? String(latestItem.url_file).trim() : '';
                if (!isValidDownloadUrl(fileUrl)) {
                    window.showModalAlert(t('File tidak tersedia.', 'File is not available.'));
                    return;
                }
                window.handleDownload(fileUrl, latestItem.id, { currentTarget: detailDlBtn }, false);
            });
        }
    }
    window.applyTranslation();

    loadComments(itemId);
    const cfContainer = document.getElementById('comment-form-container');
    const cpPrompt = document.getElementById('comment-login-prompt');
    if (currentUser) {
        if (cfContainer) cfContainer.classList.remove('hidden');
        if (cpPrompt) cpPrompt.classList.add('hidden');
    } else {
        if (cfContainer) cfContainer.classList.add('hidden');
        if (cpPrompt) cpPrompt.classList.remove('hidden');
    }

    const dContainer = document.getElementById('screen-detail-container');
    if (dContainer) {
        if (activeScreenId !== 'screen-detail-container') {
            detailReturnScreenId = activeScreenId || 'screen-home';
        }
        window.switchScreen('screen-detail-container');
        dContainer.classList.add('active');
        window.scrollTo(0, 0);
        updateCommentInputMaxLength();
    }
};

window.closeDetail = () => {
    const dContainer = document.getElementById('screen-detail-container');
    if (dContainer) dContainer.classList.remove('active');
    if (detailItemLiveRef) { try { off(detailItemLiveRef); } catch {} detailItemLiveRef = null; }
    if (currentCommentRef) {
        try { off(currentCommentRef); } catch (e) {}
        currentCommentRef = null;
    }
    window.cancelReplyComment();
    currentDetailItemId = null;
    const targetScreen = detailReturnScreenId || 'screen-home';
    const targetY = detailReturnScrollY || 0;
    window.switchScreen(targetScreen);
    if (targetY > 0) {
        requestAnimationFrame(() => window.scrollTo(0, targetY));
    }
};

window.closeDetailAndLogin = () => {
    window.closeDetail();
    window.switchScreen('screen-login');
};

function buildCatalogCardHTML(item, isSemua, dlIconSVG, textDl) {
  let adminEditBtn = '';
  let adminDeleteBtn = '';
  if (isAdmin && adminModeActive) {
      adminEditBtn = `<button type="button" class="btn btn-secondary" onclick="event.stopPropagation(); window.openAdminEdit('${item.id}')" style="padding:6px 10px; font-size:11px; width:auto;">Edit</button>`;
      adminDeleteBtn = `<button type="button" class="btn btn-danger" onclick="event.stopPropagation(); window.deletePublicItem('${item.id}', '${jsArg(item.title)}', 'Approved')" style="padding:6px 10px; font-size:11px; width:auto;">Hapus</button>`;
  }

  // KATEGORI SERVER: KARTU SERVER LENGKAP (TANPA "BY:" & TANPA HALAMAN DETAIL)
  if ((item.category || '').toLowerCase() === 'server') {
    const ipTarget = item.server_ip ? `${item.server_ip}:${item.server_port || 19132}` : (item.version || '-');
    const safeIpJs = jsArg(ipTarget);
    const countryFlag = item.country
      ? `<div class="server-flag-badge"><img src="https://flagcdn.com/${flagIcons[item.country] || 'id'}.svg" alt="${escapeHtml(item.country)}" loading="lazy" decoding="async"></div>`
      : '';
    const starsCount = typeof item.stars === 'number' ? item.stars : (item.votes ? Object.keys(item.votes).length : 0);
    const isVoted = !!(currentUser && item.votes && item.votes[currentUser.uid]);
    const starClass = isVoted ? 'badge-star voted' : 'badge-star';
    const isVideo = item.url_img && (item.url_img.includes('data:video') || /\.(mp4|webm)(\?|$)/i.test(item.url_img));
    const mediaHTML = isVideo
      ? `<video src="${item.url_img}" class="server-banner-media" autoplay loop muted playsinline></video>`
      : `<img src="${item.url_img}" class="server-banner-media lazy-img" alt="" loading="lazy" decoding="async" onload="this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')" onerror="window.serverBannerFallback(this)">`;

    const cachedSrv = getCachedServerStatus(item.id);
    const initBadgeCls = cachedSrv ? (cachedSrv.online ? 'badge-status online' : 'badge-status offline') : 'badge-status checking';
    const initBadgeText = cachedSrv ? cachedSrv.label : (currentLang === 'id' ? 'Mengecek...' : 'Checking...');
    const initPlayersText = cachedSrv ? cachedSrv.playersText : '0 / 0';
    setTimeout(() => fetchServerStatus(item.id, ipTarget, false), 120);

    const shortDescText = item.desc_short ? String(item.desc_short).trim().slice(0, 100) : '';
    const canManageSrv = (isAdmin && adminModeActive) || (currentUser && item.uid && item.uid === currentUser.uid);
    const safeSrvTitle = jsArg(item.title || ipTarget);
    const srvOwnerActions = canManageSrv
      ? `<div class="server-owner-actions">
            <button type="button" class="btn btn-secondary btn-server-row-action" onclick="event.stopPropagation(); window.openAdminEdit('${item.id}')">Edit</button>
            <button type="button" class="btn btn-danger btn-server-row-action" onclick="event.stopPropagation(); window.deletePublicItem('${item.id}', '${safeSrvTitle}', 'Approved')">Hapus</button>
         </div>`
      : '';

    return `
    <div class="card-server-full" data-card-id="${item.id}">
        <div class="server-banner-wrapper skeleton">
            ${mediaHTML}
        </div>
        <div class="server-body-compact">
            <div class="server-header-row">
                <div class="server-title-wrap">
                    ${countryFlag}
                    <span class="server-title-text">${escapeHtml(item.title || ipTarget)}</span>
                </div>
                <button type="button" class="btn btn-primary btn-server-copy-fixed" onclick="event.stopPropagation(); window.copyText('${safeIpJs}')">
                    <svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    <span>${currentLang === 'id' ? 'Salin IP' : 'Copy IP'}</span>
                </button>
            </div>
            ${shortDescText ? `<p class="server-short-desc">${escapeHtml(shortDescText)}</p>` : ''}
            <div class="server-meta-row">
                <span class="card-meta cat-badge cat-server" style="font-size:10px; padding:2px 7px; margin:0;">Server</span>
                ${item.version && item.version !== ipTarget ? `<span class="card-meta" style="font-size:10px; padding:2px 7px; margin:0; background:transparent; border:1px solid var(--border-color); color:var(--text-muted);">${escapeHtml(item.version)}</span>` : ''}
            </div>
            <div class="server-ip-full-row">
                <svg class="icon" viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z"/><circle cx="12" cy="9" r="2.5"/></svg>
                <span>${escapeHtml(ipTarget)}</span>
            </div>
            <div class="server-badges-row">
                <div class="${initBadgeCls}" id="status-${item.id}" data-target="${escapeHtml(ipTarget)}">${escapeHtml(initBadgeText)}</div>
                <button type="button" class="${starClass}" data-star-item-id="${item.id}" onclick="event.stopPropagation(); window.toggleVote('${item.id}')">
                    <svg style="width:14px; height:14px;" viewBox="0 0 24 24" fill="${isVoted ? '#fbc02d' : 'none'}" stroke="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
                    <span>${starsCount}</span>
                </button>
                <div class="badge-players">
                    <svg viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                    <span id="players-${item.id}">${escapeHtml(initPlayersText)}</span>
                </div>
                ${srvOwnerActions}
            </div>
        </div>
    </div>`;
  }

  const starsCount = item.stars || (item.votes ? Object.keys(item.votes).length : 0);
  const isVoted = currentUser && item.votes && item.votes[currentUser.uid];
  const likeBtnHTML = `
      <button type="button" data-star-item-id="${item.id}" class="btn-star ${isVoted ? 'voted' : ''}" onclick="event.stopPropagation(); window.toggleVote('${item.id}')">
          <svg viewBox="0 0 24 24"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
          <span>${starsCount}</span>
      </button>`;

  const hasValidDl = isValidDownloadUrl(item.url_file);
  const compactDlBtn = hasValidDl
      ? `<button type="button" class="btn-download-compact" data-dl-item-id="${item.id}" onclick="event.stopPropagation(); window.handleDownloadById('${item.id}', event)"><svg class="icon icon-sm" style="width:14px; height:14px;" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg></button>`
      : `<button type="button" class="btn-download-compact" disabled title="File tidak tersedia" style="opacity:0.45; cursor:not-allowed; background:var(--bg-elevated); color:var(--text-muted);"><svg class="icon icon-sm" style="width:14px; height:14px;" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>`;

  const dlCountVal = Math.max(0, Math.floor(Number(item.downloadCount) || 0));
  const dlCountPillHTML = `<span class="dl-count-pill" data-dl-count-item-id="${item.id}"><svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>${formatCompactCount(dlCountVal)}</span></span>`;
  const autoPubTag = item.autoPublished ? `<span class="badge-autopub">${t('Terbit otomatis', 'Auto-published')}</span>` : '';
  const creatorChipHtml = renderCollabChip(item) || renderCreatorChip(item.uid, item.username);

  if (isSemua) {
      const adminInlineHtml = (adminEditBtn || adminDeleteBtn)
          ? `<div class="card-admin-inline-actions">${adminEditBtn}${adminDeleteBtn}</div>`
          : '';
      return `
      <div class="card-compact-all" data-item-id="${item.id}" data-card-id="${item.id}" style="cursor:pointer;">
          <div class="card-img-wrapper skeleton"><img src="${item.url_img}" alt="" class="card-img lazy-img" loading="lazy" decoding="async" onload="this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER; this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')"></div>
          <div class="card-body">
              <div class="card-row-head">
                  <h3 class="text-main">${escapeHtml(item.title)}</h3>
                  <div class="card-head-actions">
                      ${likeBtnHTML}
                      ${compactDlBtn}
                  </div>
              </div>
              <div class="card-meta-container">
                  <span class="card-meta ${getCategoryBadgeClass(item.category)}">${escapeHtml(item.category)}</span>
                  ${item.version ? `<span class="card-meta" style="background:transparent; border:1px solid var(--border-color); color:var(--text-muted);">${escapeHtml(item.version)}</span>` : ''}
                  ${dlCountPillHTML}
                  ${autoPubTag}
              </div>
              <div class="card-row-footer">
                  ${creatorChipHtml}
                  ${adminInlineHtml}
              </div>
          </div>
      </div>`;
  }

  const actionBtnHTML = hasValidDl
      ? `<button type="button" class="btn btn-primary" data-dl-item-id="${item.id}" onclick="event.stopPropagation(); window.handleDownloadById('${item.id}', event)" style="flex:1;">${dlIconSVG} <span>${textDl}</span></button>`
      : `<button type="button" class="btn btn-secondary" disabled style="flex:1; opacity:0.55; cursor:not-allowed;"><span>File tidak tersedia</span></button>`;

  return `
  <div class="card-vertical" data-item-id="${item.id}" data-card-id="${item.id}">
    <div class="card-img-wrapper skeleton"><img src="${item.url_img}" alt="" class="card-img lazy-img" loading="lazy" decoding="async" onload="this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER; this.classList.add('loaded'); this.parentElement.classList.remove('skeleton')"></div>
    <div class="card-body">
      <h3 class="font-bold text-main" style="margin-bottom:4px;">${escapeHtml(item.title)}</h3>
      <div class="card-meta-container" style="margin-bottom:8px;">
         <span class="card-meta ${getCategoryBadgeClass(item.category)}">${escapeHtml(item.category)}</span>
         ${item.version ? `<span class="card-meta" style="background:none; border:1px solid var(--border-color); color:var(--text-muted);">${escapeHtml(item.version)}</span>` : ''}
         ${dlCountPillHTML}
         ${autoPubTag}
         ${adminEditBtn}
         ${adminDeleteBtn}
      </div>
      <p class="card-desc">${escapeHtml(item.desc_id || item.desc || '')}</p>
      ${creatorChipHtml}
      <div class="flex" style="gap:10px; margin-top:12px;">
          ${actionBtnHTML}
          ${likeBtnHTML}
      </div>
    </div>
  </div>`;
}

let cachedFilteredItems = [];

let ownStatsUid = '', ownStatsBusy = false;
// Item orang lain yang diikuti pengguna ini sebagai kolaborator, sebagai [id, data]
async function fetchCollabItems(uid) {
  const found = new Map();
  await Promise.all(COLLAB_SLOTS.map(async (slot) => {
      const snap = await withTimeout(get(query(ref(db, 'items_public'), orderByChild(`${slot}/uid`), equalTo(uid))), 10000);
      snap.forEach(c => { const v = c.val(); if (v.uid !== uid && v[slot]?.status === 'accepted') found.set(c.key, v); });
  }));
  return [...found];
}

async function loadOwnItems(uid) {
  if (ownStatsBusy) return;
  ownStatsBusy = true;
  try {
      const snap = await withTimeout(get(query(ref(db, 'items_public'), orderByChild('uid'), equalTo(uid))), 10000);
      snap.forEach(c => { const item = normalizeDynamicItem(c.key, c.val()); if (item) dynamicItemsMap.set(item.id, item); });
      (await fetchCollabItems(uid).catch(() => [])).forEach(([key, val]) => { const item = normalizeDynamicItem(key, val); if (item) dynamicItemsMap.set(item.id, item); });
      ownStatsUid = uid;
      syncGlobalArraysFromDynamicMap(true);
      updateMyProfileStats();
      window.loadMyContent();
  } catch (err) { console.warn('[own items]', err); }
  finally { ownStatsBusy = false; }
}

function updateMyProfileStats() {
  if (!currentUser) return;
  if (ownStatsUid !== currentUser.uid) {
      loadOwnItems(currentUser.uid);
      if (!globalAllItems.some(it => it.uid === currentUser.uid)) return; // jangan tampilkan 0 sebelum data datang
  }
  let totalMyUploads = 0;
  let totalMyDownloads = 0;
  globalAllItems.forEach(it => {
      if (it.uid !== currentUser.uid && collabList(it).some(c => c.uid === currentUser.uid)) totalMyUploads++;
      if (it.uid === currentUser.uid) {
          totalMyUploads++;
          const catLow = String(it.category || '').toLowerCase();
          if (catLow !== 'server' && catLow !== 'artikel') {
              totalMyDownloads += Math.max(0, Math.floor(Number(it.downloadCount) || 0));
          }
      }
  });
  const statUpEl = document.getElementById('stat-upload');
  const statDlEl = document.getElementById('stat-download');
  if (statUpEl) statUpEl.innerText = String(totalMyUploads);
  if (statDlEl) statDlEl.innerText = formatCompactCount(totalMyDownloads);
  const contentList = document.getElementById('my-content-list');
  if (contentList && totalMyUploads > 0 && !contentList.querySelector('button') && contentList.dataset.reloaded !== String(totalMyUploads)) {
      contentList.dataset.reloaded = String(totalMyUploads);
      window.loadMyContent();
  }
}

window.loadMoreCatalogItems = async () => {
  const container = document.getElementById('public-items-container');
  if (!container) return;
  const prevLimit = renderedItemLimit;
  renderedItemLimit += ITEMS_PER_PAGE;
  cachedFilteredItems = getVisibleItems(currentCategoryFilter || 'Semua', currentSearchQuery);
  if (cachedFilteredItems.length < renderedItemLimit && hasMoreServerItems && !currentSearchQuery) {
    await fetchNextCatalogPageFromServer();
    cachedFilteredItems = getVisibleItems(currentCategoryFilter || 'Semua', currentSearchQuery);
  }
  const nextBatch = cachedFilteredItems.slice(prevLimit, renderedItemLimit);
  if (nextBatch.length === 0) {
    document.getElementById('catalog-load-more-sentinel')?.remove();
    return;
  }

  const isSemua = currentCategoryFilter === 'Semua';
  const dlIconSVG = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
  const textDl = currentLang === 'id' ? 'Unduh' : 'Download';

  const sentinel = document.getElementById('catalog-load-more-sentinel');
  if (sentinel) {
    const sBtn = sentinel.querySelector('button');
    if (sBtn) setButtonLoading(sBtn, true, currentLang === 'id' ? 'Memuat lebih banyak...' : 'Loading more...');
    sentinel.remove();
  }

  let appendHtml = '';
  nextBatch.forEach(item => {
      appendHtml += buildCatalogCardHTML(item, isSemua, dlIconSVG, textDl);
  });
  container.insertAdjacentHTML('beforeend', appendHtml);
  attachLoadMoreSentinel(container);
  DownloadManager.syncAllVisibleButtons();
};

function attachLoadMoreSentinel(container) {
  if (catalogLoadMoreObserver) {
      catalogLoadMoreObserver.disconnect();
      catalogLoadMoreObserver = null;
  }
  const canFetchMoreServer = hasMoreServerItems && !currentSearchQuery && String(currentCategoryFilter || 'Semua').toLowerCase() === 'semua';
  if (renderedItemLimit >= cachedFilteredItems.length && !canFetchMoreServer) return;
  const remaining = Math.max(0, cachedFilteredItems.length - renderedItemLimit);
  const wrap = document.createElement('div');
  wrap.id = 'catalog-load-more-sentinel';
  wrap.className = 'catalog-load-more-wrap';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '10px';
  wrap.innerHTML = `
    <div class="catalog-tail-skeletons" aria-hidden="true">
      <div class="skeleton-catalog-card"><div class="skeleton-catalog-thumb skeleton"></div><div class="skeleton-catalog-lines"><div class="skeleton-catalog-line skeleton" style="width:68%;"></div><div class="skeleton-catalog-line skeleton" style="width:40%;"></div></div></div>
      <div class="skeleton-catalog-card"><div class="skeleton-catalog-thumb skeleton"></div><div class="skeleton-catalog-lines"><div class="skeleton-catalog-line skeleton" style="width:58%;"></div><div class="skeleton-catalog-line skeleton" style="width:36%;"></div></div></div>
    </div>
    <button type="button" class="btn btn-secondary catalog-load-more-btn" onclick="window.loadMoreCatalogItems()">${remaining > 0 ? t(`Muat Lebih Banyak (${remaining})`, `Load More (${remaining})`) : t('Muat Lebih Banyak', 'Load More')}</button>`;
  container.appendChild(wrap);

  if (typeof IntersectionObserver !== 'undefined') {
      catalogLoadMoreObserver = new IntersectionObserver((entries) => {
          if (entries.some(e => e.isIntersecting)) {
              window.loadMoreCatalogItems();
          }
      }, { rootMargin: '1400px 0px' });
      catalogLoadMoreObserver.observe(wrap);
  }
}

function renderItemsToUI(forceFullRender = false) {
  const container = document.getElementById('public-items-container');
  if (!container) return;

  updateMyProfileStats();

  if ((currentCategoryFilter || '').toLowerCase() === 'artikel') {
    lastCatalogStructureSig = 'artikel:' + currentSearchQuery + ':' + dynamicArticlesList.length + ':' + (isAdmin && adminModeActive);
    container.classList.remove('grid-mode', 'all-grid-mode', 'server-grid-mode');
    container.innerHTML = '';
    renderArticlesTab(container);
    return;
  }

  container.classList.remove('articles-grid-layout');
  const activeCat = currentCategoryFilter || 'Semua';
  const isSemua = activeCat.toLowerCase() === 'semua';
  const isServerTab = activeCat.toLowerCase() === 'server';
  const displayItems = getVisibleItems(activeCat, currentSearchQuery);

  container.classList.toggle('all-grid-mode', isSemua);
  container.classList.toggle('server-grid-mode', isServerTab);
  container.classList.toggle('grid-mode', !isSemua && !isServerTab);

  // Cek apakah struktur daftar sama persis (misal hanya update vote/star realtime) -> hindari re-render penuh!
  const structSig = [
      currentCategoryFilter,
      currentSearchQuery,
      currentLang,
      isAdmin && adminModeActive ? '1' : '0',
      displayItems.map(i => `${i.id}:${collabSig(i)}:${i.title}:${i.category}:${i.version || ''}:${i.url_img}:${i.url_file}`).join('|')
  ].join('::');

  if (!forceFullRender && structSig === lastCatalogStructureSig && container.children.length > 0) {
      cachedFilteredItems = displayItems;
      patchAllVisibleStarCounts();
      return;
  }
  lastCatalogStructureSig = structSig;
  cachedFilteredItems = displayItems;

  if (displayItems.length === 0) {
      container.innerHTML = `<p style="grid-column:1/-1; text-align:center; color: var(--text-muted); padding:28px;" data-i18n="no_content">${currentLang === 'id' ? 'Tidak ditemukan.' : 'No items found.'}</p>`;
      return;
  }

  const dlIconSVG = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
  const textDl = currentLang === 'id' ? 'Unduh' : 'Download';

  const visibleSlice = displayItems.slice(0, renderedItemLimit);
  let htmlBuf = '';
  visibleSlice.forEach(item => {
      htmlBuf += buildCatalogCardHTML(item, isSemua, dlIconSVG, textDl);
  });

  container.innerHTML = htmlBuf;
  attachLoadMoreSentinel(container);
  window.applyTranslation();
  DownloadManager.syncAllVisibleButtons();
}

let cropperInstance = null;
function formatFileSizeMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function dataUrlToBlob(dataUrl) {
  const parts = dataUrl.split(',');
  const mimeMatch = parts[0].match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const raw = atob(parts[1]);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

// Lazy-load Cropper.js hanya saat pengguna memotong banner Server (menghemat load awal)
let cropperLoadPromise = null;
function ensureCropperLoaded() {
  if (typeof window.Cropper !== 'undefined') return Promise.resolve(true);
  if (cropperLoadPromise) return cropperLoadPromise;
  cropperLoadPromise = new Promise((resolve, reject) => {
    const tid = setTimeout(() => reject(new Error('Timeout memuat Cropper.js')), 12000);
    if (!document.getElementById('stecy-cropper-css')) {
      const link = document.createElement('link');
      link.id = 'stecy-cropper-css';
      link.rel = 'stylesheet';
      link.href = 'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.5.13/cropper.min.css';
      document.head.appendChild(link);
    }
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.5.13/cropper.min.js';
    script.async = true;
    script.onload = () => { clearTimeout(tid); resolve(true); };
    script.onerror = () => { clearTimeout(tid); cropperLoadPromise = null; reject(new Error('Gagal memuat Cropper.js')); };
    document.head.appendChild(script);
  });
  return cropperLoadPromise;
}

function yieldToMainThread() {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => resolve(), { timeout: 90 });
    } else {
      requestAnimationFrame(() => resolve());
    }
  });
}

function isFileReadPermissionError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    name === 'NotReadableError' ||
    name === 'NotFoundError' ||
    name === 'SecurityError' ||
    msg.includes('could not be read') ||
    msg.includes('permission problems') ||
    msg.includes('notreadableerror')
  );
}

function getFriendlyUploadError(err) {
  if (err && err.name === 'AbortError') {
    return t('Upload dibatalkan.', 'Upload cancelled.');
  }
  if (isFileReadPermissionError(err)) {
    return t(
      'File tidak bisa dibaca. Pilih ulang file dari penyimpanan perangkat (hindari memilih langsung dari Drive/cloud).',
      'File could not be read. Please re-select the file from device storage (avoid picking directly from Drive/cloud).'
    );
  }
  const rawMsg = String(err?.message || '').trim();
  if (!rawMsg) return t('Gagal mengunggah. Periksa koneksi lalu coba lagi.', 'Upload failed. Check your connection and try again.');
  if (rawMsg.toLowerCase().includes('network') || rawMsg.toLowerCase().includes('failed to fetch')) {
    return t('Koneksi terputus saat mengirim. Silakan coba lagi.', 'Connection lost while uploading. Please try again.');
  }
  return rawMsg;
}

// Salin isi file segera ke memori (ArrayBuffer + Blob salinan) saat dipilih/di-drop agar kebal NotReadableError
function guessFileType(file) {
  if (file && file.type) return file.type;
  const ext = String(file?.name || '').split('.').pop().toLowerCase();
  return { gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm' }[ext] || '';
}

async function readFileIntoMemoryCopy(file, onPct) {
  if (!file) throw new Error(t('File kosong.', 'Empty file.'));
  if (typeof onPct === 'function') onPct(15);
  try {
    let buffer;
    if (typeof file.arrayBuffer === 'function') {
      buffer = await file.arrayBuffer();
    } else {
      buffer = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onprogress = (ev) => {
          if (ev.lengthComputable && typeof onPct === 'function') {
            onPct(Math.min(95, Math.max(15, Math.round((ev.loaded / ev.total) * 100))));
          }
        };
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error || new DOMException('NotReadableError', 'NotReadableError'));
        r.onabort = () => reject(new DOMException('AbortError', 'AbortError'));
        r.readAsArrayBuffer(file);
      });
    }
    if (!buffer || buffer.byteLength === 0) {
      throw new Error(t('File kosong (0 byte).', 'Empty file (0 bytes).'));
    }
    const copyBytes = new Uint8Array(buffer.slice(0));
    const clonedBlob = new Blob([copyBytes], { type: guessFileType(file) || 'application/octet-stream' });
    clonedBlob._origName = file.name || 'file.bin';
    if (typeof onPct === 'function') onPct(100);
    return {
      blob: clonedBlob,
      name: file.name || 'file.bin',
      type: guessFileType(file) || 'application/octet-stream',
      size: copyBytes.byteLength
    };
  } catch (err) {
    throw err;
  }
}

function blobToDataUrlAsync(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error || new Error('Gagal membaca blob'));
    r.readAsDataURL(blob);
  });
}

// Kompresi gambar non-blocking via createImageBitmap + yield (maks 1280px, kualitas 0.8)
async function compressImageForFreeTier(fileOrBlob, maxDim = 1280, quality = 0.8) {
  try {
    if (!fileOrBlob || !fileOrBlob.type || !fileOrBlob.type.startsWith('image/') || fileOrBlob.type === 'image/gif') {
      return fileOrBlob;
    }
    await yieldToMainThread();
    let srcWidth = 0;
    let srcHeight = 0;
    let drawable = null;
    let cleanupBitmap = null;

    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(fileOrBlob);
        srcWidth = bmp.width;
        srcHeight = bmp.height;
        drawable = bmp;
        cleanupBitmap = () => { try { bmp.close(); } catch {} };
      } catch {}
    }

    if (!drawable) {
      const objUrl = URL.createObjectURL(fileOrBlob);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Image decode failed'));
          el.src = objUrl;
        });
        srcWidth = img.naturalWidth || img.width;
        srcHeight = img.naturalHeight || img.height;
        drawable = img;
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }

    await yieldToMainThread();
    let w = srcWidth;
    let h = srcHeight;
    if (w > maxDim || h > maxDim) {
      if (w > h) {
        h = Math.max(1, Math.round((h * maxDim) / w));
        w = maxDim;
      } else {
        w = Math.max(1, Math.round((w * maxDim) / h));
        h = maxDim;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(drawable, 0, 0, w, h);
    if (cleanupBitmap) cleanupBitmap();

    await yieldToMainThread();
    const compressed = await new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b || fileOrBlob), 'image/jpeg', quality);
    });
    if (compressed) {
      compressed._origName = fileOrBlob._origName || fileOrBlob.name || 'preview.jpg';
    }
    return compressed || fileOrBlob;
  } catch {
    return fileOrBlob;
  }
}

// Upload permanen dengan retry otomatis (maks 3x) + dukungan AbortSignal (tombol Batal)
async function uploadBinaryToFirebaseStorage(fileOrBlob, folder, originalName, onProgressPct, abortSignal = null) {
  const safeName = (originalName || 'file.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  let targetBlob = fileOrBlob;
  if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (folder === 'previews' && targetBlob && targetBlob.type && targetBlob.type.startsWith('image/')) {
    targetBlob = await compressImageForFreeTier(targetBlob, 1080, 0.75);
    if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (targetBlob.size <= 750 * 1024) {
      if (typeof onProgressPct === 'function') onProgressPct(75);
      const previewDataUrl = await blobToDataUrlAsync(targetBlob);
      if (typeof onProgressPct === 'function') onProgressPct(100);
      return previewDataUrl;
    }
  }

  if (typeof onProgressPct === 'function') onProgressPct(20);

  // Jalur 1: Endpoint /api/upload yang sudah ada (Catbox permanen, file <= 4MB) dengan retry otomatis 3x
  if (false) { // jalur /api/upload tidak tersedia di Cloudflare Workers
    const b64Payload = await blobToDataUrlAsync(targetBlob);
    const retryDelays = [700, 1500, 2800];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        if (typeof onProgressPct === 'function') onProgressPct(40 + attempt * 12);
        const proxyRes = await fetch('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: safeName, dataUrl: b64Payload }),
          signal: abortSignal || undefined
        });
        if (proxyRes.ok) {
          const pJson = await proxyRes.json();
          if (pJson && pJson.url && pJson.url.startsWith('https://') && !isTempHostUrl(pJson.url)) {
            if (typeof onProgressPct === 'function') onProgressPct(100);
            return pJson.url;
          }
        }
      } catch (apiErr) {
        if (apiErr && apiErr.name === 'AbortError') throw apiErr;
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, retryDelays[attempt]));
        }
      }
    }
  }

  // Jalur 2: Fallback Data URL permanen (disimpan terpisah di items_files/{id}, sampai 5MB)
  const maxInlineBytes = (folder === 'previews'
    ? (uploadLimitsConfig.maxServerBannerMB || 8)
    : Math.min(uploadLimitsConfig.maxFileMB || 5, 5)) * 1024 * 1024;
  if (targetBlob.size <= maxInlineBytes) {
    if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (typeof onProgressPct === 'function') onProgressPct(88);
    const inlineDataUrl = await blobToDataUrlAsync(targetBlob);
    if (typeof onProgressPct === 'function') onProgressPct(100);
    return inlineDataUrl;
  }

  throw new Error(t('Terlalu besar, gunakan link download.', 'File is too large, please use a download link.'));
}

// ==========================================================
// HALF-SCREEN FILE PICKER OVERLAY & FORM STATE PERSISTENCE
// ==========================================================
function saveAddFormDraft() {
  if (typeof sharedFormMode !== 'undefined' && sharedFormMode === 'bulk') {
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('text');
    return;
  }
  try {
    const catWrap = document.getElementById('selected-category-text-wrap')?.querySelector('span');
    const draft = {
      cat: catWrap ? catWrap.innerText.trim() : 'Mod',
      title: document.getElementById('add-title')?.value || '',
      srvName: document.getElementById('add-server-name')?.value || '',
      srvIp: document.getElementById('add-server-ip')?.value || '',
      srvPort: document.getElementById('add-server-port')?.value || '19132',
      ver: document.getElementById('selected-version-text')?.innerText || '0.15.10',
      desc: document.getElementById('add-desc')?.value || '',
      imgUrl: document.getElementById('add-img')?.value || '',
      fileUrl: document.getElementById('add-file')?.value || '',
      _savedAt: Date.now()
    };
    sessionStorage.setItem('stecy_upload_draft', JSON.stringify(draft));
  } catch (e) {}
}

function restoreAddFormDraft() {
  try {
    const raw = sessionStorage.getItem('stecy_upload_draft');
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d.title && document.getElementById('add-title')) document.getElementById('add-title').value = d.title;
    if (d.srvName && document.getElementById('add-server-name')) document.getElementById('add-server-name').value = d.srvName;
    if (d.srvIp && document.getElementById('add-server-ip')) document.getElementById('add-server-ip').value = d.srvIp;
    if (d.srvPort && document.getElementById('add-server-port')) document.getElementById('add-server-port').value = d.srvPort;
    if (d.ver && document.getElementById('selected-version-text')) document.getElementById('selected-version-text').innerText = d.ver;
    if (d.desc && document.getElementById('add-desc')) document.getElementById('add-desc').value = d.desc;
    if (d.imgUrl && document.getElementById('add-img')) document.getElementById('add-img').value = d.imgUrl;
    if (d.fileUrl && document.getElementById('add-file')) document.getElementById('add-file').value = d.fileUrl;
  } catch (e) {}
}

['add-title', 'add-server-name', 'add-server-short-desc', 'add-server-ip', 'add-server-port', 'add-desc', 'add-img', 'add-file'].forEach(fid => {
  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === fid) saveAddFormDraft();
  });
});

function formatBytesCompact(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function estimateDataUrlBytes(dataUrl) {
  if (typeof dataUrl !== 'string') return 0;
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const b64 = dataUrl.slice(comma + 1);
  return Math.round((b64.length * 3) / 4);
}

// Ringkasan lampiran untuk field Data URL / Blob di modal Edit Item (tidak tampilkan string base64 mentah)
window.syncEditMediaFieldDisplay = (kind) => {
  const isImg = kind === 'img';
  const inputEl = document.getElementById(isImg ? 'edit-img-url' : 'edit-file-url');
  const urlRow = document.getElementById(isImg ? 'edit-img-url-row' : 'edit-file-url-row');
  const card = document.getElementById(isImg ? 'edit-img-attachment-card' : 'edit-file-attachment-card');
  const infoEl = document.getElementById(isImg ? 'edit-img-attachment-info' : 'edit-file-attachment-info');
  if (!inputEl || !urlRow || !card || !infoEl) return;

  const val = (inputEl.value || '').trim();
  const isData = val.startsWith('data:') && val.includes(';base64,');
  const isBlob = isStoredFileRefUrl(val);

  if (isData || isBlob) {
    urlRow.classList.add('hidden');
    card.classList.remove('hidden');
    const sizeText = isData ? formatBytesCompact(estimateDataUrlBytes(val)) : (currentLang === 'id' ? 'tersimpan aman' : 'stored safely');
    if (isImg) {
      const thumb = document.getElementById('edit-img-attachment-thumb');
      if (thumb) {
        thumb.src = isData ? val : window.BROKEN_IMG_PLACEHOLDER;
        thumb.style.display = 'block';
      }
      infoEl.textContent = currentLang === 'id'
        ? `Gambar terlampir (${sizeText})`
        : `Image attached (${sizeText})`;
    } else {
      const fname = (document.getElementById('edit-file-name')?.value || '').trim() || (currentLang === 'id' ? 'file_terlampir' : 'attached_file');
      infoEl.textContent = currentLang === 'id'
        ? `File terlampir: ${fname}, ${sizeText}`
        : `File attached: ${fname}, ${sizeText}`;
    }
  } else {
    urlRow.classList.remove('hidden');
    card.classList.add('hidden');
  }
};

window.clearEditAttachment = (kind) => {
  const isImg = kind === 'img';
  const inputEl = document.getElementById(isImg ? 'edit-img-url' : 'edit-file-url');
  if (inputEl) inputEl.value = '';
  window.syncEditMediaFieldDisplay(kind);
  if (inputEl) inputEl.focus();
};

// Ringkasan lampiran untuk form Upload (#screen-add)
window.syncAddMediaFieldDisplay = (kind) => {
  const isImg = kind === 'img';
  const inputEl = document.getElementById(isImg ? 'add-img' : 'add-file');
  const urlRow = document.getElementById(isImg ? 'add-img-url-row' : 'add-file-url-row');
  const card = document.getElementById(isImg ? 'add-img-attachment-card' : 'add-file-attachment-card');
  const infoEl = document.getElementById(isImg ? 'add-img-attachment-info' : 'add-file-attachment-info');
  if (!inputEl || !urlRow || !card || !infoEl) return;

  const localObj = isImg ? localImageFileObj : localDocFileObj;
  const val = (inputEl.value || '').trim();
  const isData = val.startsWith('data:') && val.includes(';base64,');

  if (localObj || isData) {
    urlRow.classList.add('hidden');
    card.classList.remove('hidden');
    const sizeText = localObj ? formatBytesCompact(localObj.size || 0) : formatBytesCompact(estimateDataUrlBytes(val));
    if (isImg) {
      const thumb = document.getElementById('add-img-attachment-thumb');
      if (thumb) {
        if (localImageBase64) {
          thumb.src = localImageBase64;
        } else if (isData) {
          thumb.src = val;
        } else if (localObj && localObj.type && localObj.type.startsWith('image/')) {
          try {
            const objUrl = URL.createObjectURL(localObj);
            thumb.src = objUrl;
            thumb.onload = () => { try { URL.revokeObjectURL(objUrl); } catch {} };
          } catch { thumb.src = window.BROKEN_IMG_PLACEHOLDER; }
        } else {
          thumb.src = window.BROKEN_IMG_PLACEHOLDER;
        }
      }
      const imgName = (localObj && localObj.name) ? localObj.name : (currentLang === 'id' ? 'Gambar' : 'Image');
      infoEl.textContent = currentLang === 'id'
        ? `Gambar terlampir: ${imgName} (${sizeText})`
        : `Image attached: ${imgName} (${sizeText})`;
    } else {
      const fname = (localObj && localObj.name) ? localObj.name : (document.getElementById('add-file-name-value')?.value || 'file');
      infoEl.textContent = currentLang === 'id'
        ? `File terlampir: ${fname}, ${sizeText}`
        : `File attached: ${fname}, ${sizeText}`;
    }
  } else {
    urlRow.classList.remove('hidden');
    card.classList.add('hidden');
  }
};

window.clearAddAttachment = (kind) => {
  if (kind === 'img') {
    localImageBase64 = null;
    localImageFileObj = null;
    const el = document.getElementById('add-img'); if (el) el.value = '';
    const st = document.getElementById('img-status'); if (st) st.innerText = '';
    window.syncAddMediaFieldDisplay('img');
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('img');
    if (el) el.focus();
  } else {
    localFileBase64 = null;
    localDocFileObj = null;
    const el = document.getElementById('add-file'); if (el) el.value = '';
    const st = document.getElementById('file-status'); if (st) st.innerText = '';
    window.syncAddMediaFieldDisplay('file');
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('file');
    if (el) el.focus();
  }
};

// Pemicu langsung input file asli dari klik user; overlay pemilih file hanya cadangan bila diblokir
window.triggerDirectFilePick = (mode, triggerBtn = null) => {
  activeHalfPickerMode = mode;
  const inputMap = {
    upload_img: 'file-img',
    upload_file: 'file-doc',
    edit_img: 'edit-file-img',
    edit_file: 'edit-file-doc'
  };
  const inputEl = document.getElementById(inputMap[mode]);
  if (!inputEl) {
    window.openHalfFilePicker(mode, triggerBtn);
    return;
  }
  try {
    inputEl.value = '';
    inputEl.click();
  } catch (err) {
    console.warn('[DirectFilePick fallback]', err);
    window.openHalfFilePicker(mode, triggerBtn);
  }
};

window.openHalfFilePicker = (mode, triggerEl = null) => {
  saveAddFormDraft();
  activeHalfPickerMode = mode;
  window.applyTranslation();
  pushFocusTrigger(triggerEl);
  const overlay = document.getElementById('file-picker-sheet-overlay');
  const titleEl = document.getElementById('half-picker-title');
  const ruleEl = document.getElementById('half-picker-rule');
  const selNameEl = document.getElementById('half-picker-selected-name');

  const currentCat = (mode === 'edit_img' || mode === 'edit_file')
    ? (document.getElementById('edit-item-category')?.value || 'Mod')
    : (document.getElementById('selected-category-text-wrap')?.querySelector('span')?.innerText.trim() || 'Mod');

  if (mode === 'upload_img' || mode === 'edit_img') {
    const isSrv = currentCat === 'Server';
    if (titleEl) titleEl.innerText = isSrv
      ? (currentLang === 'id' ? 'Pilih Banner Server' : 'Choose Server Banner')
      : (currentLang === 'id' ? 'Pilih Gambar Preview' : 'Choose Preview Image');
    if (ruleEl) ruleEl.innerText = isSrv
      ? 'Maksimal 8MB (JPG, PNG, WEBP, GIF, MP4).'
      : 'Maksimal 5MB (JPG, PNG, WEBP).';
  } else {
    const maxMB = currentCat === 'MCPE and Craftman' ? 90 : 5;
    if (titleEl) titleEl.innerText = currentLang === 'id' ? 'Pilih File Download / Mod' : 'Choose Download File / Mod';
    if (ruleEl) ruleEl.innerText = currentCat === 'MCPE and Craftman'
      ? 'Untuk file .apk (>4MB) gunakan URL hosting permanen (MediaFire / Google Drive / Catbox).'
      : `Maksimal ${maxMB}MB. Atau tempel link URL langsung.`;
  }
  if (selNameEl) selNameEl.innerText = currentLang === 'id'
    ? 'Data form Anda tetap tersimpan aman di latar belakang'
    : 'Your form data stays safely preserved';
  if (overlay) {
    overlay.classList.add('active');
    ScrollLock.lock('file-picker');
    syncUnderlayInertState();
    focusTopContainer(overlay);
  }
};

window.closeHalfFilePicker = () => {
  document.getElementById('file-picker-sheet-overlay')?.classList.remove('active');
  ScrollLock.unlock('file-picker');
  syncUnderlayInertState();
  popAndRestoreFocus();
};

window.triggerNativeHalfPickerInput = () => {
  const mode = activeHalfPickerMode;
  window.closeHalfFilePicker();
  if (mode === 'upload_img') document.getElementById('file-img')?.click();
  else if (mode === 'upload_file') document.getElementById('file-doc')?.click();
  else if (mode === 'edit_img') document.getElementById('edit-file-img')?.click();
  else if (mode === 'edit_file') document.getElementById('edit-file-doc')?.click();
};

let localImageSeq = 0;
let lastFailedImageFile = null;
let lastFailedDocFile = null;

window.handleUploadDragOver = (e, zoneEl) => {
  e.preventDefault();
  e.stopPropagation();
  if (zoneEl) {
    zoneEl.classList.add('is-drag-over');
  }
};

window.handleUploadDragLeave = (e, zoneEl) => {
  e.preventDefault();
  e.stopPropagation();
  if (zoneEl && (!e.relatedTarget || !zoneEl.contains(e.relatedTarget))) {
    zoneEl.classList.remove('is-drag-over');
  }
};

window.handleDirectUploadDrop = (e, kind, zoneEl) => {
  e.preventDefault();
  e.stopPropagation();
  if (zoneEl) zoneEl.classList.remove('is-drag-over');
  try {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    const fakeEvent = { target: { files: [file], value: '' } };
    if (kind === 'img') window.handleLocalImage(fakeEvent);
    else if (kind === 'file') window.handleLocalFile(fakeEvent);
  } finally {
    ScrollLock.clearAllDragStates();
    ScrollLock.syncWithDOM();
  }
};

window.switchUploadToUrlInput = (target = 'add') => {
  if (target === 'edit') {
    window.clearEditAttachment('file');
    document.getElementById('edit-file-url')?.focus();
  } else {
    window.clearAddAttachment('file');
    document.getElementById('file-use-url-btn')?.classList.add('hidden');
    document.getElementById('add-file')?.focus();
  }
};

window.retryLastUploadMedia = (kind) => {
  if (kind === 'img') {
    document.getElementById('img-retry-btn')?.classList.add('hidden');
    document.getElementById('img-repick-btn')?.classList.add('hidden');
    if (localImageFileObj) {
      window.submitItem();
    } else if (lastFailedImageFile) {
      window.handleLocalImage({ target: { files: [lastFailedImageFile], value: '' } });
    } else {
      window.triggerDirectFilePick('upload_img');
    }
  } else {
    document.getElementById('file-retry-btn')?.classList.add('hidden');
    document.getElementById('file-repick-btn')?.classList.add('hidden');
    if (localDocFileObj) {
      window.submitItem();
    } else if (lastFailedDocFile) {
      window.handleLocalFile({ target: { files: [lastFailedDocFile], value: '' } });
    } else {
      window.triggerDirectFilePick('upload_file');
    }
  }
};

window.handleHalfPickerDrop = (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.currentTarget) {
    e.currentTarget.classList.remove('is-drag-over');
    e.currentTarget.style.borderColor = '';
  }
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  const mode = activeHalfPickerMode;
  try {
    window.closeHalfFilePicker();
    if (!file) return;
    const fakeEvent = { target: { files: [file], value: '' } };
    if (mode === 'upload_img') window.handleLocalImage(fakeEvent);
    else if (mode === 'upload_file') window.handleLocalFile(fakeEvent);
    else if (mode === 'edit_img') window.handleEditFileSelect(fakeEvent, 'img');
    else if (mode === 'edit_file') window.handleEditFileSelect(fakeEvent, 'file');
  } finally {
    ScrollLock.clearAllDragStates();
    ScrollLock.unlock('file-picker');
    setTimeout(() => ScrollLock.syncWithDOM(), 50);
  }
};

window.handleLocalImage = async (e) => {
  const file = e && e.target && e.target.files && e.target.files[0];
  if (e && e.target && 'value' in e.target) {
    try { e.target.value = ''; } catch {}
  }
  if (!file) {
    ScrollLock.syncWithDOM();
    return;
  }

  const seq = ++localImageSeq;
  const retryBtn = document.getElementById('img-retry-btn');
  const repickBtn = document.getElementById('img-repick-btn');
  if (retryBtn) retryBtn.classList.add('hidden');
  if (repickBtn) repickBtn.classList.add('hidden');
  lastFailedImageFile = null;

  isReadingLocalImage = false;
  localImageBase64 = null;
  localImageFileObj = null;

  saveAddFormDraft();
  const currentCatWrap = document.getElementById('selected-category-text-wrap')?.querySelector('span');
  const currentCat = currentCatWrap ? currentCatWrap.innerText.trim() : 'Mod';
  const isServer = currentCat === 'Server';
  const maxSizeMB = isServer ? (uploadLimitsConfig.maxServerBannerMB || 8) : (uploadLimitsConfig.maxImageMB || 5);

  const fileType = guessFileType(file);
  const isAllowedType = isServer
    ? (fileType.startsWith('image/') || fileType === 'video/mp4' || fileType === 'video/webm')
    : fileType.startsWith('image/');

  const statEl = document.getElementById('img-status');
  const progWrap = document.getElementById('img-progress-wrap');
  const progBar = document.getElementById('img-progress-bar');

  if (!isAllowedType) {
    const msg = t('Format gambar tidak didukung. Pilih file JPG, PNG, atau WEBP.', 'Unsupported image format. Choose JPG, PNG, or WEBP.');
    if (statEl) { statEl.style.color = 'var(--danger)'; statEl.innerText = msg; }
    window.showModalAlert(msg);
    ScrollLock.syncWithDOM();
    return;
  }

  if (file.size > maxSizeMB * 1024 * 1024) {
    const msg = t(`Terlalu besar (maks ${maxSizeMB}MB), gunakan link gambar.`, `Too large (max ${maxSizeMB}MB), use an image URL.`);
    if (statEl) { statEl.style.color = 'var(--danger)'; statEl.innerText = msg; }
    window.showModalAlert(msg);
    ScrollLock.syncWithDOM();
    return;
  }
  if (typeof sharedFormMode !== 'undefined' && sharedFormMode === 'bulk' && typeof checkBulkDraftBudgetForNewBlob === 'function') {
    const okBudget = checkBulkDraftBudgetForNewBlob(file.size, 'img');
    if (!okBudget) {
      ScrollLock.syncWithDOM();
      return;
    }
  }

  // SEGERA salin byte file ke memori (kebal NotReadableError saat pindah tab atau pilih dari cloud)
  isReadingLocalImage = true;
  if (progWrap) progWrap.style.display = 'block';
  if (progBar) progBar.style.width = '20%';
  if (statEl) { statEl.style.color = 'var(--primary)'; statEl.innerText = t('Membaca file gambar...', 'Reading image file...'); }

  try {
    const memCopy = await readFileIntoMemoryCopy(file, (p) => {
      if (seq === localImageSeq && progBar) progBar.style.width = `${p}%`;
    });
    if (seq !== localImageSeq) return;

    const clonedBlob = memCopy.blob;
    clonedBlob.name = memCopy.name;
    localImageFileObj = clonedBlob;

    if (isServer && !(memCopy.type === 'image/gif' || memCopy.type.startsWith('video/'))) {
      try {
        const previewDataUrl = await blobToDataUrlAsync(clonedBlob);
        if (seq !== localImageSeq) return;
        await ensureCropperLoaded();
        if (seq !== localImageSeq) return;
        const cImg = document.getElementById('cropper-image');
        if (cImg) cImg.src = previewDataUrl;
        window.openDialog('dialog-cropper');
        if (cropperInstance) { try { cropperInstance.destroy(); } catch {} cropperInstance = null; }
        if (cImg && typeof window.Cropper !== 'undefined') {
          cropperInstance = new window.Cropper(cImg, { aspectRatio: 468 / 60, viewMode: 1, background: false, zoomable: true });
        }
      } catch {}
    }

    if (statEl) {
      statEl.style.color = 'var(--success)';
      statEl.innerText = t(`Siap diupload: ${memCopy.name} (${formatFileSizeMB(memCopy.size)})`, `Ready to upload: ${memCopy.name} (${formatFileSizeMB(memCopy.size)})`);
    }
    const imgEl = document.getElementById('add-img');
    if (imgEl) imgEl.value = '';
    window.syncAddMediaFieldDisplay('img');
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('img');
  } catch (err) {
    if (seq !== localImageSeq) return;
    lastFailedImageFile = file;
    const friendly = getFriendlyUploadError(err);
    if (statEl) { statEl.style.color = 'var(--danger)'; statEl.innerText = friendly; }
    if (repickBtn) repickBtn.classList.remove('hidden');
    if (!isFileReadPermissionError(err) && retryBtn) retryBtn.classList.remove('hidden');
    window.showModalAlert(friendly);
  } finally {
    if (seq === localImageSeq) {
      isReadingLocalImage = false;
      setTimeout(() => { if (progWrap) progWrap.style.display = 'none'; }, 180);
      ScrollLock.syncWithDOM();
    }
  }
};

window.confirmCrop = () => {
  try {
    if (!cropperInstance) return;
    const canvas = cropperInstance.getCroppedCanvas({ width: 468, height: 60 });
    localImageBase64 = canvas.toDataURL('image/jpeg', 0.9);
    localImageFileObj = dataUrlToBlob(localImageBase64);
    const statEl = document.getElementById('img-status');
    if (statEl) {
      statEl.style.color = 'var(--success)';
      statEl.innerText = '✓ Banner di-crop & siap diupload (468x60)';
    }
    window.syncAddMediaFieldDisplay('img');
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('img');
  } finally {
    if (cropperInstance) {
      try { cropperInstance.destroy(); } catch {}
      cropperInstance = null;
    }
    window.closeDialog('dialog-cropper');
    ScrollLock.syncWithDOM();
  }
};

window.cancelCrop = () => {
  try {
    if (cropperInstance) {
      try { cropperInstance.destroy(); } catch {}
      cropperInstance = null;
    }
    localImageBase64 = null;
    localImageFileObj = null;
    isReadingLocalImage = false;
    const imgEl = document.getElementById('add-img'); if (imgEl) imgEl.value = '';
    const fileEl = document.getElementById('file-img'); if (fileEl) fileEl.value = '';
    const statEl = document.getElementById('img-status'); if (statEl) statEl.innerText = '';
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('img');
  } finally {
    window.closeDialog('dialog-cropper');
    ScrollLock.syncWithDOM();
  }
};

let localFileSeq = 0;

window.handleLocalFile = async (e) => {
  const file = e && e.target && e.target.files && e.target.files[0];
  if (e && e.target) e.target.value = '';
  if (!file) return;

  if (!file.name.toLowerCase().endsWith('.apk') && !UPLOAD_EXTS.includes(fileExtOf(file.name))) { window.showModalAlert(t(EXT_MESSAGE, 'Rejected. Only .zip, .modpkg or .js files.')); return; }

  const seq = ++localFileSeq;
  const cw = document.getElementById('selected-category-text-wrap')?.querySelector('span');
  const currentCat = cw ? cw.innerText.trim() : 'Mod';
  const isApkFile = file.name.toLowerCase().endsWith('.apk');
  if (isApkFile) { if (event?.target) event.target.value = ''; window.showModalAlert(t('File .apk tidak bisa diunggah. Gunakan link download.', '.apk files cannot be uploaded. Use a download link.')); return; }
  const maxMB = uploadLimitsConfig.maxFileMB || 5;
  const statEl = document.getElementById('file-status');
  const progWrap = document.getElementById('file-progress-wrap');
  const progBar = document.getElementById('file-progress-bar');
  const retryBtn = document.getElementById('file-retry-btn');
  const repickBtn = document.getElementById('file-repick-btn');
  const useUrlBtn = document.getElementById('file-use-url-btn');
  if (retryBtn) retryBtn.classList.add('hidden');
  if (repickBtn) repickBtn.classList.add('hidden');
  if (useUrlBtn) useUrlBtn.classList.add('hidden');

  if (typeof sharedFormMode !== 'undefined' && sharedFormMode === 'bulk' && typeof checkBulkDraftBudgetForNewBlob === 'function') {
    if (!checkBulkDraftBudgetForNewBlob(file.size, 'file')) return;
  }
  if (currentCat === 'MCPE and Craftman' || isApkFile || file.size > maxMB * 1024 * 1024) {
    localFileBase64 = null;
    localDocFileObj = null;
    const msg = t(
      `Terlalu besar (maks ${maxMB}MB / APK), gunakan link download.`,
      `Too large (max ${maxMB}MB / APK), use a download link.`
    );
    if (statEl) { statEl.style.color = 'var(--danger)'; statEl.innerText = msg; }
    if (useUrlBtn) useUrlBtn.classList.remove('hidden');
    window.showModalAlert(msg);
    return;
  }

  saveAddFormDraft();
  localFileBase64 = null;
  localDocFileObj = null;
  isReadingLocalFile = true;
  if (progWrap) progWrap.style.display = 'block';
  if (progBar) progBar.style.width = '20%';
  if (statEl) { statEl.style.color = 'var(--primary)'; statEl.innerText = t('Membaca file...', 'Reading file...'); }

  try {
    // Segera salin isi file ke memori agar kebal NotReadableError
    const memCopy = await readFileIntoMemoryCopy(file, (p) => {
      if (seq === localFileSeq && progBar) progBar.style.width = `${p}%`;
    });
    if (seq !== localFileSeq) return;

    const clonedBlob = memCopy.blob;
    clonedBlob.name = memCopy.name;
    localDocFileObj = clonedBlob;

    if (statEl) {
      statEl.style.color = 'var(--success)';
      statEl.innerText = t(`Siap diupload: ${memCopy.name} (${formatFileSizeMB(memCopy.size)})`, `Ready to upload: ${memCopy.name} (${formatFileSizeMB(memCopy.size)})`);
    }
    const fInfo = extractFileInfoFromUrlOrName(memCopy.name);
    const extV = document.getElementById('add-file-ext-value');
    const nameV = document.getElementById('add-file-name-value');
    const extT = document.getElementById('add-file-ext-text');
    const extH = document.getElementById('add-file-ext-hint');
    if (nameV) nameV.value = memCopy.name;
    if (fInfo.fileExt) {
      if (extV) extV.value = fInfo.fileExt;
      if (extT) { extT.textContent = `.${fInfo.fileExt}`; extT.style.color = 'var(--primary)'; }
      if (extH) extH.textContent = t(`Dari file perangkat: ${memCopy.name}`, `From device file: ${memCopy.name}`);
    }
    const addEl = document.getElementById('add-file');
    if (addEl) addEl.value = '';
    window.syncAddMediaFieldDisplay('file');
    if (typeof onSharedUploadFormMutated === 'function') onSharedUploadFormMutated('file');
  } catch (err) {
    if (seq !== localFileSeq) return;
    lastFailedDocFile = file;
    const friendly = getFriendlyUploadError(err);
    if (statEl) { statEl.style.color = 'var(--danger)'; statEl.innerText = friendly; }
    if (repickBtn) repickBtn.classList.remove('hidden');
    if (!isFileReadPermissionError(err) && retryBtn) retryBtn.classList.remove('hidden');
    window.showModalAlert(friendly);
  } finally {
    if (seq === localFileSeq) {
      isReadingLocalFile = false;
      setTimeout(() => { if (progWrap) progWrap.style.display = 'none'; }, 180);
    }
  }
};

let isUploadInProgress = false;
let lastUploadCompletedAt = 0;
let activeUploadAbortCtrl = null;

function setUploadStageProgress(show, label = '', pct = 0) {
  const box = document.getElementById('upload-stage-box');
  const lbl = document.getElementById('upload-stage-label');
  const pEl = document.getElementById('upload-stage-pct');
  const fill = document.getElementById('upload-stage-fill');
  const cancelBtn = document.getElementById('btn-cancel-upload-item');
  if (box) box.classList.toggle('hidden', !show);
  if (cancelBtn) cancelBtn.classList.toggle('hidden', !show);
  if (lbl && label) lbl.textContent = label;
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (pEl) pEl.textContent = `${clamped}%`;
  if (fill) fill.style.width = `${clamped}%`;
}

window.cancelActiveUpload = () => {
  if (activeUploadAbortCtrl) {
    try { activeUploadAbortCtrl.abort(); } catch {}
  }
};

window.submitItem = async () => {
  if (!currentUser) return;
  if (isUploadInProgress) {
    window.showToast(t('Sedang ada upload yang berjalan. Tunggu sampai selesai.', 'An upload is already in progress. Please wait.'), 'info');
    return;
  }
  const sinceLast = Date.now() - lastUploadCompletedAt;
  if (lastUploadCompletedAt > 0 && sinceLast < 1000) {
    window.showToast(t('Tunggu 1 detik sebelum mengunggah item berikutnya.', 'Please wait 1 second before uploading the next item.'), 'info');
    return;
  }
  const catWrap = document.getElementById('selected-category-text-wrap')?.querySelector('span');
  const cat = catWrap ? catWrap.innerText.trim() : 'Mod';
  if (isReadingLocalImage || isReadingLocalFile) {
    window.showModalAlert(t('File/gambar masih dibaca ke memori, tunggu sebentar.', 'File/image is still being read, please wait.'));
    return;
  }

  if (!categoryOptions.includes(cat)) {
    window.showModalAlert(currentLang==='id'?"Kategori tidak valid. Pilih dari daftar kategori resmi!":"Invalid category. Please choose from the official category list!");
    return;
  }

  const desc_id = sanitizePlainText(document.getElementById('add-desc')?.value || '', 1500);
  const manualImgUrl = (document.getElementById('add-img')?.value || '').trim();
  const manualFileUrl = (document.getElementById('add-file')?.value || '').trim();
  const version = (document.getElementById('selected-version-text')?.innerText || '').trim();
  const countryWrap = document.getElementById('selected-country-text-wrap')?.querySelector('span');
  const country = countryWrap ? countryWrap.innerText.trim() : 'Indonesia';

  if (!version) {
    window.showModalAlert(currentLang==='id'?"Versi MCPE wajib dipilih!":"MCPE version is required!");
    return;
  }

  // Lapisan 1: Tolak hosting sementara sejak di form Upload
  if (!localImageFileObj && manualImgUrl && isTempHostUrl(manualImgUrl)) {
    window.showModalAlert(TEMP_HOST_ERROR_MESSAGE);
    return;
  }
  if (cat !== 'Server' && !localDocFileObj && manualFileUrl && isTempHostUrl(manualFileUrl)) {
    window.showModalAlert(TEMP_HOST_ERROR_MESSAGE);
    return;
  }

  let title, serverIp, serverPort;
  if (cat === 'Server') {
    title = sanitizePlainText(document.getElementById('add-server-name')?.value || '', 100);
    serverIp = (document.getElementById('add-server-ip')?.value || '').trim();
    serverPort = (document.getElementById('add-server-port')?.value || '19132').trim() || "19132";
    if (!title || title.toLowerCase() === 'tanpa judul' || !serverIp || !desc_id || (!localImageFileObj && !isSafeMediaOrFileUrl(manualImgUrl))) {
      window.showModalAlert(currentLang==='id'?"Form Server tidak lengkap atau URL gambar tidak valid!":"Incomplete Server form or invalid image URL!");
      return;
    }
  } else {
    title = sanitizePlainText(document.getElementById('add-title')?.value || '', 120);
    if (!title || title.toLowerCase() === 'tanpa judul' || !desc_id || (!localImageFileObj && !isSafeMediaOrFileUrl(manualImgUrl)) || (!localDocFileObj && (!isSafeMediaOrFileUrl(manualFileUrl) || !isValidDownloadUrl(manualFileUrl)))) {
      window.showModalAlert(currentLang==='id'?"Form tidak lengkap atau URL gambar/file tidak valid!":"Incomplete form or invalid image/file URL!");
      return;
    }
  }

  const btnSubmit = document.getElementById('btn-submit-item');
  const origBtnText = btnSubmit ? btnSubmit.innerText : t('Upload Sekarang', 'Upload Now');
  isUploadInProgress = true;
  activeUploadAbortCtrl = new AbortController();
  if (btnSubmit) {
    btnSubmit.disabled = true;
    btnSubmit.innerText = t('Memproses...', 'Processing...');
  }
  setUploadStageProgress(true, t('Membaca file...', 'Reading file...'), 10);

  try {
    let finalImgUrl = manualImgUrl;
    let heavyFullImgData = null;
    if (localImageFileObj) {
      setUploadStageProgress(true, t('Mengompres gambar...', 'Compressing image...'), 28);
      const imgStat = document.getElementById('img-status');
      const imgProgWrap = document.getElementById('img-progress-wrap');
      const imgProgBar = document.getElementById('img-progress-bar');
      if (imgProgWrap) imgProgWrap.style.display = 'block';
      finalImgUrl = await uploadBinaryToFirebaseStorage(
        localImageFileObj,
        'previews',
        localImageFileObj.name || 'preview.jpg',
        (pct) => {
          if (imgProgBar) imgProgBar.style.width = `${pct}%`;
          setUploadStageProgress(true, t('Mengompres gambar...', 'Compressing image...'), 25 + Math.round(pct * 0.2));
        },
        activeUploadAbortCtrl.signal
      );
      // Bila gambar tersimpan sebagai data URL besar (> 45KB), buat thumbnail ringan untuk daftar & simpan versi penuh di items_files/{id}
      if (typeof finalImgUrl === 'string' && finalImgUrl.startsWith('data:image/') && finalImgUrl.length > 45000 && localImageFileObj.type !== 'image/gif') {
        heavyFullImgData = finalImgUrl;
        const thumbBlob = await compressImageForFreeTier(localImageFileObj, 360, 0.68);
        finalImgUrl = await blobToDataUrlAsync(thumbBlob);
      }
      if (imgProgWrap) imgProgWrap.style.display = 'none';
      if (imgStat) {
        imgStat.style.color = 'var(--success)';
        imgStat.innerText = t('Gambar siap disimpan', 'Image ready');
      }
    }

    let finalFileUrl = (cat === 'Server') ? '#' : manualFileUrl;
    if (cat !== 'Server' && localDocFileObj) {
      setUploadStageProgress(true, t('Mengirim file...', 'Uploading file...'), 52);
      const fileStat = document.getElementById('file-status');
      const fileProgWrap = document.getElementById('file-progress-wrap');
      const fileProgBar = document.getElementById('file-progress-bar');
      if (fileProgWrap) fileProgWrap.style.display = 'block';
      finalFileUrl = await uploadBinaryToFirebaseStorage(
        localDocFileObj,
        'items',
        localDocFileObj.name || 'item.bin',
        (pct) => {
          if (fileProgBar) fileProgBar.style.width = `${pct}%`;
          setUploadStageProgress(true, t('Mengirim file...', 'Uploading file...'), 50 + Math.round(pct * 0.32));
        },
        activeUploadAbortCtrl.signal
      );
      if (fileProgWrap) fileProgWrap.style.display = 'none';
      if (fileStat) {
        fileStat.style.color = 'var(--success)';
        fileStat.innerText = t('File siap disimpan', 'File ready');
      }
    }
    setUploadStageProgress(true, t('Menyimpan...', 'Saving...'), 86);

    // Lapisan 2: Cek ketersediaan link ringan via backend /api/check-link sebelum simpan
    let checkedLinkStatus = 'active';
    let checkedLinkLabel = 'Link aktif';
    if (btnSubmit) btnSubmit.innerText = 'Memverifikasi ketersediaan link...';
    const checkTargets = {
      fileUrl: (cat !== 'Server' && finalFileUrl && finalFileUrl.startsWith('http')) ? finalFileUrl : null,
      imgUrl: (finalImgUrl && finalImgUrl.startsWith('http')) ? finalImgUrl : null
    };
    if (checkTargets.fileUrl || checkTargets.imgUrl) {
      const checkRes = await checkLinksViaBackend(checkTargets.fileUrl, checkTargets.imgUrl);
      if (checkRes.file) {
        if (checkRes.file.status === 'blocked_temp_host') {
          throw new Error(TEMP_HOST_ERROR_MESSAGE);
        }
        if (checkRes.file.status === 'broken') {
          throw new Error('URL file tidak dapat diakses (' + (checkRes.file.reason || '404 / Kedaluwarsa') + '). Pastikan link aktif sebelum dikirim.');
        }
        checkedLinkStatus = checkRes.file.status || 'active';
        checkedLinkLabel = checkRes.file.label || 'Link aktif';
      }
      if (checkRes.image) {
        if (checkRes.image.status === 'blocked_temp_host') {
          throw new Error(TEMP_HOST_ERROR_MESSAGE);
        }
        if (checkRes.image.status === 'broken') {
          throw new Error('URL gambar preview tidak dapat diakses (' + (checkRes.image.reason || '404') + ').');
        }
      }
    }

    let resolvedFileExt = '';
    let resolvedFileName = '';
    if (cat !== 'Server') {
      const manualExt = normalizeFileExt(document.getElementById('add-file-ext-value')?.value || '');
      const localOrUrlInfo = extractFileInfoFromUrlOrName(
        (localDocFileObj && localDocFileObj.name) ||
        document.getElementById('add-file-name-value')?.value ||
        finalFileUrl
      );
      resolvedFileExt = manualExt || localOrUrlInfo.fileExt;
      if ([resolvedFileExt, localOrUrlInfo.fileExt].some(x => x && !extsFor(cat).includes(x))) throw new Error(EXT_MESSAGE);
      if (!resolvedFileExt) {
        throw new Error('Pilih Ekstensi File Asli terlebih dahulu (contoh: .zip, .modpkg, .js).');
      }
      const rawBaseName = (localDocFileObj && localDocFileObj.name)
        || (localOrUrlInfo.fileName && localOrUrlInfo.fileExt ? localOrUrlInfo.fileName : `${title}.${resolvedFileExt}`);
      const baseNoExt = rawBaseName.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9._ -]/g, '_').trim().replace(/\s+/g, '_').slice(0, 90) || 'file_stecymaster';
      resolvedFileName = `${baseNoExt}.${resolvedFileExt}`;
    }

    const myProfileData = allProfilesMap[currentUser.uid] || {};
    const myPerks = getUserActivePerks(myProfileData, currentUser.uid);
    const isDirectAdmin = isAdmin && adminModeActive;
    const isTier3AutoPub = !isDirectAdmin && myPerks.autoPublish;
    const isTier2Priority = !isDirectAdmin && !isTier3AutoPub && myPerks.priorityQueue;

    // Cek & naikkan kuota upload harian di uploads/{uid}/{yyyymmdd} (ditegakkan RTDB rules; Admin bebas)
    if (!isDirectAdmin) {
      const dayKey = getTodayDateKey();
      const upRef = ref(db, `uploads/${currentUser.uid}/${dayKey}`);
      const upSnap = await get(upRef);
      const curToday = upSnap.exists() ? (Number(upSnap.val()) || 0) : 0;
      if (curToday >= myPerks.dailyUploadLimit) {
        throw new Error(`Batas upload harian Anda (${myPerks.dailyUploadLimit} item/hari) sudah tercapai. Coba lagi besok.`);
      }
      try {
        await set(upRef, curToday + 1);
      } catch (upErr) {
        throw new Error(`Batas upload harian tercapai atau ditolak aturan (${myPerks.dailyUploadLimit} item/hari).`);
      }
    }

    const data = {
      title,
      category: cat,
      version,
      desc_id,
      url_img: finalImgUrl,
      url_file: finalFileUrl,
      uid: currentUser.uid,
      username: currentUsername,
      createdAt: serverTimestamp(),
      linkStatus: checkedLinkStatus,
      linkStatusLabel: checkedLinkLabel,
      linkCheckedAt: Date.now(),
      linkFailCount: 0,
      stars: 0,
      downloadCount: 0,
      likes: {}
    };
    if (isTier2Priority) {
      data.isPriority = true;
    }
    if (isTier3AutoPub) {
      data.status = 'approved';
      data.autoPublished = true;
    }
    if (cat !== 'Server') {
      data.fileName = resolvedFileName;
      data.fileExt = resolvedFileExt;
    }
    if (cat === 'Server') {
      data.server_ip = serverIp;
      data.server_port = serverPort;
      data.country = country;
      const shortDescRaw = (document.getElementById('add-server-short-desc')?.value || '').trim();
      const shortDescClean = sanitizePlainText(shortDescRaw, 100);
      if (shortDescClean) data.desc_short = shortDescClean;
    }

    // Validasi akhir atomik sebelum menulis ke Firebase agar tidak pernah menyimpan item setengah jadi
    const preWriteErrors = getItemValidationErrors(data);
    if (preWriteErrors.length > 0) {
      throw new Error('Data item belum valid: ' + preWriteErrors.join(', '));
    }

    const targetNode = (isDirectAdmin || isTier3AutoPub) ? 'items_public' : 'items_pending';
    const newItemRef = push(ref(db, targetNode));
    try {
      const hasInlineFileData = cat !== 'Server' && typeof data.url_file === 'string' && data.url_file.startsWith('data:');
      if (hasInlineFileData || heavyFullImgData) {
        const filesNodePayload = {
          uid: currentUser.uid,
          fileName: data.fileName || '',
          fileExt: data.fileExt || '',
          updatedAt: Date.now()
        };
        if (hasInlineFileData) {
          filesNodePayload.fileData = data.url_file;
          data.url_file = `file://items_files/${newItemRef.key}`;
        }
        if (heavyFullImgData) {
          filesNodePayload.imgData = heavyFullImgData;
          data.hasFullImg = true;
        }
        await set(ref(db, `items_files/${newItemRef.key}`), filesNodePayload);
      }
      await set(newItemRef, data);
      setUploadStageProgress(true, t('Selesai', 'Done'), 100);
      const localItem = { id: newItemRef.key, source: 'firebase', ...data, createdAt: Date.now(), votes: {} };
      if (targetNode === 'items_public') {
        upsertDynamicItemLive(localItem, false);
      } else {
        optimisticPendingItems = [
          { ...localItem, status: 'Pending' },
          ...optimisticPendingItems.filter(i => i.id !== newItemRef.key)
        ];
      }
    } catch (writeErr) {
      // Hapus bila terjadi tulis parsial yang gagal
      try { await remove(newItemRef); } catch {}
      throw writeErr;
    }
    // Pemeriksaan link latar otomatis setelah Terbit Otomatis (Tingkat 3)
    if (isTier3AutoPub && cat !== 'Server' && finalFileUrl && finalFileUrl.startsWith('http')) {
      const autoPubId = newItemRef.key;
      setTimeout(async () => {
        try {
          const postRes = await checkLinksViaBackend(finalFileUrl, null);
          if (postRes?.file && (postRes.file.status === 'broken' || postRes.file.status === 'blocked_temp_host')) {
            await update(ref(db, `items_public/${autoPubId}`), {
              linkStatus: 'broken',
              linkLastError: String(postRes.file.reason || 'Link bermasalah pasca terbit').slice(0, 180),
              linkCheckedAt: Date.now()
            });
          }
        } catch {}
      }, 1200);
    }

    window.showModalAlert(
      isTier3AutoPub
        ? (currentLang==='id'?"Terbit otomatis! Item langsung tayang di Beranda.":"Auto-published! Item is now live on Home.")
        : (targetNode === 'items_public'
            ? (currentLang==='id'?"Dipublikasikan!":"Published!")
            : (isTier2Priority
                ? (currentLang==='id'?"Terkirim ke Antrean Prioritas!":"Sent to Priority Queue!")
                : (currentLang==='id'?"Terkirim ke antrean!":"Sent to queue!")))
    );

    sessionStorage.removeItem('stecy_upload_draft');
    window.switchScreen('screen-home');
    const fTitle = document.getElementById('add-title'); if (fTitle) fTitle.value = '';
    const fsrvn = document.getElementById('add-server-name'); if (fsrvn) fsrvn.value = '';
    const fsrvip = document.getElementById('add-server-ip'); if (fsrvip) fsrvip.value = '';
    const fsrvsd = document.getElementById('add-server-short-desc'); if (fsrvsd) fsrvsd.value = '';
    const fsrvsc = document.getElementById('add-server-short-desc-counter'); if (fsrvsc) fsrvsc.textContent = '0/100';
    const fdesc = document.getElementById('add-desc'); if (fdesc) fdesc.value = '';
    const fimg = document.getElementById('add-img'); if (fimg) fimg.value = '';
    const ffile = document.getElementById('add-file'); if (ffile) ffile.value = '';
    const fimgstat = document.getElementById('img-status'); if (fimgstat) fimgstat.innerText = '';
    const ffilestat = document.getElementById('file-status'); if (ffilestat) ffilestat.innerText = '';
    localImageBase64 = null; localFileBase64 = null;
    localImageFileObj = null; localDocFileObj = null;
    window.syncAddMediaFieldDisplay('img');
    window.syncAddMediaFieldDisplay('file');
    const aev = document.getElementById('add-file-ext-value'); if (aev) aev.value = '';
    const anv = document.getElementById('add-file-name-value'); if (anv) anv.value = '';
    const aet = document.getElementById('add-file-ext-text'); if (aet) { aet.textContent = 'Pilih ekstensi (.zip, .modpkg, .js)'; aet.style.color = 'var(--text-muted)'; }
  } catch (e) {
    if (localImageFileObj) {
      document.getElementById('img-retry-btn')?.classList.remove('hidden');
    }
    if (localDocFileObj) {
      document.getElementById('file-retry-btn')?.classList.remove('hidden');
    }
    if (e && e.name === 'AbortError') {
      window.showToast(t('Upload dibatalkan.', 'Upload cancelled.'), 'info');
    } else {
      window.showModalAlert(t('Gagal mengirim data: ', 'Upload failed: ') + getFriendlyUploadError(e));
    }
  } finally {
    isUploadInProgress = false;
    lastUploadCompletedAt = Date.now();
    activeUploadAbortCtrl = null;
    setTimeout(() => setUploadStageProgress(false), 350);
    const ipw = document.getElementById('img-progress-wrap'); if (ipw) ipw.style.display = 'none';
    const fpw = document.getElementById('file-progress-wrap'); if (fpw) fpw.style.display = 'none';
    if (btnSubmit) {
      btnSubmit.disabled = false;
      btnSubmit.innerText = origBtnText;
    }
    ScrollLock.clearAllDragStates();
    ScrollLock.syncWithDOM();
  }
};

// ==========================================
// FEEDBACK & BUG REPORT SYSTEM
// ==========================================
window.copyFeedbackEmail = () => {
    const email = 'cs.stecymaster@gmail.com';
    const lbl = document.getElementById('copy-feedback-email-label');
    const done = () => {
        if (lbl) {
            lbl.textContent = 'Tersalin';
            setTimeout(() => { lbl.textContent = 'Salin Email'; }, 2000);
        }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(email).then(done).catch(() => window.copyText(email));
    } else {
        window.copyText(email);
        done();
    }
};

window.openFeedbackForm = () => {
    if (!currentUser) {
        window.showModalAlert(currentLang==='id'?"Silakan masuk/login untuk mengirim laporan atau masukan.":"Please login to send reports or feedback.");
        window.switchScreen('screen-login');
        return;
    }
    const ft = document.getElementById('feedback-title');
    const fd = document.getElementById('feedback-desc');
    const fprev = document.getElementById('feedback-img-preview');
    const ffile = document.getElementById('feedback-img');
    if (ft) ft.value = '';
    if (fd) fd.value = '';
    if (ffile) ffile.value = '';
    if (fprev) {
        fprev.src = '';
        fprev.style.display = 'none';
    }
    feedbackImageBase64 = null;
    window.closeAllDrawers();
    window.openDialog('dialog-feedback');
};

window.handleFeedbackImage = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (e && e.target) e.target.value = '';
    if (!file) return;
    if (file.size > 6 * 1024 * 1024) {
        window.showModalAlert(currentLang==='id'?"Ukuran screenshot maksimal 6MB.":"Max screenshot size 6MB.");
        e.target.value = '';
        return;
    }
    try {
        const compressed = await compressImageForFreeTier(file);
        const reader = new FileReader();
        reader.onload = (ev) => {
            feedbackImageBase64 = ev.target.result;
            const prev = document.getElementById('feedback-img-preview');
            if (prev) {
                prev.src = feedbackImageBase64;
                prev.style.display = 'block';
            }
        };
        reader.readAsDataURL(compressed);
    } catch (err) {
        window.showModalAlert('Gagal memproses gambar screenshot.');
    }
};

window.submitFeedback = async () => {
    if (!currentUser) return;
    if (!allowClientAction('submit_feedback', 5000)) { window.showModalAlert(currentLang==='id'?'Tunggu beberapa detik sebelum mengirim laporan lagi.':'Please wait before submitting another report.'); return; }
    const title = sanitizePlainText(document.getElementById('feedback-title')?.value || '', 140);
    const desc = sanitizePlainText(document.getElementById('feedback-desc')?.value || '', 2000);
    if (!title || !desc) {
        window.showModalAlert(currentLang==='id'?"Harap isi judul dan deskripsi masalah.":"Please fill title and description.");
        return;
    }

    const btn = document.getElementById('btn-submit-feedback');
    if (btn) {
        btn.disabled = true;
        btn.innerText = currentLang==='id'?"Mengirim...":"Sending...";
    }

    try {
        await push(ref(db, 'feedback'), {
            uid: currentUser.uid,
            username: currentUsername,
            title: title,
            desc: desc,
            image: feedbackImageBase64 || null,
            status: 'Baru',
            createdAt: serverTimestamp()
        });
        window.closeDialog('dialog-feedback');
        window.showModalAlert(currentLang==='id'?"Laporan Anda berhasil dikirim ke Admin!":"Your report sent to Admin successfully!");
    } catch (e) {
        window.showModalAlert((currentLang==='id'?"Gagal mengirim laporan: ":"Failed to send report: ") + e.message);
    }
    if (btn) {
        btn.disabled = false;
        btn.innerText = currentLang==='id'?"Kirim Laporan":"Submit Report";
    }
};

let activeAdminTab = 'ringkasan';
let activeAdminContentSubTab = 'items';
let activeAdminReportSubTab = 'feedback';
let adminContentSearch = '';
let adminContentCat = 'all';
let adminContentLimit = 20;
let adminAuditLogsRef = null;
let adminAuditLogsBound = false;

window.switchAdminTab = (tab, pushHash = true) => {
    if (!isAdmin || !adminModeActive) {
        window.showModalAlert('Akses khusus Admin.');
        window.switchScreen('screen-home');
        return;
    }
    // Map legacy tab names cleanly
    const aliasMap = { queue: 'antrean', users: 'pengguna', article: 'konten', feedback: 'laporan', broken: 'laporan' };
    const nextTab = aliasMap[tab] || tab || 'ringkasan';
    activeAdminTab = nextTab;

    const allTabs = ['ringkasan', 'antrean', 'pengguna', 'konten', 'laporan', 'pengaturan'];
    allTabs.forEach(t => {
        document.getElementById(`admin-panel-${t}`)?.classList.toggle('hidden', t !== nextTab);
    });
    if (nextTab !== 'konten' && typeof unmountBulkUploadUI === 'function') {
        unmountBulkUploadUI();
    } else if (nextTab === 'konten' && activeAdminContentSubTab === 'bulk' && typeof initBulkUploadTab === 'function') {
        initBulkUploadTab();
    }
    document.querySelectorAll('[data-admin-tab]').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-admin-tab') === nextTab);
    });

    if (pushHash) {
        const targetHash = `#admin/${nextTab}`;
        if (window.location.hash !== targetHash) {
            try { history.replaceState(null, '', targetHash); } catch {}
        }
    }

    // Lazy detach non-active heavy listeners, attach only active tab listeners
    if (nextTab !== 'pengaturan' && adminAuditLogsRef) {
        try { off(adminAuditLogsRef); } catch {}
        adminAuditLogsRef = null;
        adminAuditLogsBound = false;
    }

    if (nextTab === 'ringkasan') {
        loadFullPublicCatalogFallback(false);
        loadAdminProfilesOnDemand();
        loadPendingItems();
        loadAdminFeedback();
        loadAdminBrokenLinksTab();
        updateAdminStatsUI();
    } else if (nextTab === 'antrean') {
        loadPendingItems();
    } else if (nextTab === 'pengguna') {
        loadAdminProfilesOnDemand();
        loadAdminBannedMap();
        renderAdminUsersList();
    } else if (nextTab === 'konten') {
        loadFullPublicCatalogFallback(false);
        window.switchAdminContentSubTab(tab === 'article' ? 'articles' : activeAdminContentSubTab);
    } else if (nextTab === 'laporan') {
        loadFullPublicCatalogFallback(false);
        window.switchAdminReportSubTab(tab === 'broken' ? 'broken' : activeAdminReportSubTab);
    } else if (nextTab === 'pengaturan') {
        loadFullPublicCatalogFallback(false);
        renderAdminUsersList(); // syncs T1/T2/T3 inputs
        loadAdminAuditLogs();
        syncHomeAnnouncementUI();
    }
};

window.switchAdminContentSubTab = (sub) => {
    const allowed = ['items', 'articles', 'bulk', 'bulk_history', 'trash'];
    activeAdminContentSubTab = allowed.includes(sub) ? sub : 'items';
    document.getElementById('admin-content-sub-items')?.classList.toggle('active', activeAdminContentSubTab === 'items');
    document.getElementById('admin-content-sub-articles')?.classList.toggle('active', activeAdminContentSubTab === 'articles');
    document.getElementById('admin-content-sub-bulk')?.classList.toggle('active', activeAdminContentSubTab === 'bulk');
    document.getElementById('admin-content-sub-bulk-history')?.classList.toggle('active', activeAdminContentSubTab === 'bulk_history');
    document.getElementById('admin-content-sub-trash')?.classList.toggle('active', activeAdminContentSubTab === 'trash');

    document.getElementById('admin-content-items-pane')?.classList.toggle('hidden', activeAdminContentSubTab !== 'items');
    document.getElementById('admin-content-articles-pane')?.classList.toggle('hidden', activeAdminContentSubTab !== 'articles');
    document.getElementById('admin-content-bulk-pane')?.classList.toggle('hidden', activeAdminContentSubTab !== 'bulk');
    document.getElementById('admin-content-bulk-history-pane')?.classList.toggle('hidden', activeAdminContentSubTab !== 'bulk_history');
    document.getElementById('admin-content-trash-pane')?.classList.toggle('hidden', activeAdminContentSubTab !== 'trash');

    if (activeAdminContentSubTab !== 'bulk' && typeof unmountBulkUploadUI === 'function') {
        unmountBulkUploadUI();
    }
    if (activeAdminContentSubTab === 'items') renderAdminContentItemsList();
    else if (activeAdminContentSubTab === 'articles') { loadArticlesAndCoversOnce(); renderAdminArticlesManageList(); }
    else if (activeAdminContentSubTab === 'bulk') { loadAdminProfilesOnDemand(); initBulkUploadTab(); }
    else if (activeAdminContentSubTab === 'bulk_history') { loadAdminProfilesOnDemand(); window.loadBulkUploadHistory(); }
    else if (activeAdminContentSubTab === 'trash') { window.loadAdminTrashList(false); }
};

window.switchAdminReportSubTab = (sub) => {
    activeAdminReportSubTab = sub === 'broken' ? 'broken' : 'feedback';
    document.getElementById('admin-report-sub-feedback')?.classList.toggle('active', activeAdminReportSubTab === 'feedback');
    document.getElementById('admin-report-sub-broken')?.classList.toggle('active', activeAdminReportSubTab === 'broken');
    document.getElementById('admin-feedback-section')?.classList.toggle('hidden', activeAdminReportSubTab !== 'feedback');
    document.getElementById('admin-broken-section')?.classList.toggle('hidden', activeAdminReportSubTab !== 'broken');
    if (activeAdminReportSubTab === 'feedback') loadAdminFeedback();
    else loadAdminBrokenLinksTab();
};

window.toggleAdminArticleComposer = () => {
    const box = document.getElementById('admin-article-composer');
    const btn = document.getElementById('btn-toggle-article-composer');
    if (!box) return;
    const isNowHidden = box.classList.toggle('hidden');
    if (btn) btn.textContent = isNowHidden ? 'Tulis Artikel' : 'Tutup Form';
};

window.filterAdminContentItems = (q) => {
    adminContentSearch = (q || '').trim().toLowerCase();
    adminContentLimit = 20;
    renderAdminContentItemsList();
};

window.setAdminContentCat = (cat, btnEl) => {
    adminContentCat = cat || 'all';
    adminContentLimit = 20;
    document.querySelectorAll('#admin-content-cat-chips .chip').forEach(c => c.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
    renderAdminContentItemsList();
};

window.loadMoreAdminContentItems = () => {
    adminContentLimit += 20;
    renderAdminContentItemsList();
};

function renderAdminContentItemsList() {
    const cont = document.getElementById('admin-content-items-list');
    const lmWrap = document.getElementById('admin-content-load-more-wrap');
    if (!cont) return;

    let list = [...latestDynamicItems];
    if (adminContentCat !== 'all') {
        list = list.filter(it => String(it.category || '').toLowerCase() === adminContentCat.toLowerCase());
    }
    if (adminContentSearch) {
        list = list.filter(it =>
            (it.title || '').toLowerCase().includes(adminContentSearch) ||
            (it.server_ip || '').toLowerCase().includes(adminContentSearch)
        );
    }
    list.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));

    if (list.length === 0) {
        cont.innerHTML = `<div class="admin-empty-state"><svg class="icon" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg><p style="font-size:13px;">Tidak ada item konten yang cocok.</p></div>`;
        if (lmWrap) lmWrap.classList.add('hidden');
        return;
    }

    const slice = list.slice(0, adminContentLimit);
    cont.innerHTML = slice.map(it => {
        const isSrv = String(it.category || '').toLowerCase() === 'server';
        const subMeta = isSrv ? `${it.server_ip || '-'}:${it.server_port || 19132}` : `${it.category || ''} • ${it.username || 'Anonim'}`;
        return `<div class="admin-user-row">
            <img src="${it.url_img}" class="admin-user-avatar" style="border-radius:6px;" loading="lazy" decoding="async" alt="" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
            <div class="admin-user-row-info">
                <div class="admin-user-row-top">
                    <span class="admin-user-name">${escapeHtml(it.title || 'Tanpa Judul')}</span>
                </div>
                <div class="admin-user-row-meta">
                    <span>${escapeHtml(subMeta)}</span>
                </div>
            </div>
            <button type="button" class="admin-kebab-btn" aria-label="Aksi item" onclick="window.openAdminContentActionsSheet('${it.id}')">${KEBAB_ICON_SVG}</button>
        </div>`;
    }).join('');

    if (lmWrap) {
        if (list.length > adminContentLimit) {
            lmWrap.classList.remove('hidden');
            const b = lmWrap.querySelector('button');
            if (b) b.textContent = `Muat lebih banyak (${list.length - adminContentLimit} tersisa)`;
        } else {
            lmWrap.classList.add('hidden');
        }
    }
}

window.openAdminContentActionsSheet = (itemId) => {
    const it = latestDynamicItems.find(i => String(i.id) === String(itemId));
    if (!it) return;
    const isSrv = String(it.category || '').toLowerCase() === 'server';
    const tEl = document.getElementById('admin-cact-title');
    const sEl = document.getElementById('admin-cact-sub');
    const optEl = document.getElementById('admin-cact-options');
    if (tEl) tEl.textContent = it.title || 'Item';
    if (sEl) sEl.textContent = `${it.category || ''} • ${formatShortDateOnly(it.createdAt)}`;
    const safeTitle = jsArg(it.title || '');
    if (optEl) {
        optEl.innerHTML = `
          ${!isSrv ? `<button type="button" class="admin-sheet-action-item" onclick="window.closeAdminContentActionsSheet(); window.openDetail('${it.id}')"><svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg><span>Lihat Halaman Detail</span></button>` : ''}
          <button type="button" class="admin-sheet-action-item" onclick="window.closeAdminContentActionsSheet(); window.openAdminEdit('${it.id}')"><svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg><span>Edit Item</span></button>
          <div class="admin-sheet-divider"></div>
          <button type="button" class="admin-sheet-action-item danger" onclick="window.closeAdminContentActionsSheet(); window.deletePublicItem('${it.id}', '${safeTitle}', 'Approved')"><svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg><span>Hapus Permanen</span></button>`;
    }
    document.getElementById('admin-content-actions-sheet-overlay')?.classList.add('active');
    ScrollLock.lock('admin-content-actions');
};

window.closeAdminContentActionsSheet = () => {
    document.getElementById('admin-content-actions-sheet-overlay')?.classList.remove('active');
    ScrollLock.unlock('admin-content-actions');
};

function renderAdminArticlesManageList() {
    const cont = document.getElementById('admin-articles-manage-list');
    if (!cont) return;
    const allArt = [...dynamicArticlesList, ...mcpeArticlesData];
    cont.innerHTML = allArt.map(art => {
        const cov = art.isDynamic ? art.coverImageUrl : getArticleCover(art);
        const safeT = jsArg(art.title || '');
        const actBtn = art.isDynamic
            ? `<button type="button" class="btn btn-secondary" style="width:auto; padding:6px 10px; font-size:11px; min-height:38px;" onclick="window.editAdminArticle('${art.id}')">Edit</button><button type="button" class="btn btn-danger" style="width:auto; padding:6px 10px; font-size:11px; min-height:38px;" onclick="window.deleteAdminArticle('${art.id}', '${safeT}', event)">Hapus</button>`
            : `<button type="button" class="btn btn-secondary" style="width:auto; padding:6px 10px; font-size:11px; min-height:38px;" onclick="window.openEditArticleCover('${art.id}', event)">Edit Foto</button>`;
        return `<div class="admin-user-row">
            <img src="${cov}" class="admin-user-avatar" style="border-radius:6px;" loading="lazy" decoding="async" alt="" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
            <div class="admin-user-row-info">
                <div class="admin-user-row-top"><span class="admin-user-name">${escapeHtml(art.title)}</span></div>
                <div class="admin-user-row-meta"><span>${art.isDynamic ? formatShortDateOnly(art.createdAt) : 'Artikel Bawaan'}</span></div>
            </div>
            ${actBtn}
        </div>`;
    }).join('');
}

function loadAdminAuditLogs() {
    if (!isAdmin || !adminModeActive || adminAuditLogsBound) return;
    const cont = document.getElementById('admin-audit-logs-list');
    adminAuditLogsBound = true;
    adminAuditLogsRef = query(ref(db, 'auditLogs'), orderByChild('at'), limitToLast(25));
    onValue(adminAuditLogsRef, (snap) => {
        if (!cont) return;
        const rows = [];
        if (snap.exists()) {
            snap.forEach(c => {
                if (c.key.startsWith('_perm')) return;
                const v = c.val();
                if (v && typeof v === 'object') rows.push({ id: c.key, ...v });
            });
        }
        rows.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
        if (rows.length === 0) {
            cont.innerHTML = `<p style="font-size:12px; color:var(--text-muted); text-align:center; padding:8px 0;">Belum ada catatan aktivitas.</p>`;
            return;
        }
        cont.innerHTML = rows.map(r => `
            <div class="admin-badge-sheet-row">
                <div class="admin-badge-row-text">
                    <div class="admin-badge-row-name">${escapeHtml(r.action || '-')} • ${escapeHtml(r.adminName || 'Admin')}</div>
                    <div class="admin-badge-row-status">${escapeHtml(r.details || r.targetUid || '-')} • ${formatDate(r.at)}</div>
                </div>
            </div>`).join('');
    }, (err) => {
        adminAuditLogsBound = false;
        if (adminAuditLogsRef) { try { off(adminAuditLogsRef); } catch {} adminAuditLogsRef = null; }
        handleDbError('auditLogs', err, 'Tidak punya izin membaca log aktivitas admin.');
    });
}

let adminFeedbackListenerBound = false;
let adminFeedbackRef = null;
let pendingListenerRef = null;

function detachAdminListeners() {
    if (adminFeedbackRef) {
        try { off(adminFeedbackRef); } catch (e) {}
        adminFeedbackRef = null;
    }
    adminFeedbackListenerBound = false;
    if (pendingListenerRef) {
        try { off(pendingListenerRef); } catch (e) {}
        pendingListenerRef = null;
    }
    pendingListenerBound = false;
    if (linkReportsListenerRef) {
        try { off(linkReportsListenerRef); } catch (e) {}
        linkReportsListenerRef = null;
    }
    linkReportsListenerBound = false;
    if (adminBannedRef) {
        try { off(adminBannedRef); } catch (e) {}
        adminBannedRef = null;
    }
    adminBannedBound = false;
    if (adminAuditLogsRef) { try { off(adminAuditLogsRef); } catch {} adminAuditLogsRef = null; }
    adminAuditLogsBound = false;
    if (adminProfilesListenerRef) { try { off(adminProfilesListenerRef); } catch {} adminProfilesListenerRef = null; }
    adminProfilesListenerBound = false;
}
let adminBannedBound = false;
let adminBannedRef = null;
function loadAdminBannedMap() {
    if (!isAdmin || !adminModeActive || adminBannedBound) return;
    adminBannedBound = true;
    adminBannedRef = ref(db, 'banned');
    onValue(adminBannedRef, (snap) => {
        allBannedMap = snap.exists() ? snap.val() : {};
        renderAdminUsersList();
    }, (err) => { adminBannedBound = false; console.warn('[banned]', err); });
}
let latestFeedbackList = [];
let feedbackImagesById = {};

window.previewFeedbackImage = (id) => {
    const src = feedbackImagesById[id];
    if (!src) return;
    window.openImageLightbox(src, 'Screenshot Laporan');
};

function renderAdminFeedbackList() {
    const cont = document.getElementById('admin-feedback-list');
    const fbCountEl = document.getElementById('feedback-count');
    const unreadFb = latestFeedbackList.filter(f => (f.status || 'Baru') === 'Baru').length;
    if (fbCountEl) fbCountEl.innerText = String(unreadFb > 0 ? unreadFb : latestFeedbackList.length);
    updateAdminTabBadges(null, unreadFb, null);
    if (!cont) return;

    if (latestFeedbackList.length === 0) {
        cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; margin-top:20px;">${currentLang==='id'?'Belum ada laporan masuk.':'No reports received.'}</p>`;
        return;
    }

    let html = '';
    latestFeedbackList.forEach(f => {
        const isNew = (f.status || 'Baru') === 'Baru';
        const badgeClass = isNew ? 'feedback-badge baru' : 'feedback-badge selesai';
        const statusText = isNew ? 'Baru' : 'Selesai';
        if (f.image) feedbackImagesById[f.id] = f.image;
        const imgHTML = f.image
            ? `<img src="${f.image}" alt="Screenshot laporan" style="max-width:100%; max-height:220px; object-fit:contain; border-radius:6px; margin-top:10px; border:1px solid var(--border-color); display:block; cursor:pointer; pointer-events:auto;" onclick="window.previewFeedbackImage('${f.id}')">`
            : '';
        const actionBtn = isNew
            ? `<button type="button" class="btn btn-success" style="padding:7px 12px; font-size:11px; width:auto;" onclick="window.markFeedbackHandled('${f.id}')">Tandai Selesai</button>`
            : '';
        const delBtn = `<button type="button" class="btn btn-danger" style="padding:7px 12px; font-size:11px; width:auto;" onclick="window.deleteAdminFeedback('${f.id}')">Hapus</button>`;

        html += `
        <div class="feedback-card">
            <div class="feedback-header">
                <div>
                    <h4 class="font-bold text-main" style="font-size:14px; margin-bottom:2px;">${escapeHtml(f.title || 'Tanpa Judul')}</h4>
                    <span style="font-size:11px; color:var(--text-muted);">Oleh: <b class="text-main">${escapeHtml(f.username || 'User')}</b> &bull; ${formatDate(f.createdAt)}</span>
                </div>
                <span class="${badgeClass}">${statusText}</span>
            </div>
            <p style="font-size:13px; color:var(--text-main); white-space:pre-wrap; line-height:1.45;">${escapeHtml(f.desc || '')}</p>
            ${imgHTML}
            <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:10px;">
                ${actionBtn}
                ${delBtn}
            </div>
        </div>`;
    });
    cont.innerHTML = html;
    [...cont.querySelectorAll('.feedback-card')].forEach((card, i) => {
        const f = latestFeedbackList[i];
        const header = card.querySelector('.feedback-header');
        if (f && header) header.prepend(cardAvatar(f.uid, f.username || 'User', renderAdminFeedbackList));
    });
}

function loadAdminFeedback() {
    if (!isAdmin || !adminModeActive) return;
    if (adminFeedbackListenerBound) {
        renderAdminFeedbackList();
        return;
    }
    adminFeedbackListenerBound = true;

    const cont = document.getElementById('admin-feedback-list');
    if (cont && latestFeedbackList.length === 0) {
        cont.innerHTML = '<div class="loader" style="margin-top: 30px;"></div>';
    }

    adminFeedbackRef = ref(db, 'feedback');
    onValue(
        adminFeedbackRef,
        (snapshot) => {
            const list = [];
            feedbackImagesById = {};
            if (snapshot.exists()) {
                snapshot.forEach(c => {
                    const val = c.val();
                    if (!c.key.startsWith('_perm') && val && typeof val === 'object') {
                        list.push({ id: c.key, ...val });
                    }
                });
            }
            list.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
            latestFeedbackList = list;
            renderAdminFeedbackList();
        },
        (err) => {
            adminFeedbackListenerBound = false;
            const c = document.getElementById('admin-feedback-list');
            if (c) {
                c.innerHTML = `<p style="text-align:center; color:var(--danger); font-size:12px; padding:16px;">Gagal memuat laporan feedback: ${escapeHtml(err && err.message ? err.message : 'Periksa izin Database Rules')}</p>`;
            }
        }
    );
}

window.markFeedbackHandled = async (id) => {
    try {
        await adminWrite('Tandai Feedback Selesai', { [`feedback/${id}/status`]: 'Selesai' });
    } catch (e) {
        window.showModalAlert(e?.isAdminWriteError ? e.message : 'Gagal memperbarui status feedback.');
    }
};

window.deleteAdminFeedback = (id) => {
    window.showModalConfirm('Hapus laporan feedback ini?', async () => {
        try {
            await adminWrite('Hapus Feedback', { [`feedback/${id}`]: null });
        } catch (e) {
            window.showModalAlert(e?.isAdminWriteError ? e.message : 'Gagal menghapus laporan feedback.');
        }
    });
};

let pendingListenerBound = false;
// Semua isian pengunggah supaya admin bisa memeriksa sebelum menerima
function pendingDetailHtml(key, item) {
    const isSrv = String(item.category || '').toLowerCase() === 'server';
    const url = String(item.url_file || '');
    const info = isSrv ? null : resolveItemDownloadInfo(item, url);
    const rows = [];
    const row = (label, value) => { if (value) rows.push(`<dt>${label}</dt><dd>${escapeHtml(String(value))}</dd>`); };
    if (isSrv) {
        row(t('Alamat', 'Address'), `${item.server_ip || '-'}:${item.server_port || 19132}`);
        row(t('Negara', 'Country'), item.country);
    } else {
        const ext = item.fileExt || info?.fileExt;
        row(t('Format', 'Format'), ext ? '.' + ext : t('tidak diketahui', 'unknown'));
        row(t('Nama file', 'File name'), item.fileName || info?.downloadName);
        if (url.startsWith('data:')) row(t('Ukuran', 'Size'), formatBytesLocalized(estimateDataUrlBytes(url)));
        row(t('Sumber', 'Source'), /^https?:/.test(url) ? url : t('File diunggah langsung', 'Uploaded file'));
    }
    row(t('Versi', 'Version'), item.version);
    const sent = Number(item.createdAt);
    if (sent) row(t('Dikirim', 'Submitted'), new Date(sent).toLocaleString(currentLang === 'en' ? 'en-GB' : 'id-ID', { dateStyle: 'medium', timeStyle: 'short' }));
    const desc = [item.desc_short, item.desc_id, item.description].filter(Boolean).join('\n\n');
    const img = String(item.url_img || '');
    const thumb = img && !/^data:video|\.(mp4|webm)(\?|$)/i.test(img) ? `<img class="pending-thumb" loading="lazy" src="${escapeHtml(img)}" alt="" onclick="window.testAdminImage('${key}')">` : '';
    return `${thumb}<dl class="pending-info">${rows.join('')}</dl><div class="pending-desc text-selectable">${desc ? escapeHtml(desc) : t('Tanpa deskripsi.', 'No description.')}</div>`;
}

function loadPendingItems() {
  if (!isAdmin || !adminModeActive) return;
  if (pendingListenerBound) return;
  pendingListenerBound = true;
  pendingListenerRef = ref(db, 'items_pending');
  onValue(pendingListenerRef, (snapshot) => {
    const container = document.getElementById('pending-items-container'); if (!container) return; container.innerHTML = ''; let count = 0;
    adminQueueMemory = {}; 
    
    if (snapshot.exists()) {
      const pendingRows = [];
      snapshot.forEach(child => {
        if (child.key.startsWith('_perm')) return;
        const val = child.val();
        if (val && typeof val === 'object') pendingRows.push({ key: child.key, item: val });
      });
      pendingRows.sort((a, b) => {
        const pa = a.item.isPriority ? 1 : 0;
        const pb = b.item.isPriority ? 1 : 0;
        if (pb !== pa) return pb - pa;
        return (Number(b.item.createdAt) || 0) - (Number(a.item.createdAt) || 0);
      });
      pendingRows.forEach(({ key, item }) => {
        const child = { key };
        count++;
        adminQueueMemory[child.key] = item; 
        
        let testBtnHTML = (item.category || '') === 'Server' 
           ? `<button class="btn btn-secondary" onclick="window.copyText('${item.server_ip}:${item.server_port}')">Salin IP</button>` 
           : `<button class="btn btn-secondary" onclick="window.testAdminFile('${child.key}')">
                 <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg> Test File
              </button>`;
              
        const isSrvPending = String(item.category || '').toLowerCase() === 'server';
        const linkBadgeHtml = isSrvPending ? '' : buildLinkStatusBadgeHTML(item);
        const mirrorPendingBtn = (!isSrvPending && item.url_file && String(item.url_file).startsWith('http'))
            ? `<button type="button" class="btn btn-secondary" id="btn-mirror-pending-${child.key}" onclick="window.mirrorItemFile('${child.key}', 'items_pending')">Amankan File</button>`
            : '';
        const checkPendingBtn = (!isSrvPending && item.url_file && String(item.url_file).startsWith('http'))
            ? `<button type="button" class="btn btn-secondary" onclick="window.checkPendingItemLink('${child.key}')">Cek Link</button>`
            : '';

        container.innerHTML += `
          <div class="admin-queue-card">
              <div class="admin-queue-header">
                  <div style="flex:1;">
                      <h4 class="font-bold text-main" style="margin-bottom:4px; font-size:16px;">${escapeHtml(item.title || 'Tanpa Judul')}</h4>
                      <div style="display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
                          ${item.isPriority ? '<span class="badge-priority">Prioritas</span>' : ''}<span class="card-meta ${getCategoryBadgeClass(item.category)}" style="margin:0;">${escapeHtml(item.category || 'Lainnya')}</span>
                          <span id="pending-link-badge-${child.key}">${linkBadgeHtml}</span>
                      </div>
                  </div>
                  <div style="text-align:right; font-size:11px; color:var(--text-muted);">
                      Pengirim:<br><span class="text-main font-bold">${escapeHtml(item.username || 'Anonim')}</span>
                  </div>
              </div>
              ${pendingDetailHtml(child.key, item)}
              <div class="admin-queue-actions">
                <button class="btn btn-secondary" onclick="window.testAdminImage('${child.key}')">
                    <svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg> Preview
                </button>
                ${testBtnHTML}
              </div>
              ${(checkPendingBtn || mirrorPendingBtn) ? `<div class="admin-queue-actions" style="margin-top:8px;">${checkPendingBtn}${mirrorPendingBtn}</div>` : ''}
              <div class="admin-queue-actions" style="margin-top:12px; border-top:1px dashed var(--border-color); padding-top:12px;">
                <button class="btn btn-danger" onclick="window.promptReject('${child.key}', '${item.uid}', '${jsArg(item.title)}')">Tolak</button>
                <button class="btn btn-success" onclick="window.approveItem('${child.key}', '${item.uid}', '${jsArg(item.title)}')">Terima & Publikasi</button>
              </div>
          </div>`;
      });
    }
    if (count === 0) {
      container.innerHTML = `<div class="admin-empty-state"><svg class="icon" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg><p style="font-size:13px; font-weight:600;" data-i18n="no_queue">${currentLang==='id'?'Tidak ada antrean.':'No queue.'}</p></div>`;
    }
    updateAdminTabBadges(count, null, null);
  });
}

window.testAdminFile = (key) => { const item = adminQueueMemory[key]; if (item && item.url_file) { window.handleDownload(item.url_file, key); } };
window.testAdminImage = (key) => {
    const item = adminQueueMemory[key];
    if (item && item.url_img) {
        window.openImageLightbox(item.url_img, item.title || 'Preview Gambar');
    }
};

window.approveItem = async (id, uid, title) => {
    TopLoader.start();
    try {
        const snap = await get(ref(db, `items_pending/${id}`));
        if (snap.exists()) {
            const existingPubSnap = await get(ref(db, `items_public/${id}`));
            const existingPub = existingPubSnap.exists() ? (existingPubSnap.val() || {}) : {};
            const pendVal = snap.val() || {};
            const preservedDl = Math.max(
                0,
                Math.floor(Number(existingPub.downloadCount) || Number(pendVal.downloadCount) || 0)
            );
            const approvedVal = {
                ...existingPub,
                ...pendVal,
                status: 'approved',
                downloadCount: preservedDl,
                createdAt: parseTimestampMs(pendVal.createdAt) || parseTimestampMs(existingPub.createdAt) || decodeFirebasePushIdTimestamp(id) || serverTimestamp()
            };
            await adminWrite('Setujui Item Antrean', {
                [`items_public/${id}`]: approvedVal,
                [`items_pending/${id}`]: null
            });
            const localApproved = normalizeDynamicItem(id, { ...approvedVal, createdAt: Date.now() });
            if (localApproved) upsertDynamicItemLive(localApproved, false);
            await push(ref(db, `notifications/${uid}`), { type: 'accepted', title: title, time: serverTimestamp(), read: false });
            const pSnap = await get(ref(db, `profiles/${uid}`));
            if (pSnap.exists()) {
                const pv = pSnap.val();
                await update(ref(db, `profiles/${uid}`), {
                    itemCount: (Number(pv.itemCount) || 0) + 1,
                    approvedCount: (Number(pv.approvedCount) || 0) + 1
                });
            }
            window.showToast(currentLang==='id'?"Disetujui dan langsung tayang di Beranda!":"Approved and live on Home!", "success");
        }
    } catch (e) { handleDbError("approveItem", e); } finally { TopLoader.done(); }
};

window.promptReject = (id, uid, title) => { currentRejectItem = { id, uid, title }; const rr = document.getElementById('reject-reason'); if (rr) rr.value = ''; window.openDialog('dialog-reject-admin'); };
window.submitReject = async () => { if (!currentRejectItem) return; try { await remove(ref(db, `items_pending/${currentRejectItem.id}`)); const rr = document.getElementById('reject-reason'); chatRemovalReason(currentRejectItem.uid, currentRejectItem.title, rr ? rr.value.trim() : '-', true); await push(ref(db, `notifications/${currentRejectItem.uid}`), { type: 'rejected', title: currentRejectItem.title, reason: rr ? rr.value.trim() : '-', time: serverTimestamp(), read: false }); window.closeDialog('dialog-reject-admin'); window.showModalAlert(currentLang==='id'?"Item ditolak.":"Item rejected."); currentRejectItem = null; } catch (e) {} };

window.deletePublicItem = (id, title, status) => {
    const isAdminSoft = !!(isAdmin && adminModeActive);
    const confirmText = isAdminSoft
        ? t(`Pindahkan "${title}" ke Sampah (dapat dipulihkan 30 hari)?`, `Move "${title}" to Trash (restorable for 30 days)?`)
        : t(`Hapus permanen: "${title}"?`, `Permanently delete: "${title}"?`);
    const run = async (reason) => {
        try {
            const origNode = status === 'Pending' ? 'items_pending' : 'items_public';
            if (isAdminSoft) {
                let ownerUid = globalAllItems.find(i => String(i.id) === String(id))?.uid || '';
                if (!ownerUid) {
                    const snap = await get(ref(db, `${origNode}/${id}/uid`)).catch(() => null);
                    ownerUid = snap && snap.exists() ? snap.val() : '';
                }
                await moveItemToTrash(origNode, id, 'manual_delete');
                if (ownerUid && ownerUid !== 'deleted_user' && ownerUid !== currentUser?.uid) {
                    await push(ref(db, `notifications/${ownerUid}`), {
                        type: 'deleted', title: String(title || 'Item').slice(0, 160), reason: String(reason || '').slice(0, 300), time: serverTimestamp(), read: false
                    }).catch(() => window.showToast(t('Item terhapus, tapi pesan ke pengunggah gagal dikirim.', 'Item removed, but the message to the uploader failed.'), 'error'));
                    chatRemovalReason(ownerUid, title, reason, false);
                }
                window.showToast(t(`"${title}" dipindahkan ke Sampah (30 hari).`, `"${title}" moved to Trash (30 days).`), 'success');
            } else {
                if (origNode === 'items_pending') {
                    await remove(ref(db, `items_pending/${id}`));
                } else {
                    await remove(ref(db, `items_public/${id}`));
                }
                window.showModalAlert(t('Item berhasil dihapus.', 'Item deleted successfully.'));
            }
            if (window.loadMyContent) window.loadMyContent();
        } catch (e) {
            window.showModalAlert(e?.isAdminWriteError ? e.message : t('Gagal menghapus item.', 'Failed deleting item.'));
        }
    };
    if (isAdminSoft) askDeleteReason(title, run);
    else window.showModalConfirm(confirmText, () => run(''));
};

// Alasan admin juga dikirim sebagai chat, supaya pengunggah bisa membalas
function chatRemovalReason(uid, title, reason, rejected) {
    if (!uid || uid === 'deleted_user' || uid === 'system' || uid === currentUser?.uid) return;
    const head = rejected ? t('Item kamu ditolak', 'Your item was rejected') : t('Item kamu dihapus', 'Your item was removed');
    window.stecyAdminChat?.(uid, `${head}: "${String(title || 'Item').slice(0, 120)}"\n${t('Alasan', 'Reason')}: ${String(reason || '-').slice(0, 300)}`)
        .catch(() => window.showToast(t('Chat ke pengunggah gagal dikirim.', 'The chat message could not be sent.'), 'error'));
}

// Admin wajib menulis alasan; alasannya dikirim ke pengunggah lewat notifikasi
function askDeleteReason(title, onSend) {
    const box = document.createElement('div');
    box.className = 'reason-overlay';
    box.innerHTML = `<div class="reason-card">
        <b>${t('Hapus item', 'Remove item')}</b>
        <p>${escapeHtml(title || 'Item')}</p>
        <div class="reason-chips"></div>
        <textarea class="input-field text-selectable" rows="3" maxlength="300" placeholder="${t('Alasan yang akan dibaca pengunggah', 'Reason the uploader will read')}"></textarea>
        <small>${t('Item pindah ke Sampah (bisa dipulihkan 30 hari).', 'The item goes to Trash (restorable for 30 days).')}</small>
        <div class="reason-actions"><button type="button" class="btn btn-secondary" data-no>${t('Batal', 'Cancel')}</button><button type="button" class="btn btn-danger" data-yes disabled>${t('Hapus dan kirim', 'Remove and send')}</button></div>
    </div>`;
    const area = box.querySelector('textarea'), yes = box.querySelector('[data-yes]');
    const check = () => { yes.disabled = area.value.trim().length < 4; };
    ['Link download rusak', 'Konten duplikat', 'Bukan karya sendiri tanpa sumber', 'File bermasalah atau berbahaya', 'Melanggar aturan komunitas'].forEach((text) => {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.textContent = text;
        chip.onclick = () => { area.value = text; check(); };
        box.querySelector('.reason-chips').append(chip);
    });
    area.oninput = check;
    box.querySelector('[data-no]').onclick = () => box.remove();
    yes.onclick = () => { const reason = area.value.trim(); box.remove(); onSend(reason); };
    document.body.append(box);
}

function applyEditModalCategoryUI(cat) {
    const cleanCat = categoryOptions.includes(cat) ? cat : 'Mod';
    const isSrv = cleanCat === 'Server';

    const catTextWrap = document.getElementById('edit-category-text-wrap');
    if (catTextWrap) catTextWrap.innerHTML = `${getSafeIcon(cleanCat)} <span>${escapeHtml(cleanCat)}</span>`;

    const srvGroup = document.getElementById('edit-server-fields');
    const fileGroup = document.getElementById('edit-file-url-group');
    const imgFileInput = document.getElementById('edit-file-img');
    const imgLbl = document.getElementById('edit-img-url-label');

    // Sembunyikan bidang yang tidak relevan TANPA membuang nilai input sampai disimpan!
    if (srvGroup) srvGroup.classList.toggle('hidden', !isSrv);
    if (fileGroup) fileGroup.classList.toggle('hidden', isSrv);
    const dlWrap = document.getElementById('edit-admin-download-count-wrap');
    if (dlWrap) dlWrap.classList.toggle('hidden', !(isAdmin && adminModeActive && !isSrv));
    if (imgFileInput) {
        imgFileInput.accept = isSrv ? 'image/*,video/mp4,video/webm' : 'image/jpeg,image/png,image/webp';
    }
    if (imgLbl) {
        imgLbl.textContent = isSrv
            ? (currentLang === 'id' ? 'Banner Server (Max 8MB, 468x60):' : 'Server Banner (Max 8MB, 468x60):')
            : (currentLang === 'id' ? 'URL Gambar Preview (Max 5MB):' : 'Preview Image URL (Max 5MB):');
    }
}

async function applyLocalFileToEditField(file, kind) {
    if (!file) return;
    const cat = (document.getElementById('edit-item-category')?.value || 'Mod').trim();
    const isSrv = cat === 'Server';

    if (kind === 'img') {
        const maxMB = isSrv ? (uploadLimitsConfig.maxServerBannerMB || 8) : (uploadLimitsConfig.maxImageMB || 5);
        const allowed = isSrv
            ? (file.type.startsWith('image/') || file.type === 'video/mp4' || file.type === 'video/webm')
            : file.type.startsWith('image/');
        if (!allowed) {
            window.showModalAlert(t('Format gambar tidak didukung untuk kategori ini.', 'Unsupported image format for this category.'));
            return;
        }
        if (file.size > maxMB * 1024 * 1024) {
            window.showModalAlert(t(`Terlalu besar (maks ${maxMB}MB), gunakan link gambar.`, `Too large (max ${maxMB}MB), use an image link.`));
            return;
        }
    } else {
        const maxFileMB = uploadLimitsConfig.maxFileMB || 5;
        const isApk = file.name.toLowerCase().endsWith('.apk');
        if (!isApk && !UPLOAD_EXTS.includes(fileExtOf(file.name))) { window.showModalAlert(t(EXT_MESSAGE, 'Rejected. Only .zip, .modpkg or .js files.')); return; }
        if (isApk || file.size > maxFileMB * 1024 * 1024) {
            window.showModalAlert(t(`Terlalu besar (maks ${maxFileMB}MB / APK), gunakan link download.`, `Too large (max ${maxFileMB}MB / APK), use a download link.`));
            return;
        }
    }

    const el = document.getElementById(kind === 'img' ? 'edit-img-url' : 'edit-file-url');
    const urlRow = document.getElementById(kind === 'img' ? 'edit-img-url-row' : 'edit-file-url-row');
    const card = document.getElementById(kind === 'img' ? 'edit-img-attachment-card' : 'edit-file-attachment-card');
    if (urlRow) urlRow.classList.remove('hidden');
    if (card) card.classList.add('hidden');
    if (el) el.value = t('Membaca file...', 'Reading file...');

    try {
        const memCopy = await readFileIntoMemoryCopy(file, () => {});
        const dlUrl = await uploadBinaryToFirebaseStorage(
            memCopy.blob,
            kind === 'img' ? 'previews' : 'items',
            memCopy.name,
            (pct) => { if (el) el.value = t(`Mengirim... ${pct}%`, `Uploading... ${pct}%`); }
        );
        if (el) el.value = dlUrl;
        if (kind === 'file') {
            const fInfo = extractFileInfoFromUrlOrName(memCopy.name);
            const fnEl = document.getElementById('edit-file-name');
            const feV = document.getElementById('edit-file-ext-value');
            const feT = document.getElementById('edit-file-ext-text');
            if (fnEl) fnEl.value = memCopy.name;
            if (fInfo.fileExt) {
                if (feV) feV.value = fInfo.fileExt;
                if (feT) feT.textContent = `.${fInfo.fileExt}`;
            }
        }
        window.syncEditMediaFieldDisplay(kind);
    } catch (err) {
        if (el) el.value = '';
        window.syncEditMediaFieldDisplay(kind);
        window.showModalAlert(getFriendlyUploadError(err));
    }
}

window.handleEditFileSelect = (e, kind) => {
    const file = e.target.files && e.target.files[0];
    if (e && e.target) e.target.value = '';
    if (file) applyLocalFileToEditField(file, kind);
};

window.handleEditDrop = (e, kind, zoneEl) => {
    e.preventDefault();
    e.stopPropagation();
    const z = zoneEl || e.currentTarget;
    if (z) z.classList.remove('is-drag-over');
    try {
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) applyLocalFileToEditField(file, kind);
    } finally {
        ScrollLock.clearAllDragStates();
    }
};

window.openAdminEdit = (id) => {
    const item = globalAllItems.find(i => String(i.id) === String(id));
    if (!item) return;

    const origCat = categoryOptions.includes(item.category) ? item.category : 'Mod';
    const isSrv = origCat === 'Server';

    document.getElementById('edit-item-id').value = id;
    document.getElementById('edit-item-orig-category').value = origCat;
    document.getElementById('edit-item-category').value = origCat;
    document.getElementById('edit-title').value = item.title || '';
    document.getElementById('edit-desc').value = item.desc_id || item.desc || '';
    document.getElementById('edit-img-url').value = item.url_img || '';
    document.getElementById('edit-file-url').value = isSrv ? '' : (item.url_file || '');

    // Tampilkan pemilih Kategori HANYA untuk Admin aktif
    const catWrap = document.getElementById('edit-admin-category-wrap');
    if (catWrap) catWrap.classList.toggle('hidden', !(isAdmin && adminModeActive));
    const dlWrap = document.getElementById('edit-admin-download-count-wrap');
    const dlInput = document.getElementById('edit-download-count');
    if (dlWrap) dlWrap.classList.toggle('hidden', !(isAdmin && adminModeActive && !isSrv));
    if (dlInput) dlInput.value = String(Math.max(0, Math.floor(Number(item.downloadCount) || 0)));

    // Versi MCPE
    const verVal = (item.version && item.version.trim()) ? item.version.trim() : '0.15.10';
    const vInput = document.getElementById('edit-version-value');
    const vText = document.getElementById('edit-version-text');
    if (vInput) vInput.value = verVal;
    if (vText) vText.textContent = verVal;

    // Field file non-server (selalu diisi agar perpindahan Server <-> Non-Server menjaga data)
    const fnEl = document.getElementById('edit-file-name');
    const feV = document.getElementById('edit-file-ext-value');
    const feT = document.getElementById('edit-file-ext-text');
    const rInfo = isSrv ? { downloadName: '', fileExt: '' } : resolveItemDownloadInfo(item, item.url_file);
    if (fnEl) fnEl.value = item.fileName || rInfo.downloadName || '';
    if (feV) feV.value = item.fileExt || rInfo.fileExt || '';
    if (feT) feT.textContent = (item.fileExt || rInfo.fileExt) ? `.${item.fileExt || rInfo.fileExt}` : 'Auto';

    // Field server (selalu diisi agar perpindahan kategori menjaga data)
    const ipEl = document.getElementById('edit-server-ip');
    const portEl = document.getElementById('edit-server-port');
    const sdEl = document.getElementById('edit-server-short-desc');
    const scEl = document.getElementById('edit-server-short-desc-counter');
    const cValEl = document.getElementById('edit-server-country-value');
    const cWrap = document.getElementById('edit-country-text-wrap');
    if (ipEl) ipEl.value = item.server_ip || '';
    if (portEl) portEl.value = item.server_port || '19132';
    if (sdEl) sdEl.value = item.desc_short || '';
    if (scEl) scEl.textContent = `${(item.desc_short || '').length}/100`;
    const srvCountry = (item.country && flagIcons[item.country]) ? item.country : 'Indonesia';
    if (cValEl) cValEl.value = srvCountry;
    if (cWrap) cWrap.innerHTML = `<img src="https://flagcdn.com/${flagIcons[srvCountry]}.svg" style="width:20px; height:15px; object-fit:contain; border-radius:2px;"> <span>${srvCountry}</span>`;

    applyEditModalCategoryUI(origCat);
    window.syncEditMediaFieldDisplay('img');
    window.syncEditMediaFieldDisplay('file');
    updateLinkDetectBar('admin_edit', document.getElementById('edit-file-url')?.value || '');
    window.openDialog('dialog-edit-admin');
};

async function executeAdminEditSave(id, origItem, origCat, newCat, payload, rawBlobData) {
    const btn = document.getElementById('btn-save-admin-edit');
    setButtonLoading(btn, true, currentLang === 'id' ? 'Menyimpan...' : 'Saving...');
    TopLoader.start();
    try {
        // Pisahkan data URL file besar (> 120KB) ke node items_files/{id} via update() agar daftar item tetap ringan
        if (rawBlobData) {
            const filesPatch = {
                [`items_files/${id}/uid`]: origItem?.uid || currentUser.uid,
                [`items_files/${id}/fileName`]: payload.fileName || '',
                [`items_files/${id}/fileExt`]: payload.fileExt || '',
                [`items_files/${id}/fileData`]: rawBlobData,
                [`items_files/${id}/updatedAt`]: Date.now()
            };
            if (isAdmin && adminModeActive) {
                await adminWrite('Simpan Lampiran File (items_files)', filesPatch);
            } else {
                await update(ref(db), filesPatch);
            }
            payload.url_file = `file://items_files/${id}`;
        }

        const imgReplaced = !!origItem?.hasFullImg && !!payload.url_img && payload.url_img !== origItem.url_img;
        if (imgReplaced) payload.hasFullImg = false;

        const rootPatch = {};
        Object.entries(payload).forEach(([k, v]) => {
            rootPatch[`items_public/${id}/${k}`] = v;
        });

        const categoryChanged = isAdmin && adminModeActive && newCat !== origCat;
        const adminChangedDl = isAdmin && adminModeActive && typeof payload.downloadCount === 'number' && payload.downloadCount !== Math.max(0, Math.floor(Number(origItem?.downloadCount) || 0));
        if (isAdmin && adminModeActive) {
            await adminWrite(categoryChanged ? 'Ubah Kategori & Edit Item' : 'Edit Item / Ganti Link', rootPatch);
        } else {
            await update(ref(db, `items_public/${id}`), payload);
        }

        if (adminChangedDl) {
            const dlLogKey = push(ref(db, 'auditLogs')).key;
            await adminWrite('Catat Audit Koreksi DownloadCount', {
                [`auditLogs/${dlLogKey}`]: {
                    adminUid: currentUser.uid,
                    adminName: currentUsername || 'Admin',
                    targetUid: origItem?.uid || '',
                    itemId: id,
                    action: 'edit_download_count',
                    details: `${origItem?.title || id}: ${Math.max(0, Math.floor(Number(origItem?.downloadCount) || 0))} -> ${payload.downloadCount}`,
                    at: serverTimestamp()
                }
            }).catch(() => {});
        }
        // Catat auditLogs & kirim notifikasi ke uploader jika kategori diubah oleh Admin
        if (categoryChanged) {
            const logKey = push(ref(db, 'auditLogs')).key;
            await adminWrite('Catat Audit Ubah Kategori', {
                [`auditLogs/${logKey}`]: {
                    adminUid: currentUser.uid,
                    adminName: currentUsername || 'Admin',
                    targetUid: origItem?.uid || '',
                    itemId: id,
                    oldCategory: origCat,
                    newCategory: newCat,
                    action: 'change_category',
                    details: `${origItem?.title || id}: ${origCat} -> ${newCat}`,
                    at: serverTimestamp()
                }
            }).catch(() => {});

            if (origItem && origItem.uid && origItem.uid !== 'deleted_user') {
                const notifKey = push(ref(db, `notifications/${origItem.uid}`)).key;
                await adminWrite('Notifikasi Ubah Kategori', {
                    [`notifications/${origItem.uid}/${notifKey}`]: {
                        type: 'category_changed',
                        itemId: id,
                        title: String(payload.title || origItem.title || 'Item').slice(0, 140),
                        reason: `Kategori item kamu diubah admin menjadi ${newCat}`,
                        time: serverTimestamp(),
                        read: false
                    }
                }).catch(() => {});
            }
        }

        if (imgReplaced) await set(ref(db, `items_files/${id}/imgData`), null).catch(() => {});

        window.closeDialog('dialog-edit-admin');
        window.showModalAlert(
            categoryChanged
                ? (currentLang === 'id' ? `Kategori item berhasil diubah dari ${origCat} ke ${newCat}!` : `Item category changed from ${origCat} to ${newCat}!`)
                : (currentLang === 'id' ? 'Perubahan berhasil disimpan!' : 'Changes saved successfully!')
        );
    } catch (e) {
        window.showModalAlert(e?.isAdminWriteError ? e.message : (currentLang === 'id' ? 'Gagal memperbarui item. Periksa izin dan data Anda.' : 'Failed to update item. Please check permissions and data.'));
    } finally {
        setButtonLoading(btn, false);
        TopLoader.done();
    }
}

window.saveAdminEdit = async () => {
    const id = document.getElementById('edit-item-id').value;
    const origItem = globalAllItems.find(i => String(i.id) === String(id)) || null;
    const origCat = (document.getElementById('edit-item-orig-category')?.value || origItem?.category || 'Mod').trim();
    const rawNewCat = (document.getElementById('edit-item-category')?.value || origCat).trim();
    const newCat = (isAdmin && adminModeActive && categoryOptions.includes(rawNewCat)) ? rawNewCat : origCat;
    const isSrv = newCat === 'Server';

    const title = sanitizePlainText(document.getElementById('edit-title').value || '', 120);
    const desc = sanitizePlainText(document.getElementById('edit-desc').value || '', 1500);
    const version = (document.getElementById('edit-version-value')?.value || origItem?.version || '0.15.10').trim();
    const imgUrl = (document.getElementById('edit-img-url').value || '').trim();
    const fileUrl = isSrv ? '#' : (document.getElementById('edit-file-url').value || '').trim();

    if (safeIsTempHostUrl(imgUrl) || (!isSrv && safeIsTempHostUrl(fileUrl))) {
        window.showModalAlert(TEMP_HOST_ERROR_MESSAGE);
        return;
    }
    const imageUnchanged = !!imgUrl && imgUrl === String(origItem?.url_img || '').trim();
    if (!title || !desc || !version || !(imageUnchanged || isSafeMediaOrFileUrl(imgUrl))) {
        window.showModalAlert(currentLang === 'id'
            ? 'Judul, versi, deskripsi, dan gambar preview/banner yang valid wajib diisi.'
            : 'Title, version, description, and a valid preview image/banner are required.');
        return;
    }

    const payload = {
        title: title,
        version: version,
        desc_id: desc,
        url_img: imgUrl,
        url_file: fileUrl,
        linkStatus: 'active',
        linkFailCount: 0,
        linkLastError: null,
        linkCheckedAt: Date.now(),
        isHidden: false
    };

    if (isAdmin && adminModeActive && newCat !== origCat) {
        payload.category = newCat;
    }
    let dlCountChangedByAdmin = false;
    let origDlCount = Math.max(0, Math.floor(Number(origItem?.downloadCount) || 0));
    if (isAdmin && adminModeActive && !isSrv) {
        const rawDlVal = document.getElementById('edit-download-count')?.value;
        if (rawDlVal !== undefined && rawDlVal !== '') {
            const parsedDl = Math.max(0, Math.floor(Number(rawDlVal)));
            if (Number.isFinite(parsedDl) && parsedDl !== origDlCount) {
                payload.downloadCount = parsedDl;
                dlCountChangedByAdmin = true;
            }
        }
    }

    let rawBlobData = null;

    if (isSrv) {
        const srvIp = (document.getElementById('edit-server-ip')?.value || '').trim();
        const srvPort = (document.getElementById('edit-server-port')?.value || '19132').trim();
        const srvCountry = (document.getElementById('edit-server-country-value')?.value || 'Indonesia').trim();
        if (!srvIp || !srvPort) {
            window.showModalAlert(currentLang === 'id'
                ? 'Untuk kategori Server, IP Server, Port, Versi, dan Banner wajib diisi.'
                : 'For Server category, Server IP, Port, Version, and Banner are required.');
            return;
        }
        payload.server_ip = srvIp;
        payload.server_port = srvPort;
        payload.country = flagIcons[srvCountry] ? srvCountry : 'Indonesia';
        const editShortDesc = sanitizePlainText(document.getElementById('edit-server-short-desc')?.value || '', 100);
        payload.desc_short = editShortDesc || null;
        payload.fileName = null;
        payload.fileExt = null;
    } else {
        if (!isSafeMediaOrFileUrl(fileUrl) || !isValidDownloadUrl(fileUrl)) {
            window.showModalAlert(currentLang === 'id'
                ? 'URL atau file download yang valid wajib diisi untuk kategori non-Server.'
                : 'A valid download URL or file is required for non-Server categories.');
            return;
        }
        const editExt = normalizeFileExt(document.getElementById('edit-file-ext-value')?.value || '') || extractFileInfoFromUrlOrName(fileUrl).fileExt;
        const editNameRaw = (document.getElementById('edit-file-name')?.value || '').trim();
        const before = globalAllItems.find(i => String(i.id) === String(document.getElementById('edit-item-id')?.value));
        if (editExt && fileUrl !== (before?.url_file || '') && !extsFor(document.getElementById('edit-item-category')?.value || 'Mod').includes(editExt)) {
            window.showModalAlert(EXT_MESSAGE);
            return;
        }
        if (!editExt || !editNameRaw) {
            window.showModalAlert(currentLang === 'id'
                ? 'Nama File Asli dan Ekstensi wajib diisi untuk kategori non-Server.'
                : 'Original File Name and Extension are required for non-Server categories.');
            return;
        }
        const base = editNameRaw.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9._ -]/g, '_').trim().replace(/\s+/g, '_').slice(0, 90) || 'file_stecymaster';
        payload.fileExt = editExt;
        payload.fileName = `${base}.${editExt}`;
        if (origCat === 'Server') {
            payload.server_ip = null;
            payload.server_port = null;
            payload.desc_short = null;
        }
        if (fileUrl.startsWith('data:') && fileUrl.length > 120000) {
            rawBlobData = fileUrl;
        }
    }

    if (isAdmin && adminModeActive && newCat !== origCat) {
        const confirmText = currentLang === 'id'
            ? `Ubah kategori dari ${origCat} ke ${newCat}?`
            : `Change category from ${origCat} to ${newCat}?`;
        window.showModalConfirm(confirmText, () => {
            executeAdminEditSave(id, origItem, origCat, newCat, payload, rawBlobData);
        });
        return;
    }

    await executeAdminEditSave(id, origItem, origCat, newCat, payload, rawBlobData);
};

const COMMENT_MAX_LEN = 160;
let activeReplyTarget = null; // { parentId, replyToUid, replyToUsername, depth }

window.updateCommentCounter = (inputId, counterId) => {
    const inEl = document.getElementById(inputId);
    const cEl = document.getElementById(counterId);
    if (!inEl) return;
    const maxLen = getActiveCommentMaxLen();
    inEl.setAttribute('maxlength', String(maxLen));
    if (inEl.value.length > maxLen) inEl.value = inEl.value.slice(0, maxLen);
    if (cEl) cEl.innerText = `${inEl.value.length}/${maxLen}`;
    // Auto-resize textarea dari 2 baris secara halus saat mengetik
    inEl.style.height = 'auto';
    const nextH = Math.min(Math.max(inEl.scrollHeight, 46), 140);
    inEl.style.height = nextH + 'px';
    inEl.style.overflowY = inEl.scrollHeight > 140 ? 'auto' : 'hidden';
};

const expandedReplyRoots = new Set();
let activeArticleReplyTarget = null;

window.toggleCommentExpand = (btn) => {
    if (!btn) return;
    const textEl = btn.previousElementSibling;
    if (!textEl) return;
    const isExp = textEl.classList.toggle('expanded');
    btn.textContent = isExp ? 'Sembunyikan' : 'Selengkapnya';
};

window.toggleReplyThread = (rootId, totalCount) => {
    const threadEl = document.getElementById(`reply-thread-${rootId}`);
    const pillEl = document.getElementById(`reply-pill-${rootId}`);
    if (!threadEl || !pillEl) return;
    const willOpen = !expandedReplyRoots.has(rootId);
    if (willOpen) expandedReplyRoots.add(rootId);
    else expandedReplyRoots.delete(rootId);

    threadEl.classList.toggle('hidden', !willOpen);
    pillEl.setAttribute('aria-expanded', String(willOpen));
    const span = pillEl.querySelector('span');
    if (span) span.textContent = willOpen ? `Sembunyikan balasan` : `+${totalCount} balasan`;
    if (willOpen) {
        const firstRep = threadEl.querySelector('.comment-reply-flat-row');
        if (firstRep) firstRep.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
};

window.scrollToAndHighlightComment = (targetCommentId) => {
    if (!targetCommentId) return;
    const el = document.querySelector(`[data-comment-id="${CSS.escape(String(targetCommentId))}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('comment-highlight-flash');
    void el.offsetWidth;
    el.classList.add('comment-highlight-flash');
    setTimeout(() => el.classList.remove('comment-highlight-flash'), 1550);
};

window.startReplyComment = (commentId, rootParentId, targetUid, targetUsername, targetExcerpt = '') => {
    if (!currentUser) {
        window.showModalAlert(currentLang === 'id' ? 'Silakan masuk untuk membalas komentar.' : 'Please login to reply to comments.');
        return;
    }
    activeReplyTarget = {
        parentId: rootParentId || commentId,
        replyToCommentId: commentId,
        replyToUid: targetUid || '',
        replyToUsername: targetUsername || 'User'
    };
    const banner = document.getElementById('comment-reply-banner');
    const bannerText = document.getElementById('comment-reply-banner-text');
    if (bannerText) bannerText.textContent = `Membalas @${activeReplyTarget.replyToUsername}`;
    if (banner) banner.classList.remove('hidden');

    const inputEl = document.getElementById('new-comment-text');
    if (inputEl) {
        inputEl.focus();
        inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
};

window.cancelReplyComment = () => {
    activeReplyTarget = null;
    const banner = document.getElementById('comment-reply-banner');
    if (banner) banner.classList.add('hidden');
};

window.startArticleReplyComment = (commentId, rootParentId, targetUid, targetUsername) => {
    if (!currentUser) {
        window.showModalAlert('Silakan masuk untuk membalas komentar.');
        return;
    }
    activeArticleReplyTarget = {
        parentId: rootParentId || commentId,
        replyToCommentId: commentId,
        replyToUid: targetUid || '',
        replyToUsername: targetUsername || 'User'
    };
    const banner = document.getElementById('article-comment-reply-banner');
    const bannerText = document.getElementById('article-comment-reply-banner-text');
    if (bannerText) bannerText.textContent = `Membalas @${activeArticleReplyTarget.replyToUsername}`;
    if (banner) banner.classList.remove('hidden');
    document.getElementById('article-comment-input')?.focus();
};

window.cancelArticleReplyComment = () => {
    activeArticleReplyTarget = null;
    document.getElementById('article-comment-reply-banner')?.classList.add('hidden');
};

const trashIconSVG = `<svg class="icon" style="width:13px !important; height:13px !important;" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`;
const replyIconSVG = `<svg class="icon" style="width:13px !important; height:13px !important;" viewBox="0 0 24 24"><polyline points="9 17 4 12 9 7"></polyline><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path></svg>`;

let globalProfilesCache = {};

async function resolveCommentAuthorProfile(uid, fallbackName) {
    let avatarUrl = generateDefaultAvatar(fallbackName);
    let profObj = allProfilesMap[uid] || globalProfilesCache[uid] || null;
    if (profObj) {
        avatarUrl = profObj.avatar || avatarUrl;
    } else if (uid) {
        try {
            const pSnap = await withTimeout(get(ref(db, `profiles/${uid}`)), 800);
            if (pSnap.exists()) {
                profObj = pSnap.val();
                globalProfilesCache[uid] = profObj;
                allProfilesMap[uid] = profObj;
                avatarUrl = profObj.avatar || avatarUrl;
            }
        } catch (e) {}
    }
    return {
        avatarUrl,
        roleBadge: renderEquippedBadgeForProfile(profObj, 'sm', uid),
        verifiedBadge: ''
    };
}

function resolveRootIdForComment(c, byId) {
    let cur = c;
    const seen = new Set();
    while (cur && cur.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = byId.get(cur.parentId);
    }
    return cur ? cur.id : c.id;
}

async function renderFlatCommentsInto(listEl, commentNodeKey, allComments, isArticleMode = false) {
    if (!listEl) return;
    if (!allComments || allComments.length === 0) {
        listEl.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; padding:12px 0;">${currentLang === 'id' ? 'Belum ada komentar.' : 'No comments yet.'}</p>`;
        return;
    }

    const byId = new Map(allComments.map(c => [c.id, c]));
    const need = [...new Set(allComments.map(c => c.uid).filter(u => u && !allProfilesMap[u] && !globalProfilesCache[u]))];
    await Promise.allSettled(need.map(async (u) => {
        const s = await withTimeout(get(ref(db, `profiles/${u}`)), 2500);
        if (s.exists()) globalProfilesCache[u] = allProfilesMap[u] = s.val();
    }));
    const repliesByRoot = new Map();
    const rootComments = [];

    allComments.forEach(c => {
        if (c.parentId && byId.has(c.parentId)) {
            const rootId = resolveRootIdForComment(c, byId);
            if (!repliesByRoot.has(rootId)) repliesByRoot.set(rootId, []);
            repliesByRoot.get(rootId).push(c);
        } else {
            rootComments.push(c);
        }
    });

    rootComments.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    const replyFnName = isArticleMode ? 'startArticleReplyComment' : 'startReplyComment';

    const buildBodyBubble = (text, mentionUser = '') => {
        const raw = String(text || '');
        const needsClamp = raw.length > 140 || raw.split('\n').length > 4;
        const mentionHtml = mentionUser ? `<span class="comment-reply-mention-inline">@${escapeHtml(mentionUser)}</span>` : '';
        return `
            <div class="comment-bubble">
                <div class="comment-text-clamped">${mentionHtml}${escapeHtml(raw)}</div>
                ${needsClamp ? `<button type="button" class="btn-comment-more" onclick="window.toggleCommentExpand(this)">Selengkapnya</button>` : ''}
            </div>`;
    };

    const ownerItem = isArticleMode ? null : globalAllItems.find(i => String(i.id) === String(commentNodeKey));
    const ownerUid = isArticleMode
        ? (dynamicArticlesList.find(a => 'article_' + String(a.id).replace(/[^a-zA-Z0-9_-]/g, '') === commentNodeKey) || {}).authorUid
        : (ownerItem && ownerItem.uid);
    const collabUids = collabList(ownerItem).map(c => c.uid);
    const roleTag = (uid) => {
        if (uid && uid === ownerUid) return `<span class="comment-role-tag owner">${currentLang === 'id' ? 'Pembuat' : 'Creator'}</span>`;
        if (uid && collabUids.includes(uid)) return `<span class="comment-role-tag collab">${currentLang === 'id' ? 'Kolaborator' : 'Collaborator'}</span>`;
        return '';
    };
    const ownerAvatar = ownerUid ? (await resolveCommentAuthorProfile(ownerUid, 'C')).avatarUrl : '';
    const loveBtn = (c) => {
        const likes = c.likes || {};
        const count = Object.keys(likes).length;
        const mine = !!(currentUser && likes[currentUser.uid]);
        const fromCreator = !!(ownerUid && likes[ownerUid]);
        // gaya "love dari creator": foto pembuat dengan hati merah kecil
        const creatorLove = fromCreator ? `<span class="creator-love" title="${currentLang === 'id' ? 'Disukai pembuat' : 'Loved by creator'}"><img src="${escapeHtml(ownerAvatar)}" alt=""><svg viewBox="0 0 24 24"><path d="M12 21s-9-5.7-9-12a5 5 0 0 1 9-3 5 5 0 0 1 9 3c0 6.3-9 12-9 12z"/></svg></span>` : '';
        return `<button type="button" class="comment-inline-action comment-love${mine ? ' loved' : ''}" aria-pressed="${mine}" aria-label="Love" onclick="window.toggleCommentLove('${commentNodeKey}', '${c.id}')"><svg class="icon" viewBox="0 0 24 24"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/></svg> <span>${count || ''}</span></button>${creatorLove}`;
    };

    let htmlBuf = '';
    for (const rootC of rootComments) {
        const { avatarUrl, roleBadge, verifiedBadge } = await resolveCommentAuthorProfile(rootC.uid, rootC.username);
        const isOwner = currentUser && (currentUser.uid === rootC.uid || isAdmin);
        const safeUnameArg = String(rootC.username || 'User').replace(/'/g, "\\'");
        const safeUidArg = String(rootC.uid || '').replace(/'/g, "\\'");

        const replyBtnHtml = currentUser
            ? `<button type="button" class="comment-inline-action" onclick="window.${replyFnName}('${rootC.id}', '${rootC.id}', '${safeUidArg}', '${safeUnameArg}')">${replyIconSVG} <span>Balas</span></button>`
            : '';
        const deleteBtnHtml = isOwner
            ? `<button type="button" class="comment-inline-action danger" onclick="window.deleteComment('${commentNodeKey}', '${rootC.id}')">${trashIconSVG} <span>Hapus</span></button>`
            : '';

        const flatReplies = (repliesByRoot.get(rootC.id) || [])
            .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));

        let pillAndRepliesHtml = '';
        if (flatReplies.length > 0) {
            const isOpen = expandedReplyRoots.has(rootC.id);
            let repRowsHtml = '';
            for (const rep of flatReplies) {
                const repProf = await resolveCommentAuthorProfile(rep.uid, rep.username);
                const repIsOwner = currentUser && (currentUser.uid === rep.uid || isAdmin);
                const rUnameArg = String(rep.username || 'User').replace(/'/g, "\\'");
                const rUidArg = String(rep.uid || '').replace(/'/g, "\\'");
                const mentionTarget = rep.replyToUsername || '';
                const repReplyBtn = currentUser
                    ? `<button type="button" class="comment-inline-action" onclick="window.${replyFnName}('${rep.id}', '${rootC.id}', '${rUidArg}', '${rUnameArg}')">${replyIconSVG} <span>Balas</span></button>`
                    : '';
                const repDelBtn = repIsOwner
                    ? `<button type="button" class="comment-inline-action danger" onclick="window.deleteComment('${commentNodeKey}', '${rep.id}')">${trashIconSVG} <span>Hapus</span></button>`
                    : '';
                repRowsHtml += `
                <div class="comment-reply-flat-row" data-comment-id="${rep.id}">
                    <img src="${repProf.avatarUrl}" class="comment-avatar" loading="lazy" decoding="async" alt="${escapeHtml(rep.username)}">
                    <div class="comment-body-col">
                        <div class="comment-meta-top">
                            <div class="comment-name-group">
                                <span class="comment-author">${escapeHtml(rep.username)}</span>${roleTag(rep.uid)}${repProf.verifiedBadge}${repProf.roleBadge}
                            </div>
                            <span class="comment-date">${formatDate(rep.createdAt)}</span>
                        </div>
                        ${buildBodyBubble(rep.text, mentionTarget)}
                        <div class="comment-actions-row">${loveBtn(rep)}${repReplyBtn}${repDelBtn}</div>
                    </div>
                </div>`;
            }

            pillAndRepliesHtml = `
                <button type="button" id="reply-pill-${rootC.id}" class="comment-replies-pill" aria-expanded="${isOpen}" onclick="window.toggleReplyThread('${rootC.id}', ${flatReplies.length})">
                    ${replyIconSVG}<span>${isOpen ? 'Sembunyikan balasan' : `+${flatReplies.length} balasan`}</span>
                </button>
                <div id="reply-thread-${rootC.id}" class="comment-replies-flat ${isOpen ? '' : 'hidden'}">${repRowsHtml}</div>`;
        }

        htmlBuf += `
        <div class="comment-item" data-comment-id="${rootC.id}">
            <div class="comment-row-layout">
                <img src="${avatarUrl}" class="comment-avatar" loading="lazy" decoding="async" alt="${escapeHtml(rootC.username)}">
                <div class="comment-body-col">
                    <div class="comment-meta-top">
                        <div class="comment-name-group">
                            <span class="comment-author">${escapeHtml(rootC.username)}</span>${roleTag(rootC.uid)}${verifiedBadge}${roleBadge}
                        </div>
                        <span class="comment-date">${formatDate(rootC.createdAt)}</span>
                    </div>
                    ${buildBodyBubble(rootC.text)}
                    <div class="comment-actions-row">${loveBtn(rootC)}${replyBtnHtml}${deleteBtnHtml}</div>
                    ${pillAndRepliesHtml}
                </div>
            </div>
        </div>`;
    }
    listEl.innerHTML = htmlBuf;
}

function loadComments(itemId) {
    const commentsList = document.getElementById('comments-list');
    if (!commentsList) return;
    commentsList.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px;" data-i18n="loading_comments">Memuat...</p>`;

    if (currentCommentRef) {
        try { off(currentCommentRef); } catch (e) {}
    }
    currentCommentRef = ref(db, `comments/${itemId}`);

    onValue(currentCommentRef, async (snapshot) => {
        const allComments = [];
        if (snapshot.exists()) {
            snapshot.forEach(child => {
                const val = child.val();
                if (val && typeof val === 'object') {
                    allComments.push({ id: child.key, ...val });
                }
            });
        }
        await renderFlatCommentsInto(commentsList, itemId, allComments, false);
    }, (err) => {
        console.warn('[comments]', err);
        commentsList.textContent = '';
        const retry = document.createElement('button');
        retry.type = 'button'; retry.className = 'btn'; retry.textContent = t('Komentar gagal dimuat. Coba Lagi', 'Comments failed to load. Try Again');
        retry.onclick = () => loadComments(itemId);
        commentsList.append(retry);
    });
}

let commentSending = false;
function lockCommentSend(on) {
    commentSending = on;
    document.querySelectorAll('.btn-send-comment').forEach(b => { b.disabled = on; });
}

window.postComment = async () => {
    if (commentSending) return;
    if (!currentUser || !currentDetailItemId) return;
    const tEl = document.getElementById('new-comment-text');
    if (!tEl) return;
    const txt = sanitizePlainText(tEl.value || '', getActiveCommentMaxLen());
    if (!txt) return;

    const now = Date.now();
    if (now - lastCommentTime < 8000) {
        window.showModalAlert(currentLang === 'id' ? "Tunggu beberapa detik sebelum berkomentar lagi." : "Wait a few seconds before commenting again.");
        return;
    }

    const replySnapshot = activeReplyTarget ? { ...activeReplyTarget } : null;
    // Kosongkan form saat itu juga supaya tidak dikirim berkali-kali
    lockCommentSend(true);
    tEl.value = '';
    tEl.style.height = '';
    window.updateCommentCounter('new-comment-text', 'new-comment-counter');
    try {
        const refC = push(ref(db, `comments/${currentDetailItemId}`));
        const commentPayload = {
            uid: currentUser.uid,
            username: currentUsername || 'User',
            text: txt,
            createdAt: serverTimestamp(),
            parentId: replySnapshot ? replySnapshot.parentId : null
        };
        if (replySnapshot) {
            commentPayload.replyToCommentId = replySnapshot.replyToCommentId || replySnapshot.parentId;
            commentPayload.replyToUid = replySnapshot.replyToUid || '';
            commentPayload.replyToUsername = replySnapshot.replyToUsername || '';
            commentPayload.replyToExcerpt = replySnapshot.replyToExcerpt || '';
            expandedReplyRoots.add(replySnapshot.parentId);
        }

        const updates = {};
        updates[`comments/${currentDetailItemId}/${refC.key}`] = commentPayload;
        updates[`users/${currentUser.uid}/lastCommentAt`] = serverTimestamp();
        await update(ref(db), updates);

        if (replySnapshot && replySnapshot.replyToUid && replySnapshot.replyToUid !== currentUser.uid) {
            const matchedItem = globalAllItems.find(i => String(i.id) === String(currentDetailItemId));
            const itemTitle = (matchedItem && matchedItem.title) ? matchedItem.title : 'Item';
            try {
                await push(ref(db, `notifications/${replySnapshot.replyToUid}`), {
                    type: 'comment_reply',
                    fromUid: currentUser.uid,
                    fromUsername: currentUsername || 'User',
                    itemId: currentDetailItemId,
                    title: itemTitle,
                    reason: txt,
                    time: serverTimestamp(),
                    read: false
                });
            } catch (notifErr) {}
        }

        lastCommentTime = now;
        tEl.style.height = '';
        tEl.style.overflowY = 'hidden';
        window.updateCommentCounter('new-comment-text', 'new-comment-counter');
        window.cancelReplyComment();
        setTimeout(() => window.scrollToAndHighlightComment(refC.key), 250);
    } catch (e) {
        if (!tEl.value) tEl.value = txt;
        window.showModalAlert(muteMessage(e) || (currentLang === 'id' ? 'Gagal mengirim komentar: ' : 'Failed posting comment: ') + (e && e.message ? e.message : ''));
    } finally {
        lockCommentSend(false);
    }
};

// Pesan jeda spam dari server (MUTED:<waktu selesai>)
function muteMessage(e) {
    const until = Number((/MUTED:(\d+)/.exec(e?.message || '') || [])[1]);
    if (!until) return '';
    const m = Math.max(1, Math.ceil((until - Date.now()) / 60000));
    const span = m >= 60 ? `${Math.floor(m / 60)} ${t('jam', 'h')} ${m % 60} ${t('menit', 'min')}` : `${m} ${t('menit', 'min')}`;
    return t(`Kamu dijeda karena spam. Bisa berkomentar lagi dalam ${span}.`, `Muted for spamming. You can comment again in ${span}.`);
}

window.toggleCommentLove = async (node, commentId) => {
    if (!currentUser) {
        window.showModalAlert(currentLang === 'id' ? 'Masuk dulu untuk menyukai komentar.' : 'Log in to love comments.');
        return;
    }
    const likeRef = ref(db, `comments/${node}/${commentId}/likes/${currentUser.uid}`);
    try {
        const snap = await get(likeRef);
        await set(likeRef, snap.exists() ? null : true);
    } catch (e) {
        window.showModalAlert(currentLang === 'id' ? 'Gagal menyimpan love.' : 'Could not save.');
    }
};

window.deleteComment = async (itemId, commentId) => {
    window.showModalConfirm(currentLang === 'id' ? "Yakin menghapus komentar ini?" : "Are you sure you want to delete this comment?", async () => {
        try {
            const snap = await get(ref(db, `comments/${itemId}`));
            const delPatch = { [`comments/${itemId}/${commentId}`]: null };
            if (snap.exists()) {
                snap.forEach(c => {
                    const v = c.val();
                    if (v && (v.parentId === commentId || v.replyToCommentId === commentId)) {
                        delPatch[`comments/${itemId}/${c.key}`] = null;
                    }
                });
            }
            await update(ref(db), delPatch);
        } catch (e) {
            window.showModalAlert('Gagal menghapus komentar.');
        }
    });
};

// ==========================================================
// SECURITY & INPUT SANITIZATION / RATE LIMITING
// ==========================================================
const ALLOWED_MEDIA_HOSTS = new Set([
  'files.catbox.moe',
  'mediafire.com',
  'www.mediafire.com',
  'download.mediafire.com',
  'drive.google.com',
  'docs.google.com',
  'pixeldrain.com',
  'i.ibb.co',
  'i.ibb.co.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
  'dropbox.com',
  'dl.dropboxusercontent.com',
  'www.dropbox.com',
  'flagcdn.com',
  'via.placeholder.com',
  'firebasestorage.googleapis.com',
  'stetecymasterfire.firebasestorage.app'
]);

const clientActionTimestamps = new Map();
function allowClientAction(actionKey, cooldownMs) {
  const now = Date.now();
  const prev = clientActionTimestamps.get(actionKey) || 0;
  if (now - prev < cooldownMs) return false;
  clientActionTimestamps.set(actionKey, now);
  return true;
}

function sanitizePlainText(raw, maxLen = 500) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/on\w+\s*=\s*(['"]).*?\1/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

function isSafeMediaOrFileUrl(val) {
  if (!val || typeof val !== 'string') return false;
  if (isStoredFileRefUrl(val)) return true;
  if (val.startsWith('/media/pub/')) return true; // file di penyimpanan sendiri
  if (val.startsWith('data:') && val.includes(';base64,')) {
    return true;
  }
  if (safeIsTempHostUrl(val)) return false;
  try {
    const u = new URL(val);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (ALLOWED_MEDIA_HOSTS.has(h)) return true;
    if (/^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i.test(h)) return true;
    if (/^download\d*\.mediafire\.com$/i.test(h)) return true;
    if (h === 'drive.usercontent.google.com') return true;
    return false;
  } catch {
    return false;
  }
}

// untuk teks di dalam onclick="fn('...')": amankan dulu untuk JavaScript, baru untuk HTML
function jsArg(v) {
    return escapeHtml(String(v ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/[\r\n\u2028\u2029]+/g, ' '));
}

function escapeHtml(u) {
    return (u || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

window.translateDesc = async () => {
    const el = document.getElementById('detail-desc');
    const bEl = document.getElementById('text-translate-desc');
    if (!el || !bEl) return;
    const isT = el.dataset.translated === "true";
    const orig = el.dataset.originalText || el.innerText;
    el.dataset.originalText = orig;

    if (isT) {
        el.innerText = orig;
        el.dataset.translated = "false";
        bEl.innerText = 'Translate';
    } else {
        bEl.innerText = "...";
        try {
            const item = globalAllItems.find(i => i.id === currentDetailItemId);
            if (item) {
                if (currentLang === 'en' && item.desc_en) {
                    el.innerText = item.desc_en;
                    el.dataset.translated = "true";
                    bEl.innerText = 'Show original';
                    return;
                } else if (currentLang === 'id' && item.desc_id) {
                    el.innerText = item.desc_id;
                    el.dataset.translated = "true";
                    bEl.innerText = 'Show original';
                    return;
                }
            }
            bEl.innerText = 'Translate';
        } catch (e) {
            bEl.innerText = 'Translate';
        }
    }
};


// ==========================================================
// DETEKSI KONEKSI INTERNET STABIL (ANTI FALSE-OFFLINE, STRIP TIPIS)
// ==========================================================
(function initWebConnectivityGuard() {
  let rtdbConnected = true;
  let consecutiveFails = 0;
  let offlineDebounceTimer = null;
  let isCurrentlyOffline = false;
  let lastPingAt = 0;
  const MIN_PING_INTERVAL_MS = 30000;

  function setOfflineBanner(show) {
    isCurrentlyOffline = !!show;
    const el = document.getElementById('web-offline-banner');
    if (!el) return;
    el.classList.toggle('hidden', !show);
  }

  async function pingOwnOrigin() {
    if (document.hidden) return true;
    const now = Date.now();
    if (now - lastPingAt < MIN_PING_INTERVAL_MS) return !isCurrentlyOffline;
    lastPingAt = now;
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch('/manifest.json?ping=' + now, {
        method: 'GET',
        cache: 'no-store',
        signal: ctrl.signal
      });
      clearTimeout(tid);
      return res.ok || res.status < 500;
    } catch {
      clearTimeout(tid);
      return false;
    }
  }

  async function evaluateConnectivity() {
    if (document.hidden) return true;
    const suspectOffline = (typeof navigator !== 'undefined' && navigator.onLine === false) || !rtdbConnected;
    if (!suspectOffline) {
      consecutiveFails = 0;
      clearTimeout(offlineDebounceTimer);
      setOfflineBanner(false);
      return true;
    }
    const ok = await pingOwnOrigin();
    if (ok) {
      consecutiveFails = 0;
      clearTimeout(offlineDebounceTimer);
      setOfflineBanner(false);
      return true;
    }
    consecutiveFails++;
    if (consecutiveFails >= 1 && !isCurrentlyOffline) {
      clearTimeout(offlineDebounceTimer);
      offlineDebounceTimer = setTimeout(() => {
        if (!document.hidden && consecutiveFails >= 1) setOfflineBanner(true);
      }, 4500);
    }
    return false;
  }

  try {
    let wasDisconnected = false;
    onValue(ref(db, '.info/connected'), (snap) => {
      rtdbConnected = snap.val() === true;
      if (rtdbConnected) {
        consecutiveFails = 0;
        clearTimeout(offlineDebounceTimer);
        setOfflineBanner(false);
        if (wasDisconnected && authResolved) {
          wasDisconnected = false;
          checkLatestPublicItemSync(activeScreenId === 'screen-home');
        }
      } else {
        wasDisconnected = true;
        if (!document.hidden) evaluateConnectivity();
      }
    });
  } catch {}

  window.addEventListener('online', () => {
    consecutiveFails = 0;
    clearTimeout(offlineDebounceTimer);
    setOfflineBanner(false);
    if (authResolved) {
      checkLatestPublicItemSync(activeScreenId === 'screen-home');
    }
  });
  window.addEventListener('offline', () => {
    if (!document.hidden) evaluateConnectivity();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(offlineDebounceTimer);
    } else if (isCurrentlyOffline || !rtdbConnected || navigator.onLine === false) {
      evaluateConnectivity();
    }
  });
})();

// ==========================================================
// PEMBERSIHAN CACHE SEMENTARA RUTIN YANG AMAN (NON-DESTRUKTIF)
// ==========================================================
(function initSafeCacheMaintenance() {
  const LAST_CLEAN_KEY = 'stecy_last_cache_cleanup';
  const CLEAN_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 jam
  const DRAFT_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 hari

  function runSafeCleanup(force = false) {
    try {
      const now = Date.now();
      const lastRun = parseInt(localStorage.getItem(LAST_CLEAN_KEY) || '0', 10) || 0;
      if (!force && (now - lastRun < CLEAN_INTERVAL_MS)) return;

      // 1. Bersihkan entri status server lokal yang sudah kedaluwarsa (> 10 menit)
      try {
        const rawSrv = JSON.parse(localStorage.getItem('stecy_server_status_cache') || '{}');
        let srvChanged = false;
        Object.keys(rawSrv).forEach(k => {
          const item = rawSrv[k];
          if (!item || !item.updatedAt || (now - item.updatedAt > 10 * 60 * 1000)) {
            delete rawSrv[k];
            srvChanged = true;
          }
        });
        if (srvChanged) {
          serverStatusCache = rawSrv;
          localStorage.setItem('stecy_server_status_cache', JSON.stringify(rawSrv));
        }
      } catch (e) {}

      // 2. Bersihkan draft upload sementara di sessionStorage jika > 3 hari
      try {
        const rawDraft = sessionStorage.getItem('stecy_upload_draft');
        if (rawDraft) {
          const parsedDraft = JSON.parse(rawDraft);
          if (parsedDraft && parsedDraft._savedAt && (now - parsedDraft._savedAt > DRAFT_TTL_MS)) {
            sessionStorage.removeItem('stecy_upload_draft');
          }
        }
      } catch (e) {}

      // 3. Bersihkan riwayat tugas download selesai yang sudah > 24 jam di memori
      if (window.DownloadManager && typeof window.DownloadManager.pruneExpiredFinished === 'function') {
        window.DownloadManager.pruneExpiredFinished(24 * 60 * 60 * 1000, 25);
      }

      // 4. Hapus key lokal tak dikenal dengan prefix sementara 'stecy_tmp_'
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && key.startsWith('stecy_tmp_')) {
            localStorage.removeItem(key);
          }
        }
      } catch (e) {}

      // Catatan: TIDAK PERNAH menyentuh data Firebase, sesi login, theme, lang, sfx_enabled, atau akun user.
      localStorage.setItem(LAST_CLEAN_KEY, String(now));
    } catch (err) {}
  }

  // Simpan timestamp pada saveAddFormDraft saat dipakai
  setTimeout(() => runSafeCleanup(false), 3000);
  setInterval(() => { if (!document.hidden) runSafeCleanup(false); }, CLEAN_INTERVAL_MS);
  window.runSafeCacheCleanup = () => runSafeCleanup(true);
})();


// ==========================================================
// ADMIN ONE-TIME CLEANUP: AUDIT & HAPUS DATA ITEM RUSAK SAJA
// ==========================================================
let lastAuditBrokenCandidates = [];

window.auditAndCleanBrokenItems = async () => {
    if (!currentUser || !isAdmin || !adminModeActive) {
        window.showModalAlert(t('Akses ditolak: hanya Admin aktif yang dapat menjalankan audit database.', 'Access denied: active Admin only.'));
        return;
    }
    const btn = document.getElementById('btn-admin-clean-broken');
    const box = document.getElementById('admin-audit-dryrun-box');
    const origHtml = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerText = t('Memindai (Dry-Run)...', 'Scanning (Dry-Run)...'); }
    if (box) { box.classList.remove('hidden'); box.innerHTML = `<p style="font-size:12px; color:var(--text-muted);">${t('Memindai items_public dan items_pending...', 'Scanning items_public and items_pending...')}</p>`; }

    try {
        const [pubSnap, pendSnap] = await Promise.all([
            get(ref(db, 'items_public')),
            get(ref(db, 'items_pending'))
        ]);
        const broken = [];
        let validPublic = 0;
        let validPending = 0;

        const inspectNode = (snap, nodeName) => {
            if (!snap.exists()) return;
            snap.forEach(child => {
                if (child.key.startsWith('_perm')) return;
                const val = child.val();
                const errs = getItemValidationErrors(val);
                if (errs.length > 0) {
                    broken.push({
                        node: nodeName,
                        id: child.key,
                        path: `${nodeName}/${child.key}`,
                        title: (val && val.title) ? String(val.title) : '(Tanpa Judul)',
                        reasons: errs
                    });
                } else {
                    if (nodeName === 'items_public') validPublic++;
                    else validPending++;
                }
            });
        };

        inspectNode(pubSnap, 'items_public');
        inspectNode(pendSnap, 'items_pending');
        lastAuditBrokenCandidates = broken;

        if (!box) return;
        if (broken.length === 0) {
            box.innerHTML = `<div class="diag-summary-box">${t(`Dry-Run selesai: Tidak ada item rusak ditemukan. (${validPublic} publik valid, ${validPending} antrean valid).`, `Dry-Run done: No broken items found. (${validPublic} valid public, ${validPending} valid pending).`)}</div>`;
            return;
        }

        const checksHtml = broken.map((b, i) => `
            <label class="audit-check-row">
                <input type="checkbox" class="audit-broken-cb" data-audit-idx="${i}">
                <div style="min-width:0; flex:1;">
                    <div><b>${escapeHtml(b.title)}</b> <span style="color:var(--text-muted);">(${escapeHtml(b.node)})</span></div>
                    <div style="color:var(--danger); font-size:10.5px;">${escapeHtml(b.reasons.join('; '))}</div>
                </div>
            </label>`).join('');

        box.innerHTML = `<div class="diag-summary-box">
            <div><b>${t('Hasil Dry-Run:', 'Dry-Run Results:')}</b> ${broken.length} ${t('item perlu dicek', 'items to review')} (${validPublic} ${t('publik valid aman', 'valid public safe')}, ${validPending} ${t('antrean valid aman', 'valid pending safe')}).</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-secondary" style="width:auto; min-height:32px; padding:4px 10px; font-size:11px;" onclick="document.querySelectorAll('.audit-broken-cb').forEach(c => c.checked = true)">${t('Centang Semua', 'Select All')}</button>
                <button type="button" class="btn btn-secondary" style="width:auto; min-height:32px; padding:4px 10px; font-size:11px;" onclick="document.querySelectorAll('.audit-broken-cb').forEach(c => c.checked = false)">${t('Hapus Centang', 'Clear All')}</button>
            </div>
            <div class="audit-check-list">${checksHtml}</div>
            <button type="button" class="btn btn-danger" style="min-height:40px; font-size:12px;" onclick="window.moveCheckedAuditItemsToTrash()">${t('Pindahkan yang Dicentang ke Sampah (30 Hari)', 'Move Checked Items to Trash (30 Days)')}</button>
        </div>`;
    } catch (err) {
        if (box) box.innerHTML = `<div class="diag-summary-box" style="color:var(--danger);">${escapeHtml(err?.message || 'Gagal mengaudit database.')}</div>`;
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = origHtml; }
    }
};

window.moveCheckedAuditItemsToTrash = () => {
    const selected = [];
    document.querySelectorAll('.audit-broken-cb:checked').forEach(cb => {
        const idx = parseInt(cb.getAttribute('data-audit-idx') || '-1', 10);
        if (idx >= 0 && lastAuditBrokenCandidates[idx]) selected.push(lastAuditBrokenCandidates[idx]);
    });
    if (selected.length === 0) {
        window.showToast(t('Pilih minimal satu item terlebih dahulu.', 'Select at least one item first.'), 'info');
        return;
    }
    window.showModalConfirm(
        t(`Pindahkan ${selected.length} item yang dicentang ke Sampah (dapat dipulihkan 30 hari)?`, `Move ${selected.length} checked items to Trash (restorable for 30 days)?`),
        async () => {
            TopLoader.start();
            try {
                let moved = 0;
                for (const b of selected) {
                    await moveItemToTrash(b.node, b.id, 'audit_cleanup');
                    moved++;
                }
                await writeAuditLog('audit_move_trash', 'multiple', `Pindah ${moved} item ke Sampah`);
                window.showToast(t(`${moved} item dipindahkan ke Sampah.`, `${moved} items moved to Trash.`), 'success');
                window.auditAndCleanBrokenItems();
            } catch (err) {
                window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal memindahkan item ke Sampah.', 'Failed moving items to Trash.'));
            } finally {
                TopLoader.done();
            }
        }
    );
};

// ==========================================================
// PENCEGAHAN BERLAPIS LINK DOWNLOAD MATI (7 LAPISAN)
// ==========================================================
let allLinkReportsMap = {};
let linkReportsListenerBound = false;
let linkReportsListenerRef = null;

function buildLinkStatusBadgeHTML(item) {
    if (!item) return '';
    if (isDirectStoredFile(item.url_file)) {
        return `<span class="link-status-badge stored">${t('File tersimpan langsung', 'Directly stored file')}</span>`;
    }
    const tempDomain = safeGetTempHostMatch(item.url_file) || safeGetTempHostMatch(item.url_img);
    if (tempDomain) {
        return `<span class="link-status-badge temp" title="${t('Domain sementara: ', 'Temporary host: ')}${escapeHtml(tempDomain)}">${t('Host sementara', 'Temp host')} (${escapeHtml(tempDomain)})</span>`;
    }
    const st = String(item.linkStatus || '').toLowerCase();
    if (st === 'dead') {
        return `<span class="link-status-badge dead">${t('Link mati', 'Dead link')}</span>`;
    }
    if (st === 'broken') {
        return `<span class="link-status-badge broken">${t('Link bermasalah', 'Broken link')}</span>`;
    }
    if (st === 'unverifiable' || (isHttpLink(item.url_file) && isUnverifiableHost(item.url_file))) {
        return `<span class="link-status-badge unverifiable">${t('Tidak dapat diverifikasi', 'Unverifiable')}</span>`;
    }
    return `<span class="link-status-badge active">${t('Link aktif', 'Active link')}</span>`;
}

async function checkLinksViaBackend(fileUrl, imgUrl) {
    const fileIsStored = isDirectStoredFile(fileUrl);
    const httpFileUrl = isHttpLink(fileUrl) ? fileUrl : null;
    const httpImgUrl = isHttpLink(imgUrl) ? imgUrl : null;
    const storedFileObj = fileIsStored ? { ok: true, status: 'stored', label: t('File tersimpan langsung', 'Directly stored file') } : null;

    if (!httpFileUrl && !httpImgUrl) {
        return { file: storedFileObj, image: null };
    }
    try {
        const res = await fetch('/api/check-link', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileUrl: httpFileUrl, imgUrl: httpImgUrl })
        });
        if (!res.ok) return { file: storedFileObj, image: null };
        const json = await res.json();
        return {
            file: fileIsStored ? storedFileObj : (json?.file || null),
            image: json?.image || null
        };
    } catch {
        return {
            file: fileIsStored ? storedFileObj : (httpFileUrl ? { ok: true, status: 'unverifiable', label: t('Tidak dapat diverifikasi', 'Unverifiable') } : null),
            image: httpImgUrl ? { ok: true, status: 'unverifiable', label: t('Tidak dapat diverifikasi', 'Unverifiable') } : null
        };
    }
}

window.showDeadLinkModal = (itemId, itemTitle, specificReason = '', rawUrlOverride = '') => {
    const targetItem = globalAllItems.find(i => String(i.id) === String(itemId));
    if (targetItem && isDirectStoredFile(targetItem.url_file)) {
        window.handleDownload(targetItem.url_file, targetItem.id, null, true);
        return;
    }
    const rawUrl = rawUrlOverride || (targetItem && targetItem.url_file) || '';
    const msgEl = document.getElementById('dialog-dead-link-msg');
    const idEl = document.getElementById('dialog-dead-link-item-id');
    const urlEl = document.getElementById('dialog-dead-link-raw-url');
    const openOrigBtn = document.getElementById('btn-dialog-dead-link-open-orig');
    if (idEl) idEl.value = itemId || '';
    if (urlEl) urlEl.value = isHttpLink(rawUrl) ? rawUrl : '';
    if (openOrigBtn) openOrigBtn.classList.toggle('hidden', !isHttpLink(rawUrl));
    if (msgEl) {
        const titlePart = itemTitle ? ` ("${itemTitle}")` : '';
        if (specificReason) {
            msgEl.innerText = `${specificReason}${titlePart ? ' — ' + itemTitle : ''}. ${t('Anda dapat membuka link asli secara langsung atau melaporkannya ke Admin.', 'You can open the original link directly or report it to Admin.')}`;
        } else {
            msgEl.innerText = t(
                `Link download item${titlePart} dilaporkan bermasalah. Anda tetap dapat mencoba mengunduh, membuka link asli, atau melaporkannya ke Admin.`,
                `The download link for${titlePart} was reported broken. You can still try downloading, open the original link, or report it to Admin.`
            );
        }
    }
    window.openDialog('dialog-dead-link');
};

window.forceDownloadFromDeadLinkDialog = () => {
    const itemId = document.getElementById('dialog-dead-link-item-id')?.value;
    window.closeDialog('dialog-dead-link');
    if (itemId) window.handleDownloadById(itemId, null, true);
};

window.openOriginalLinkFromDialog = () => {
    const rawUrl = (document.getElementById('dialog-dead-link-raw-url')?.value || '').trim();
    const itemId = document.getElementById('dialog-dead-link-item-id')?.value;
    window.closeDialog('dialog-dead-link');
    if (isHttpLink(rawUrl)) {
        if (itemId) recordItemDownload(itemId).catch(() => {});
        if (window.AndroidBridge?.startStreamDownload) {
            const item = globalAllItems.find(i => String(i.id) === String(itemId));
            window.AndroidBridge.startStreamDownload(rawUrl, resolveItemDownloadInfo(item, rawUrl).downloadName, '');
        } else window.open(rawUrl, '_blank', 'noopener,noreferrer');
    } else {
        window.showToast(t('URL asli tidak tersedia.', 'Original URL unavailable.'), 'error');
    }
};

window.reportDeadLinkFromDialog = () => {
    const itemId = document.getElementById('dialog-dead-link-item-id')?.value;
    window.closeDialog('dialog-dead-link');
    if (itemId) window.reportDeadLink(itemId);
};

async function flagItemBrokenFromClient(itemId, reason) {
    if (!currentUser || !itemId || String(itemId).startsWith('git_')) return;
    const targetItem = globalAllItems.find(i => String(i.id) === String(itemId));
    if (targetItem && isDirectStoredFile(targetItem.url_file)) return;
    try {
        await update(ref(db, `items_public/${itemId}`), {
            linkStatus: 'broken',
            linkLastError: String(reason || '404 / File kedaluwarsa').slice(0, 180),
            linkCheckedAt: Date.now()
        });
    } catch {}
}

window.reportDeadLink = async (itemId) => {
    if (!currentUser) {
        window.showModalAlert(t('Silakan masuk terlebih dahulu untuk melaporkan link mati.', 'Please sign in first to report a dead link.'));
        window.switchScreen('screen-login');
        return;
    }
    const targetItem = globalAllItems.find(i => String(i.id) === String(itemId));
    if (targetItem && isDirectStoredFile(targetItem.url_file)) {
        window.showModalAlert(t('Item ini menggunakan file yang tersimpan langsung dan tidak dapat dilaporkan sebagai link mati.', 'This item uses a directly stored file and cannot be reported as a dead link.'));
        return;
    }
    if (!itemId || String(itemId).startsWith('git_')) {
        window.showModalAlert(t('Terima kasih, laporan Anda sudah dicatat.', 'Thank you, your report has been recorded.'));
        return;
    }
    if (!allowClientAction('report_dead_' + itemId, 4000)) return;

    try {
        const repRef = ref(db, `link_reports/${itemId}/${currentUser.uid}`);
        const existing = await get(repRef);
        if (existing.exists()) {
            window.showModalAlert('Anda sudah melaporkan link item ini sebelumnya. Admin sudah diberi tahu.');
            return;
        }

        await set(repRef, {
            uid: currentUser.uid,
            username: currentUsername || 'User',
            createdAt: serverTimestamp()
        });

        // Hitung jumlah pelapor unik; jika >= REPORT_DEAD_THRESHOLD, otomatis masuk daftar Link Bermasalah
        const allRepSnap = await get(ref(db, `link_reports/${itemId}`));
        const reportCount = allRepSnap.exists() ? Object.keys(allRepSnap.val() || {}).length : 1;
        if (reportCount >= REPORT_DEAD_THRESHOLD) {
            await flagItemBrokenFromClient(itemId, `Dilaporkan mati oleh ${reportCount} pengguna`);
        }

        window.showModalAlert('Terima kasih! Laporan link mati sudah dikirim ke Panel Admin.');
    } catch (e) {
        window.showModalAlert('Gagal mengirim laporan link mati: ' + (e && e.message ? e.message : ''));
    }
};

// Cek link manual pada item di Antrean Review Admin
window.checkPendingItemLink = async (key) => {
    const item = adminQueueMemory[key];
    if (!item || !item.url_file) return;
    if (isDirectStoredFile(item.url_file)) {
        const bw = document.getElementById(`pending-link-badge-${key}`);
        if (bw) bw.innerHTML = buildLinkStatusBadgeHTML(item);
        window.showToast(t('File tersimpan langsung di database, tidak perlu cek jaringan.', 'File is stored directly in database, no network check needed.'), 'info');
        return;
    }
    const badgeWrap = document.getElementById(`pending-link-badge-${key}`);
    if (badgeWrap) badgeWrap.innerHTML = `<span class="link-status-badge unverifiable">Mengecek...</span>`;
    try {
        const res = await checkLinksViaBackend(item.url_file, item.url_img);
        const f = res.file || { status: 'unverifiable', label: 'Tidak dapat diverifikasi' };
        await adminWrite('Cek Link Antrean', {
            [`items_pending/${key}/linkStatus`]: f.status === 'blocked_temp_host' ? 'broken' : f.status,
            [`items_pending/${key}/linkStatusLabel`]: f.label || '',
            [`items_pending/${key}/linkLastError`]: f.ok ? null : String(f.reason || '').slice(0, 180),
            [`items_pending/${key}/linkCheckedAt`]: Date.now()
        });
        if (badgeWrap) {
            badgeWrap.innerHTML = buildLinkStatusBadgeHTML({ ...item, linkStatus: f.status });
        }
        window.showModalAlert(`Hasil cek link "${item.title || 'Item'}": ${f.label || f.status}${f.reason ? ' — ' + f.reason : ''}`);
    } catch (e) {
        window.showModalAlert('Gagal memeriksa link: ' + (e?.message || ''));
    }
};

// Lapisan 3: Admin "Amankan File" -> salin file ke storage permanen & simpan urlAsli
window.mirrorItemFile = async (itemId, collectionName = 'items_public') => {
    if (!currentUser || !isAdmin || !adminModeActive) {
        window.showModalAlert('Akses ditolak: fitur ini khusus untuk Admin.');
        return;
    }
    const item = collectionName === 'items_pending'
        ? adminQueueMemory[itemId]
        : globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item || !item.url_file || !String(item.url_file).startsWith('http')) {
        window.showModalAlert('Item tidak memiliki URL file HTTP(S) untuk diamankan.');
        return;
    }

    const btn = document.getElementById(`btn-mirror-${collectionName === 'items_pending' ? 'pending' : 'pub'}-${itemId}`);
    const origText = btn ? btn.innerText : 'Amankan File';
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Menyalin...';
    }

    try {
        const idToken = await currentUser.getIdToken();
        const res = await fetch('/api/mirror-file', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + idToken
            },
            body: JSON.stringify({
                sourceUrl: item.url_file,
                filename: (item.title || 'stecymaster_file').replace(/[^a-zA-Z0-9._-]/g, '_')
            })
        });
        const data = await res.json();
        if (!res.ok || !data.mirroredUrl) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }

        const rootPatch = {
            [`${collectionName}/${itemId}/url_file`]: data.mirroredUrl,
            [`${collectionName}/${itemId}/urlAsli`]: item.urlAsli || item.url_file,
            [`${collectionName}/${itemId}/linkStatus`]: 'active',
            [`${collectionName}/${itemId}/linkStatusLabel`]: 'Link aktif',
            [`${collectionName}/${itemId}/linkFailCount`]: 0,
            [`${collectionName}/${itemId}/linkLastError`]: null,
            [`${collectionName}/${itemId}/linkCheckedAt`]: Date.now(),
            [`${collectionName}/${itemId}/linkMirroredAt`]: serverTimestamp(),
            [`${collectionName}/${itemId}/linkMirrorProvider`]: data.storageProvider || 'storage',
            [`${collectionName}/${itemId}/isHidden`]: false
        };
        if (collectionName === 'items_public') {
            rootPatch[`link_reports/${itemId}`] = null;
        }
        await adminWrite('Amankan File', rootPatch);
        window.showModalAlert(`File berhasil diamankan ke storage permanen (${data.storageProvider})! URL asli tersimpan di field urlAsli.`);
    } catch (err) {
        window.showModalAlert('Gagal mengamankan file: ' + (err && err.message ? err.message : ''));
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = origText;
        }
    }
};

// Lapisan 4: Panel Admin > Tab "Link Bermasalah"
function loadAdminBrokenLinksTab() {
    if (!isAdmin || !adminModeActive) return;
    if (!linkReportsListenerBound) {
        linkReportsListenerBound = true;
        linkReportsListenerRef = ref(db, 'link_reports');
        onValue(linkReportsListenerRef, (snap) => {
            allLinkReportsMap = snap.exists() ? snap.val() : {};
            renderAdminBrokenLinksList();
        });
    } else {
        renderAdminBrokenLinksList();
    }
}

let hasAutoCleanedDataUrlReports = false;

window.cleanDataUrlLinkReports = async (silent = false) => {
    if (!isAdmin || !adminModeActive) return 0;
    const staleItems = latestDynamicItems.filter(it => {
        if (!it || String(it.category || '').toLowerCase() === 'server') return false;
        if (!isDirectStoredFile(it.url_file)) return false;
        const repObj = allLinkReportsMap[it.id] || {};
        const hasRep = Object.keys(repObj).length > 0;
        const hasFlag = it.linkStatus === 'dead' || it.linkStatus === 'broken' || !!it.linkLastError || (Number(it.linkFailCount) || 0) > 0;
        return hasRep || hasFlag;
    });

    if (staleItems.length === 0) {
        if (!silent) {
            window.showToast(t('Tidak ada laporan bermasalah pada item data URL.', 'No broken reports found for data URL items.'), 'info');
        }
        return 0;
    }

    const patch = {};
    staleItems.forEach(it => {
        patch[`items_public/${it.id}/linkStatus`] = 'active';
        patch[`items_public/${it.id}/linkStatusLabel`] = t('File tersimpan langsung', 'Directly stored file');
        patch[`items_public/${it.id}/linkFailCount`] = 0;
        patch[`items_public/${it.id}/linkLastError`] = null;
        patch[`items_public/${it.id}/linkCheckedAt`] = Date.now();
        patch[`link_reports/${it.id}`] = null;
    });

    try {
        await adminWrite('Bersihkan Laporan Data URL', patch);
        if (!silent) {
            window.showToast(t(`Berhasil membersihkan ${staleItems.length} laporan item data URL.`, `Cleaned ${staleItems.length} data URL item reports.`), 'success');
        }
        return staleItems.length;
    } catch (err) {
        if (!silent) {
            window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal membersihkan laporan data URL.', 'Failed cleaning data URL reports.'));
        }
        return 0;
    }
};

function buildBrokenLinkUrlDisplayHTML(item) {
    const rawUrl = String(item.url_file || '').trim();
    if (isDirectStoredFile(rawUrl)) {
        const rInfo = resolveItemDownloadInfo(item, rawUrl);
        const sizeLabel = isDataUrl(rawUrl)
            ? formatBytesLocalized(estimateDataUrlBytes(rawUrl))
            : t('tersimpan di node file', 'stored in file node');
        return `<div class="broken-link-url-row">
            <div class="broken-link-url-stored">${t('File tersimpan di database:', 'File stored in database:')} ${escapeHtml(rInfo.downloadName)}, ${escapeHtml(sizeLabel)}</div>
        </div>`;
    }
    const safeJsUrl = rawUrl.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const copyBtn = rawUrl
        ? `<button type="button" class="btn btn-secondary broken-link-copy-btn" onclick="window.copyText('${safeJsUrl}')">${t('Salin', 'Copy')}</button>`
        : '';
    return `<div class="broken-link-url-row">
        <div class="broken-link-url-text">${escapeHtml(rawUrl || '-')}</div>
        ${copyBtn}
    </div>`;
}

const selectedBrokenIds = new Set();

function classifyDownloadIssueCause(item, repCount = 0) {
    if (!item) return null;
    const rawUrl = String(item.url_file || '').trim();
    if (isDirectStoredFile(rawUrl)) {
        if (isDataUrl(rawUrl) && (!rawUrl.includes(';base64,') || rawUrl.length <= 32)) {
            return 'corrupt_data';
        }
        const st = String(item.linkStatus || '').toLowerCase();
        if (item.isHidden) return 'hidden_other';
        if (st === 'dead' || st === 'broken' || repCount > 0) return 'stale_dataurl';
        return null;
    }
    if (!rawUrl || rawUrl === '#' || !isValidDownloadUrl(rawUrl)) {
        return 'invalid_url';
    }
    if (safeIsTempHostUrl(rawUrl) || safeIsTempHostUrl(item.url_img)) {
        return 'temp_expired';
    }
    const st = String(item.linkStatus || '').toLowerCase();
    if (st === 'dead' || st === 'broken' || repCount > 0) {
        return 'http_dead';
    }
    if (!normalizeFileExt(item.fileExt) && !extractFileInfoFromUrlOrName(item.fileName).fileExt && !extractFileInfoFromUrlOrName(rawUrl).fileExt) {
        return 'missing_meta';
    }
    if (item.isHidden) return 'hidden_other';
    return null;
}

window.toggleBrokenItemSelect = (itemId, checked) => {
    if (checked) selectedBrokenIds.add(String(itemId));
    else selectedBrokenIds.delete(String(itemId));
    updateBrokenBulkBarUI();
};

window.toggleSelectAllBrokenLinks = (selectAll) => {
    selectedBrokenIds.clear();
    if (selectAll) {
        document.querySelectorAll('.broken-link-select-cb').forEach(cb => {
            cb.checked = true;
            const id = cb.getAttribute('data-item-id');
            if (id) selectedBrokenIds.add(id);
        });
    } else {
        document.querySelectorAll('.broken-link-select-cb').forEach(cb => { cb.checked = false; });
    }
    updateBrokenBulkBarUI();
};

function updateBrokenBulkBarUI() {
    const bar = document.getElementById('admin-broken-bulk-bar');
    const lbl = document.getElementById('admin-broken-selected-label');
    if (lbl) lbl.textContent = `${selectedBrokenIds.size} ${t('item dipilih', 'items selected')}`;
    if (bar) bar.classList.toggle('hidden', document.querySelectorAll('.broken-link-select-cb').length === 0);
}

window.bulkNotifyBrokenUploaders = async () => {
    if (!isAdmin || !adminModeActive) return;
    if (selectedBrokenIds.size === 0) {
        window.showToast(t('Pilih minimal satu item terlebih dahulu.', 'Select at least one item first.'), 'info');
        return;
    }
    const byUid = new Map();
    selectedBrokenIds.forEach(id => {
        const it = latestDynamicItems.find(x => String(x.id) === String(id));
        if (!it || !it.uid || it.uid === 'deleted_user' || it.uid === 'system') return;
        if (!byUid.has(it.uid)) byUid.set(it.uid, []);
        byUid.get(it.uid).push(it);
    });
    if (byUid.size === 0) {
        window.showModalAlert(t('Tidak ada uploader aktif pada item yang dipilih.', 'No active uploaders found on selected items.'));
        return;
    }
    window.showModalConfirm(
        t(`Kirim 1 notifikasi ringkasan per uploader ke ${byUid.size} akun?`, `Send 1 consolidated notification per uploader to ${byUid.size} accounts?`),
        async () => {
            TopLoader.start();
            try {
                const patch = {};
                byUid.forEach((items, uid) => {
                    const titles = items.slice(0, 5).map(i => String(i.title || 'Item').slice(0, 32)).join(', ');
                    const more = items.length > 5 ? ` (+${items.length - 5} lainnya)` : '';
                    const msg = `Link ${items.length} item Anda bermasalah/kedaluwarsa: ${titles}${more}. Mohon perbarui link.`.slice(0, 320);
                    const nKey = push(ref(db, `notifications/${uid}`)).key;
                    patch[`notifications/${uid}/${nKey}`] = {
                        type: 'link_dead',
                        itemId: items[0].id,
                        title: `${items.length} item perlu pembaruan link`,
                        reason: msg,
                        time: serverTimestamp(),
                        read: false
                    };
                });
                await adminWrite('Notifikasi Massal Uploader', patch);
                window.showToast(t(`Notifikasi terkirim ke ${byUid.size} uploader.`, `Sent notifications to ${byUid.size} uploaders.`), 'success');
            } catch (err) {
                window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal mengirim notifikasi massal.', 'Failed sending bulk notifications.'));
            } finally {
                TopLoader.done();
            }
        }
    );
};

window.bulkHideSelectedBroken = async (hideFlag = true) => {
    if (!isAdmin || !adminModeActive || selectedBrokenIds.size === 0) {
        window.showToast(t('Pilih minimal satu item terlebih dahulu.', 'Select at least one item first.'), 'info');
        return;
    }
    const patch = {};
    selectedBrokenIds.forEach(id => { patch[`items_public/${id}/isHidden`] = !!hideFlag; });
    try {
        await adminWrite('Sembunyikan Item Massal', patch);
        window.showToast(t(`${selectedBrokenIds.size} item disembunyikan sementara.`, `${selectedBrokenIds.size} items temporarily hidden.`), 'success');
        selectedBrokenIds.clear();
        renderAdminBrokenLinksList();
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal menyembunyikan item.', 'Failed hiding items.'));
    }
};

window.bulkMarkSelectedHealthy = async () => {
    if (!isAdmin || !adminModeActive || selectedBrokenIds.size === 0) {
        window.showToast(t('Pilih minimal satu item terlebih dahulu.', 'Select at least one item first.'), 'info');
        return;
    }
    const patch = {};
    const nowMs = Date.now();
    selectedBrokenIds.forEach(id => {
        patch[`items_public/${id}/linkStatus`] = 'active';
        patch[`items_public/${id}/linkFailCount`] = 0;
        patch[`items_public/${id}/linkLastError`] = null;
        patch[`items_public/${id}/linkCheckedAt`] = nowMs;
        patch[`items_public/${id}/isHidden`] = false;
        patch[`link_reports/${id}`] = null;
    });
    try {
        await adminWrite('Tandai Aktif Massal', patch);
        window.showToast(t(`${selectedBrokenIds.size} item ditandai aktif.`, `${selectedBrokenIds.size} items marked active.`), 'success');
        selectedBrokenIds.clear();
        renderAdminBrokenLinksList();
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal memperbarui status item.', 'Failed updating item statuses.'));
    }
};

function renderAdminBrokenLinksList() {
    const cont = document.getElementById('admin-broken-links-list');
    const countEl = document.getElementById('broken-links-count');

    // Pembersihan otomatis satu kali untuk flag/laporan lama item data URL
    if (isAdmin && adminModeActive && !hasAutoCleanedDataUrlReports && latestDynamicItems.length > 0) {
        const hasStaleDataUrl = latestDynamicItems.some(it => {
            if (!it || !isDirectStoredFile(it.url_file)) return false;
            const repCnt = Object.keys(allLinkReportsMap[it.id] || {}).length;
            return repCnt > 0 || it.linkStatus === 'dead' || it.linkStatus === 'broken';
        });
        if (hasStaleDataUrl) {
            hasAutoCleanedDataUrlReports = true;
            window.cleanDataUrlLinkReports(true);
        }
    }

    const causeMeta = {
        temp_expired: { title: t('Host Sementara Kedaluwarsa', 'Expired Temporary Hosts'), order: 1 },
        http_dead: { title: t('Link HTTP Mati / Dilaporkan User', 'Dead / Reported HTTP Links'), order: 2 },
        invalid_url: { title: t('URL Kosong / Tidak Valid', 'Empty / Invalid URLs'), order: 3 },
        corrupt_data: { title: t('Data URL Rusak / Terpotong', 'Corrupt / Truncated Data URLs'), order: 4 },
        missing_meta: { title: t('Ekstensi / Nama File Hilang', 'Missing Extension / File Name'), order: 5 },
        hidden_other: { title: t('Disembunyikan / Perlu Tinjauan', 'Hidden / Needs Review'), order: 6 }
    };

    const grouped = {};
    let totalCount = 0;

    latestDynamicItems.forEach(it => {
        if (!it || (normalizeLegacyCategory(it.category) || it.category || '').toLowerCase() === 'server') return;
        const repObj = allLinkReportsMap[it.id] || {};
        const repCount = Object.keys(repObj).length;
        const cause = classifyDownloadIssueCause(it, repCount);
        if (!cause || cause === 'stale_dataurl') return;
        if (!grouped[cause]) grouped[cause] = [];
        grouped[cause].push({ item: it, repCount });
        totalCount++;
    });

    if (countEl) countEl.innerText = String(totalCount);
    updateAdminTabBadges(null, null, totalCount);
    if (!cont) return;

    if (totalCount === 0) {
        cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:13px; padding:20px;">${t('Semua link item publik dalam kondisi baik.', 'All public item links are healthy.')}</p>`;
        updateBrokenBulkBarUI();
        return;
    }

    const orderedKeys = Object.keys(grouped).sort((a, b) => (causeMeta[a]?.order || 99) - (causeMeta[b]?.order || 99));
    let html = '';

    orderedKeys.forEach(gKey => {
        const list = grouped[gKey];
        // Prioritaskan kategori Mod terlebih dahulu di tiap kelompok!
        list.sort((a, b) => {
            const am = (normalizeLegacyCategory(a.item.category) || '').toLowerCase() === 'mod' ? 1 : 0;
            const bm = (normalizeLegacyCategory(b.item.category) || '').toLowerCase() === 'mod' ? 1 : 0;
            if (bm !== am) return bm - am;
            return b.repCount - a.repCount;
        });

        html += `<div class="broken-group-header"><span>${escapeHtml(causeMeta[gKey]?.title || gKey)}</span><span>${list.length} item</span></div>`;
        list.forEach(({ item, repCount }) => {
            const isStored = isDirectStoredFile(item.url_file);
            const badgeHtml = buildLinkStatusBadgeHTML(item);
            const hiddenBadge = item.isHidden ? `<span class="link-status-badge unverifiable">${t('Disembunyikan', 'Hidden')}</span>` : '';
            const checkedStr = item.linkCheckedAt ? formatDate(item.linkCheckedAt) : '-';
            const failInfo = (!isStored && item.linkFailCount) ? ` • ${t('Gagal', 'Failed')} ${item.linkFailCount}x` : '';
            const repInfo = (!isStored && repCount > 0) ? ` • ${repCount} ${t('laporan user', 'user reports')}` : '';
            const errNote = (!isStored && item.linkLastError) ? `<div style="font-size:11px; color:var(--danger);">${escapeHtml(item.linkLastError)}</div>` : '';
            const hideToggleLbl = item.isHidden ? t('Tampilkan Lagi', 'Show Again') : t('Sembunyikan', 'Hide');
            const mirrorBtnHtml = (!isStored && isHttpLink(item.url_file))
                ? `<button type="button" class="btn btn-secondary" id="btn-mirror-pub-${item.id}" onclick="window.mirrorItemFile('${item.id}', 'items_public')">${t('Amankan File', 'Mirror File')}</button>`
                : '';
            const isChecked = selectedBrokenIds.has(String(item.id)) ? 'checked' : '';

            html += `
            <div class="broken-link-card">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                    <input type="checkbox" class="broken-link-select-cb" data-item-id="${escapeHtml(item.id)}" ${isChecked} onchange="window.toggleBrokenItemSelect('${jsArg(item.id)}', this.checked)" aria-label="Pilih item">
                    <div style="min-width:0; flex:1;">
                        <div style="font-weight:700; font-size:14px; color:var(--text-main); margin-bottom:4px;">${escapeHtml(item.title || 'Tanpa Judul')}</div>
                        <div style="display:flex; align-items:center; flex-wrap:wrap; gap:5px;">
                            <span class="card-meta ${getCategoryBadgeClass(item.category)}" style="margin:0; font-size:10px;">${escapeHtml(item.category || 'Tanpa Kategori')}</span>
                            ${badgeHtml}
                            ${hiddenBadge}
                        </div>
                    </div>
                    <div style="text-align:right; font-size:10.5px; color:var(--text-muted); flex-shrink:0;">
                        <div>Uploader: <b class="text-main">${escapeHtml(item.username || '-')}</b></div>
                        <div>Cek: ${escapeHtml(checkedStr)}${failInfo}${repInfo}</div>
                    </div>
                </div>
                ${buildBrokenLinkUrlDisplayHTML(item)}
                ${errNote}
                <div class="broken-link-actions">
                    <button type="button" class="btn btn-primary" onclick="window.openAdminEdit('${item.id}')">${isStored ? t('Edit Item', 'Edit Item') : t('Ganti Link', 'Replace Link')}</button>
                    ${mirrorBtnHtml}
                    <button type="button" class="btn btn-secondary" onclick="window.notifyUploaderDeadLink('${item.id}')">${t('Beri tahu uploader', 'Notify Uploader')}</button>
                    <button type="button" class="btn btn-secondary" onclick="window.toggleHideBrokenItem('${item.id}', ${item.isHidden ? 'false' : 'true'})">${hideToggleLbl}</button>
                    <button type="button" class="btn btn-success" onclick="window.markItemLinkHealthy('${item.id}')">${t('Tandai Aktif', 'Mark Active')}</button>
                </div>
            </div>`;
        });
    });

    cont.innerHTML = html;
    updateBrokenBulkBarUI();
}

window.notifyUploaderDeadLink = async (itemId) => {
    if (!isAdmin || !adminModeActive) return;
    const item = latestDynamicItems.find(i => String(i.id) === String(itemId));
    if (!item || !item.uid || item.uid === 'deleted_user') {
        window.showModalAlert('Item ini tidak memiliki UID uploader aktif (item sistem atau akun dihapus).');
        return;
    }
    try {
        const notifKey = push(ref(db, `notifications/${item.uid}`)).key;
        await adminWrite('Hubungi Uploader', {
            [`notifications/${item.uid}/${notifKey}`]: {
                type: 'link_dead',
                itemId: item.id,
                title: String(item.title || 'Item').slice(0, 140),
                reason: `Link download item "${String(item.title || 'Item').slice(0, 100)}" tidak dapat diakses. Mohon perbarui link.`,
                time: serverTimestamp(),
                read: false
            }
        });
        window.showModalAlert(`Notifikasi pembaruan link berhasil dikirim ke @${item.username || 'uploader'}.`);
    } catch (e) {
        window.showModalAlert(e?.isAdminWriteError ? e.message : 'Gagal mengirim notifikasi ke uploader.');
    }
};

window.toggleHideBrokenItem = async (itemId, nextHidden) => {
    if (!isAdmin || !adminModeActive) return;
    try {
        await adminWrite(nextHidden ? 'Sembunyikan Item' : 'Tampilkan Item', {
            [`items_public/${itemId}/isHidden`]: !!nextHidden
        });
        window.showModalAlert(nextHidden ? 'Item disembunyikan sementara dari katalog publik.' : 'Item ditampilkan kembali di katalog publik.');
    } catch (e) {
        window.showModalAlert(e?.isAdminWriteError ? e.message : 'Gagal mengubah status tampil item.');
    }
};

window.markItemLinkHealthy = async (itemId) => {
    if (!isAdmin || !adminModeActive) return;
    try {
        await adminWrite('Tandai Aktif (Status Link)', {
            [`items_public/${itemId}/linkStatus`]: 'active',
            [`items_public/${itemId}/linkFailCount`]: 0,
            [`items_public/${itemId}/linkLastError`]: null,
            [`items_public/${itemId}/linkCheckedAt`]: Date.now(),
            [`items_public/${itemId}/isHidden`]: false
        });
        await adminWrite('Tandai Aktif (Bersihkan Laporan)', {
            [`link_reports/${itemId}`]: null
        });
        window.showModalAlert('Status item dikembalikan menjadi Link Aktif.');
    } catch (e) {
        window.showModalAlert(e?.isAdminWriteError ? e.message : 'Gagal memperbarui status link.');
    }
};

let adminBatchCheckCancelled = false;

window.cancelAdminLinkHealthCheck = () => {
    adminBatchCheckCancelled = true;
};

async function safeParseJsonResponse(res) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text();
    if (!ct.includes('application/json')) {
        console.error('[BatchCheck] Non-JSON response:', res.status, rawText.slice(0, 200));
        return { ok: false, nonJson: true, error: 'Server pemeriksaan sedang sibuk, coba lagi.' };
    }
    try {
        return JSON.parse(rawText);
    } catch (e) {
        console.error('[BatchCheck] JSON parse failed:', e, rawText.slice(0, 200));
        return { ok: false, nonJson: true, error: 'Server pemeriksaan sedang sibuk, coba lagi.' };
    }
}

window.triggerAdminLinkHealthCheck = async () => {
    if (!currentUser || !isAdmin || !adminModeActive) return;
    const btn = document.getElementById('btn-run-cron-link-check');
    const progBox = document.getElementById('admin-batch-check-progress');
    const progText = document.getElementById('admin-batch-progress-text');
    const progBar = document.getElementById('admin-batch-progress-bar');
    const progMeta = document.getElementById('admin-batch-progress-meta');
    const orig = btn ? btn.innerText : 'Cek Kesehatan Link (Batch)';

    const targets = latestDynamicItems.filter(it =>
        it && String(it.category || '').toLowerCase() !== 'server' &&
        typeof it.url_file === 'string' && it.url_file.startsWith('http')
    );

    if (targets.length === 0) {
        window.showModalAlert('Tidak ada item dengan link HTTP(S) untuk diperiksa.');
        return;
    }

    adminBatchCheckCancelled = false;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Memeriksa...';
    }
    if (progBox) progBox.classList.remove('hidden');

    let checked = 0;
    let activeCount = 0;
    let unvCount = 0;
    let brokenCount = 0;
    const CHUNK_SIZE = 5;

    try {
        const idToken = await currentUser.getIdToken();
        for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
            if (adminBatchCheckCancelled) break;
            const chunk = targets.slice(i, i + CHUNK_SIZE).map(it => ({ id: it.id, url_file: it.url_file }));

            let data = null;
            // Jalur 1: Cloudflare Function /api/download?resolve=1 per item dalam chunk (hemat & kompatibel Cloudflare)
            try {
                const cfResults = await Promise.all(chunk.map(async (c) => {
                    const r = await window.resolveDownloadLinkMeta(c.url_file, '', '');
                    if (!r || r.unavailable) return null;
                    if (!r.ok && (r.code === 'FILE_NOT_FOUND' || r.code === 'LINK_EXPIRED')) {
                        return { id: c.id, status: 'broken', reason: r.error || 'Link mati' };
                    }
                    if (!r.ok) {
                        return { id: c.id, status: 'unverifiable', reason: r.error || 'Tidak dapat diverifikasi' };
                    }
                    return { id: c.id, status: 'active', reason: '' };
                }));
                if (cfResults.every(Boolean)) {
                    data = { ok: true, results: cfResults };
                }
            } catch {}

            // Jalur 2: Cadangan /api/cron-check-links bila tersedia
            if (!data) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    try {
                        const res = await fetch('/api/cron-check-links', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': 'Bearer ' + idToken
                            },
                            body: JSON.stringify({ items: chunk })
                        });
                        const parsed = await safeParseJsonResponse(res);
                        if (res.ok && parsed && parsed.ok && Array.isArray(parsed.results)) {
                            data = parsed;
                            break;
                        }
                    } catch {}
                }
            }

            const chunkResults = (data && Array.isArray(data.results))
                ? data.results
                : chunk.map(c => ({ id: c.id, status: 'unverifiable', reason: 'Server sibuk / tidak terverifikasi' }));

            const dbPatch = {};
            const nowMs = Date.now();
            chunkResults.forEach(r => {
                checked++;
                if (r.status === 'active') activeCount++;
                else if (r.status === 'broken') brokenCount++;
                else unvCount++;
                if (r.id) {
                    dbPatch[`items_public/${r.id}/linkStatus`] = r.status;
                    dbPatch[`items_public/${r.id}/linkLastError`] = r.status === 'active' ? null : String(r.reason || '').slice(0, 180);
                    dbPatch[`items_public/${r.id}/linkCheckedAt`] = nowMs;
                }
            });
            if (Object.keys(dbPatch).length > 0) {
                await adminWrite('Cek Kesehatan Link (Batch)', dbPatch);
            }

            const pct = Math.min(100, Math.round((checked / targets.length) * 100));
            if (progText) progText.textContent = `Memeriksa ${checked}/${targets.length}...`;
            if (progBar) progBar.style.width = `${pct}%`;
            if (progMeta) progMeta.textContent = `Aktif: ${activeCount} • Bermasalah: ${brokenCount} • Tidak terverifikasi: ${unvCount}`;
        }

        const statusHead = adminBatchCheckCancelled ? 'Pemeriksaan dibatalkan.' : 'Pemeriksaan selesai!';
        window.showModalAlert(
            `${statusHead}
Diperiksa: ${checked}/${targets.length} item
Aktif: ${activeCount} | Tidak terverifikasi: ${unvCount} | Bermasalah: ${brokenCount}`
        );
        renderAdminBrokenLinksList();
    } catch (err) {
        console.error('[BatchCheck] Error:', err);
        window.showModalAlert(err?.isAdminWriteError ? err.message : 'Server pemeriksaan sedang sibuk, coba lagi.');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = orig;
        }
        if (progBox) progBox.classList.add('hidden');
    }
};

// Lapisan 7: Audit Dry-Run di dalam Panel Admin (hanya membaca & melaporkan, TIDAK menghapus apa pun)
window.runInAppDryRunLinkAudit = async () => {
    if (!currentUser || !isAdmin || !adminModeActive) return;
    const btn = document.getElementById('btn-run-dryrun-audit');
    const outBox = document.getElementById('admin-dryrun-output');
    const orig = btn ? btn.innerText : 'Audit Dry-Run (Tanpa Hapus)';
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Mengaudit (Dry-Run)...';
    }
    try {
        const [pubSnap, pendSnap] = await Promise.all([
            get(ref(db, 'items_public')),
            get(ref(db, 'items_pending'))
        ]);
        const findings = [];
        const inspect = async (snap, colName) => {
            if (!snap.exists()) return;
            const entries = [];
            snap.forEach(c => entries.push([c.key, c.val()]));
            for (const [id, it] of entries) {
                if (!it || typeof it !== 'object') continue;
                const isSrv = String(it.category || '').toLowerCase() === 'server';
                const isStored = !isSrv && isDirectStoredFile(it.url_file);
                const tempF = (isSrv || isStored) ? null : safeGetTempHostMatch(it.url_file);
                const tempI = safeGetTempHostMatch(it.url_img);
                let liveStatus = '-';
                if (!isSrv && !isStored && isHttpLink(it.url_file) && !isUnverifiableHost(it.url_file)) {
                    const pr = await checkLinksViaBackend(it.url_file, null);
                    liveStatus = pr?.file?.status || 'unverifiable';
                }
                if (tempF || tempI || liveStatus === 'broken' || liveStatus === 'blocked_temp_host') {
                    findings.push({
                        col: colName,
                        id,
                        title: it.title || '(Tanpa Judul)',
                        tempF: tempF || '-',
                        tempI: tempI || '-',
                        liveStatus
                    });
                }
            }
        };
        await inspect(pubSnap, 'items_public');
        await inspect(pendSnap, 'items_pending');

        if (outBox) {
            outBox.classList.remove('hidden');
            if (findings.length === 0) {
                outBox.innerHTML = `<div class="dryrun-report-box"><b>Hasil Audit Dry-Run:</b> Tidak ditemukan item dengan host sementara atau link 404.</div>`;
            } else {
                const rows = findings.map(f =>
                    `<div style="padding:6px 0; border-bottom:1px dashed var(--border-color);">
                        <b>${escapeHtml(f.title)}</b> <span style="color:var(--text-muted);">(${f.col}/${f.id})</span><br>
                        Host sementara File: <b>${escapeHtml(f.tempF)}</b> | Img: <b>${escapeHtml(f.tempI)}</b> | Status: <b style="color:var(--danger);">${escapeHtml(f.liveStatus)}</b>
                    </div>`
                ).join('');
                outBox.innerHTML = `<div class="dryrun-report-box">
                    <div style="font-weight:700; margin-bottom:6px;">Hasil Audit Dry-Run: ${findings.length} item perlu ditinjau (TIDAK ada data dihapus)</div>
                    ${rows}
                </div>`;
            }
        }
    } catch (e) {
        window.showModalAlert('Gagal menjalankan audit dry-run: ' + (e?.message || ''));
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = orig;
        }
    }
};

// Lapisan 6: Edit Link oleh Pemilik Item (tanpa hapus & upload ulang)
window.openDeadLinkNotifEdit = async (notifId, itemId) => {
    await window.markNotifRead(notifId);
    if (itemId) {
        window.openOwnerEditLink(itemId, 'Approved');
    }
};

window.openOwnerEditLink = async (itemId, status = 'Approved') => {
    if (!currentUser || !itemId) return;
    let item = globalAllItems.find(i => String(i.id) === String(itemId));
    let resolvedStatus = status;

    if (!item) {
        try {
            const pubSnap = await get(ref(db, `items_public/${itemId}`));
            if (pubSnap.exists()) {
                item = { id: itemId, ...pubSnap.val() };
                resolvedStatus = 'Approved';
            } else {
                const pendSnap = await get(ref(db, `items_pending/${itemId}`));
                if (pendSnap.exists()) {
                    item = { id: itemId, ...pendSnap.val() };
                    resolvedStatus = 'Pending';
                }
            }
        } catch {}
    }

    if (!item) {
        window.showModalAlert('Item tidak ditemukan.');
        return;
    }
    if (item.uid !== currentUser.uid && !isAdmin) {
        window.showModalAlert('Anda hanya dapat memperbarui link pada item milik Anda sendiri.');
        return;
    }

    document.getElementById('owner-edit-item-id').value = itemId;
    document.getElementById('owner-edit-item-status').value = resolvedStatus;
    const titleEl = document.getElementById('owner-edit-item-title');
    if (titleEl) titleEl.innerText = item.title || 'Item';
    const isStored = isDirectStoredFile(item.url_file);
    const origStoredEl = document.getElementById('owner-edit-orig-stored-url');
    const storedSumEl = document.getElementById('owner-edit-stored-summary');
    const storedSumTxt = document.getElementById('owner-edit-stored-summary-text');
    const urlLabelEl = document.getElementById('owner-edit-url-label');
    const fileEl = document.getElementById('owner-edit-file-url');
    if (origStoredEl) origStoredEl.value = isStored ? (item.url_file || '') : '';
    if (storedSumEl) storedSumEl.classList.toggle('hidden', !isStored);
    if (isStored && storedSumTxt) {
        const tmpInfo = resolveItemDownloadInfo(item, item.url_file);
        const sz = isDataUrl(item.url_file) ? formatBytesLocalized(estimateDataUrlBytes(item.url_file)) : t('tersimpan di node file', 'stored in file node');
        storedSumTxt.textContent = `${t('File tersimpan langsung:', 'Stored file:')} ${tmpInfo.downloadName} (${sz})`;
    }
    if (urlLabelEl) {
        urlLabelEl.textContent = isStored
            ? t('URL File Pengganti (Opsional, kosongkan untuk tetap memakai file tersimpan):', 'Replacement File URL (Optional, leave empty to keep stored file):')
            : t('URL File Download Baru (Hosting Permanen)*:', 'New Download File URL (Permanent Hosting)*:');
    }
    if (fileEl) fileEl.value = (isStored || safeIsTempHostUrl(item.url_file)) ? '' : (item.url_file || '');
    const imgEl = document.getElementById('owner-edit-img-url');
    const isSrvItem = item.category === 'Server';
    ownerPickedImg = '';
    if (imgEl) {
        imgEl.value = '';
        imgEl.dataset.current = item.url_img || '';
        imgEl.dataset.server = isSrvItem ? '1' : '';
        imgEl.dataset.full = item.hasFullImg ? '1' : '';
    }
    showOwnerPreview(item.url_img || '');
    document.getElementById('owner-edit-img-label').textContent = isSrvItem ? t('Banner Server:', 'Server Banner:') : t('Gambar Preview:', 'Preview Image:');
    document.getElementById('owner-edit-img-file').accept = isSrvItem ? 'image/*,video/mp4,video/webm' : 'image/jpeg,image/png,image/webp';
    document.getElementById('owner-edit-file-group').classList.toggle('hidden', isSrvItem);
    if (fileEl) {
        fileEl.dataset.current = fileEl.value;
        fileEl.dataset.broken = item.linkStatus && item.linkStatus !== 'active' ? '1' : '';
    }
    const oInfo = resolveItemDownloadInfo(item, item.url_file);
    const oFn = document.getElementById('owner-edit-file-name');
    const oEv = document.getElementById('owner-edit-file-ext-value');
    const oEt = document.getElementById('owner-edit-file-ext-text');
    if (oFn) oFn.value = item.fileName || oInfo.downloadName;
    if (oEv) oEv.value = item.fileExt || oInfo.fileExt;
    if (oEt) oEt.textContent = (item.fileExt || oInfo.fileExt) ? `.${item.fileExt || oInfo.fileExt}` : 'Auto';

    updateLinkDetectBar('owner_edit', document.getElementById('owner-edit-file-url')?.value || '');
    window.openDialog('dialog-owner-edit-link');
};

// Gambar preview pilihan pemilik (hasil unggah dari HP)
let ownerPickedImg = '';
function showOwnerPreview(src) {
    const img = document.getElementById('owner-edit-img-preview');
    if (!img) return;
    const show = !!src && !/^data:video|\.(mp4|webm)(\?|$)/i.test(src);
    img.classList.toggle('hidden', !show);
    if (show) img.src = src; else img.removeAttribute('src');
}
window.onOwnerImgUrl = (val) => {
    ownerPickedImg = '';
    showOwnerPreview(val.trim() || document.getElementById('owner-edit-img-url').dataset.current || '');
};
window.pickOwnerPreview = async (input) => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const isSrv = document.getElementById('owner-edit-img-url').dataset.server === '1';
    const maxMB = isSrv ? (uploadLimitsConfig.maxServerBannerMB || 8) : (uploadLimitsConfig.maxImageMB || 5);
    if (!(file.type.startsWith('image/') || (isSrv && /^video\/(mp4|webm)$/.test(file.type)))) {
        window.showModalAlert(t('Format gambar tidak didukung.', 'Unsupported image format.'));
        return;
    }
    if (file.size > maxMB * 1024 * 1024) {
        window.showModalAlert(t(`Terlalu besar (maks ${maxMB}MB).`, `Too large (max ${maxMB}MB).`));
        return;
    }
    const pick = document.getElementById('btn-owner-pick-img');
    const save = document.getElementById('btn-save-owner-link');
    const label = pick.innerText;
    pick.disabled = save.disabled = true;
    pick.innerText = t('Memproses gambar...', 'Processing image...');
    try {
        const copy = await readFileIntoMemoryCopy(file, () => {});
        ownerPickedImg = await uploadBinaryToFirebaseStorage(await compressImageForFreeTier(copy.blob, 960, 0.75), 'previews', copy.name, () => {});
        document.getElementById('owner-edit-img-url').value = '';
        showOwnerPreview(ownerPickedImg);
    } catch (err) {
        window.showModalAlert(getFriendlyUploadError(err));
    } finally {
        pick.disabled = save.disabled = false;
        pick.innerText = label;
    }
};

window.saveOwnerLinkEdit = async () => {
    if (!currentUser) return;
    const itemId = document.getElementById('owner-edit-item-id')?.value;
    const status = document.getElementById('owner-edit-item-status')?.value || 'Approved';
    const rawNewUrl = (document.getElementById('owner-edit-file-url')?.value || '').trim();
    const origStoredUrl = (document.getElementById('owner-edit-orig-stored-url')?.value || '').trim();
    const newFileUrl = rawNewUrl || origStoredUrl;
    const imgEl = document.getElementById('owner-edit-img-url');
    const typedImg = (imgEl?.value || '').trim();
    const newImgUrl = ownerPickedImg || (typedImg !== imgEl?.dataset.current ? typedImg : '');
    const fileEl = document.getElementById('owner-edit-file-url');
    const isSrvItem = imgEl?.dataset.server === '1';
    const keepingStored = !rawNewUrl && isDirectStoredFile(origStoredUrl);
    const fileChanged = !isSrvItem && !keepingStored && (rawNewUrl !== (fileEl?.dataset.current || '') || fileEl?.dataset.broken === '1');

    if (!itemId) return;
    if ((fileChanged && safeIsTempHostUrl(newFileUrl)) || (newImgUrl && safeIsTempHostUrl(newImgUrl))) {
        window.showModalAlert(TEMP_HOST_ERROR_MESSAGE);
        return;
    }
    if (fileChanged && (!isSafeMediaOrFileUrl(newFileUrl) || !isValidDownloadUrl(newFileUrl))) {
        window.showModalAlert(t('Masukkan URL file HTTPS dari hosting permanen yang valid (MediaFire, Google Drive, Catbox permanen, GitHub, Dropbox).', 'Enter a valid permanent HTTPS download URL.'));
        return;
    }
    if (newImgUrl && !isSafeMediaOrFileUrl(newImgUrl)) {
        window.showModalAlert(t('URL gambar preview tidak valid.', 'Invalid preview image URL.'));
        return;
    }

    if (fileChanged) {
        const cat = globalAllItems.find(i => String(i.id) === String(itemId))?.category || 'Mod';
        const picked = normalizeFileExt(document.getElementById('owner-edit-file-ext-value')?.value || '');
        const fromUrl = extractFileInfoFromUrlOrName(newFileUrl).fileExt;
        if ([picked, fromUrl].some(x => x && !extsFor(cat).includes(x))) { window.showModalAlert(EXT_MESSAGE); return; }
    }

    const btn = document.getElementById('btn-save-owner-link');
    const orig = btn ? btn.innerText : t('Simpan', 'Save');
    if (btn) {
        btn.disabled = true;
        btn.innerText = fileChanged ? t('Memeriksa link...', 'Checking link...') : t('Menyimpan...', 'Saving...');
    }

    try {
        let checkRes = { file: null, image: null };
        const imgToCheck = newImgUrl && !newImgUrl.startsWith('data:') ? newImgUrl : null;
        if (fileChanged || imgToCheck) {
            checkRes = await checkLinksViaBackend(fileChanged ? newFileUrl : null, imgToCheck);
            if (checkRes.file) {
                if (checkRes.file.status === 'blocked_temp_host') throw new Error(TEMP_HOST_ERROR_MESSAGE);
                if (checkRes.file.status === 'broken') throw new Error(t('Link file baru tidak dapat diakses: ', 'New file link is unreachable: ') + (checkRes.file.reason || '404'));
            }
            if (checkRes.image) {
                if (checkRes.image.status === 'blocked_temp_host') throw new Error(TEMP_HOST_ERROR_MESSAGE);
                if (checkRes.image.status === 'broken') throw new Error(t('URL gambar baru tidak dapat diakses.', 'New image URL is unreachable.'));
            }
        }

        const nodePath = status === 'Pending' ? `items_pending/${itemId}` : `items_public/${itemId}`;
        const patch = {};
        if (fileChanged || (!isSrvItem && keepingStored)) {
            if (fileChanged) patch.url_file = newFileUrl;
            Object.assign(patch, {
                linkStatus: keepingStored ? 'active' : (checkRes?.file?.status || 'active'),
                linkStatusLabel: keepingStored ? t('File tersimpan langsung', 'Directly stored file') : (checkRes?.file?.label || t('Link aktif', 'Active link')),
                linkFailCount: 0,
                linkLastError: null,
                linkCheckedAt: Date.now()
            });
        }
        if (newImgUrl) patch.url_img = newImgUrl;
        if (newImgUrl && imgEl?.dataset.full === '1') patch.hasFullImg = false;
        const ownerExt = normalizeFileExt(document.getElementById('owner-edit-file-ext-value')?.value || '') || extractFileInfoFromUrlOrName(newFileUrl).fileExt;
        const ownerNameRaw = (document.getElementById('owner-edit-file-name')?.value || '').trim();
        if (ownerExt && !isSrvItem) patch.fileExt = ownerExt;
        if (ownerNameRaw && !isSrvItem) {
            const base = ownerNameRaw.replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9._ -]/g, '_').trim().replace(/\s+/g, '_').slice(0, 90);
            patch.fileName = ownerExt ? `${base}.${ownerExt}` : ownerNameRaw.slice(0, 120);
        }

        if (Object.keys(patch).length) await update(ref(db, nodePath), patch);
        if (patch.hasFullImg === false) await set(ref(db, `items_files/${itemId}/imgData`), null).catch(() => {});
        window.closeDialog('dialog-owner-edit-link');
        window.showModalAlert(t('Item berhasil diperbarui.', 'Item updated.'));
        if (window.loadMyContent) window.loadMyContent();
    } catch (err) {
        window.showModalAlert('Gagal memperbarui item: ' + (err && err.message ? err.message : ''));
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = orig;
        }
    }
};


// ==========================================================
// IN-APP FULL-SCREEN IMAGE LIGHTBOX (PINCH ZOOM, PAN, RETRY)
// ==========================================================
const ImageLightbox = (() => {
    let currentSrc = '';
    let scale = 1;
    let tx = 0;
    let ty = 0;
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let lastTapTime = 0;

    function applyTransform() {
        const img = document.getElementById('lightbox-img');
        if (!img) return;
        img.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    }

    function resetTransform() {
        scale = 1;
        tx = 0;
        ty = 0;
        applyTransform();
    }

    function loadSrc(src) {
        currentSrc = src || '';
        const img = document.getElementById('lightbox-img');
        const sk = document.getElementById('lightbox-skeleton');
        const errBox = document.getElementById('lightbox-error');
        const origLink = document.getElementById('lightbox-open-original');
        resetTransform();

        if (sk) sk.classList.remove('hidden');
        if (errBox) errBox.classList.add('hidden');
        if (img) img.classList.add('hidden');
        if (origLink) {
            if (currentSrc && currentSrc.startsWith('http')) {
                origLink.href = currentSrc;
                origLink.classList.remove('hidden');
            } else if (currentSrc && currentSrc.startsWith('data:')) {
                origLink.href = currentSrc;
                origLink.classList.remove('hidden');
            } else {
                origLink.classList.add('hidden');
            }
        }

        if (!img) return;
        img.onload = () => {
            if (sk) sk.classList.add('hidden');
            if (errBox) errBox.classList.add('hidden');
            img.classList.remove('hidden');
        };
        img.onerror = () => {
            if (sk) sk.classList.add('hidden');
            img.classList.add('hidden');
            if (errBox) errBox.classList.remove('hidden');
        };
        img.src = currentSrc;
    }

    function bindStageGestures() {
        const stage = document.getElementById('lightbox-stage');
        const img = document.getElementById('lightbox-img');
        if (!stage || !img || stage.dataset.gesturesBound === '1') return;
        stage.dataset.gesturesBound = '1';

        stage.addEventListener('touchstart', (e) => {
            if (e.touches.length === 2) {
                isDragging = false;
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                pinchStartDist = Math.hypot(dx, dy);
                pinchStartScale = scale;
            } else if (e.touches.length === 1) {
                const now = Date.now();
                if (now - lastTapTime < 280 && e.target === img) {
                    scale = scale > 1 ? 1 : 2.2;
                    if (scale === 1) { tx = 0; ty = 0; }
                    applyTransform();
                    lastTapTime = 0;
                    return;
                }
                lastTapTime = now;
                if (scale > 1) {
                    isDragging = true;
                    startX = e.touches[0].clientX - tx;
                    startY = e.touches[0].clientY - ty;
                }
            }
        }, { passive: true });

        stage.addEventListener('touchmove', (e) => {
            if (e.touches.length === 2 && pinchStartDist > 0) {
                e.preventDefault();
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                const dist = Math.hypot(dx, dy);
                scale = Math.min(4, Math.max(1, pinchStartScale * (dist / pinchStartDist)));
                if (scale <= 1.02) { scale = 1; tx = 0; ty = 0; }
                applyTransform();
            } else if (e.touches.length === 1 && isDragging && scale > 1) {
                e.preventDefault();
                tx = e.touches[0].clientX - startX;
                ty = e.touches[0].clientY - startY;
                applyTransform();
            }
        }, { passive: false });

        stage.addEventListener('touchend', () => {
            isDragging = false;
            pinchStartDist = 0;
        }, { passive: true });

        stage.addEventListener('wheel', (e) => {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.2 : -0.2;
            scale = Math.min(4, Math.max(1, scale + delta));
            if (scale === 1) { tx = 0; ty = 0; }
            applyTransform();
        }, { passive: false });
    }

    function open(src, title = 'Preview Gambar') {
        const overlay = document.getElementById('image-lightbox-overlay');
        const titleEl = document.getElementById('lightbox-title');
        if (!overlay) return;
        bindStageGestures();
        if (titleEl) titleEl.innerText = title || 'Preview Gambar';
        overlay.classList.remove('hidden');
        ScrollLock.lock('lightbox');
        loadSrc(src);
        try { history.pushState({ stecyLightbox: true }, ''); } catch {}
    }

    function close() {
        const overlay = document.getElementById('image-lightbox-overlay');
        if (!overlay || overlay.classList.contains('hidden')) return;
        overlay.classList.add('hidden');
        const img = document.getElementById('lightbox-img');
        if (img) img.src = '';
        resetTransform();
        ScrollLock.unlock('lightbox');
    }

    function retry() {
        if (currentSrc) loadSrc(currentSrc);
    }

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') close();
    });
    // Penutupan lightbox via tombol Back ditangani oleh popstate tunggal

    return { open, close, retry };
})();

window.openImageLightbox = (src, title) => ImageLightbox.open(src, title);
window.closeImageLightbox = () => ImageLightbox.close();
window.retryImageLightbox = () => ImageLightbox.retry();
window.handleLightboxBackdropClick = (e) => {
    const img = document.getElementById('lightbox-img');
    if (e.target !== img) ImageLightbox.close();
};

window.handleServerShortDescInput = (el, counterId, errId) => {
    if (!el) return;
    let val = el.value || '';
    const errEl = document.getElementById(errId);
    let warnMsg = '';

    // Batasi maksimal 2 baris (maksimal 1 newline)
    const lines = val.split(/\r?\n/);
    if (lines.length > 2) {
        val = lines.slice(0, 2).join('\n');
        warnMsg = 'Maksimal 2 baris untuk deskripsi singkat server.';
    }
    if (val.length > 100) {
        val = val.slice(0, 100);
        warnMsg = 'Maksimal 100 karakter.';
    }
    if (el.value !== val) el.value = val;

    const cEl = document.getElementById(counterId);
    if (cEl) cEl.textContent = `${val.length}/100`;
    if (errEl) errEl.textContent = warnMsg;
};

// ==========================================================
// SERVICE WORKER REGISTRATION (CACHE-FIRST STATIC ASSETS)
// ==========================================================
if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').then((reg) => {
            if (reg && typeof reg.update === 'function') reg.update().catch(() => {});
        }).catch(() => {});
    });
}

// ==========================================================
// UNIFIED CARD CLICK EVENT DELEGATION (SEMUA, KATEGORI, KONTEN SAYA)
// ==========================================================
document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    // Abaikan klik pada tombol aksi di dalam card (Download, Bintang, Salin, Edit, Hapus)
    if (target.closest('button, a, .badge-star, .btn-star, .btn-download-compact, .btn-copy-ip')) return;
    const card = target.closest('[data-item-id]');
    if (!card) return;
    const itemId = card.getAttribute('data-item-id');
    if (itemId) {
        window.openDetail(itemId);
    }
});

// ==========================================================
// STABILITAS HARIAN: GLOBAL ERROR HANDLER, BACK BUTTON & KEYBOARD
// ==========================================================
// Satu penangkap error untuk seluruh aplikasi. Admin melihat rinciannya supaya penyebabnya bisa dilacak.
let lastErrorToast = 0;
function reportError(reason, where) {
    const message = String(reason?.message || reason?.code || reason || '');
    // bukan kerusakan: pembatalan, peringatan tata letak, dan script luar (iklan atau ekstensi)
    if (!message || reason?.name === 'AbortError' || /ResizeObserver loop|^Script error|timeout/i.test(message)) return;
    if (/permission.denied/i.test(message)) return window.showToast(t('Akses ditolak oleh aturan server.', 'Access denied by server rules.'), 'error');
    if (Date.now() - lastErrorToast < 30000) return;
    lastErrorToast = Date.now();
    if (isAdmin) {
        const at = where || String(reason?.stack || '').match(/[\w-]+\.js[^\s:]*:\d+:\d+/)?.[0] || '';
        window.showToast(`Error: ${message.slice(0, 160)} ${at}`, 'error');
    } else window.showToast(t('Terjadi kendala. Periksa koneksi lalu coba lagi.', 'Something went wrong. Check your connection and try again.'), 'error');
}
window.addEventListener('error', (ev) => {
    console.error('[GlobalError]', ev.error || ev.message);
    reportError(ev.error || ev.message, ev.filename ? `${ev.filename.split('/').pop()}:${ev.lineno}:${ev.colno}` : '');
});
window.addEventListener('unhandledrejection', (ev) => {
    console.error('[UnhandledRejection]', ev.reason);
    reportError(ev.reason);
});

// Satu listener popstate terpusat: tutup overlay teratas dulu sebelum berpindah layar
window.addEventListener('popstate', () => {
    const lb = document.getElementById('image-lightbox-overlay');
    if (lb && !lb.classList.contains('hidden')) {
        window.closeImageLightbox();
        return;
    }
    if (document.getElementById('file-picker-sheet-overlay')?.classList.contains('active')) {
        window.closeHalfFilePicker();
        return;
    }
    if (document.getElementById('bottom-sheet-overlay')?.classList.contains('active')) {
        window.closeBottomSheet();
        return;
    }
    if (activeDialogs.length > 0) {
        window.closeTopDialog();
        return;
    }
    if (document.getElementById('admin-badge-sheet-overlay')?.classList.contains('active')) {
        window.closeAdminBadgesSheet();
        return;
    }
    if (document.getElementById('admin-user-actions-sheet-overlay')?.classList.contains('active')) {
        window.closeAdminUserActionsSheet();
        return;
    }
    if (document.getElementById('admin-content-actions-sheet-overlay')?.classList.contains('active')) {
        window.closeAdminContentActionsSheet();
        return;
    }
    if (document.getElementById('badge-sheet-overlay')?.classList.contains('active')) {
        window.closeBadgeDetailSheet();
        return;
    }
    if (activeScreenId === 'screen-article-container') {
        window.closeArticleReader();
        return;
    }
    if (activeScreenId === 'screen-detail-container') {
        window.closeDetail();
        return;
    }
    ScrollLock.syncWithDOM();
});

// Keyboard HP tidak menutupi input/textarea yang sedang difokuskan
document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        setTimeout(() => {
            try { el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
        }, 280);
    }
});

// ==========================================================
// HASH ROUTING GUARD (#admin/<tab> & #item/<id> SERVER REDIRECT)
// ==========================================================
function handleAppHashRoute() {
    const h = window.location.hash || '';
    const admM = h.match(/^#admin\/([a-z]+)/);
    if (admM && isAdmin && adminModeActive) {
        if (activeScreenId !== 'screen-admin') window.switchScreen('screen-admin');
        else window.switchAdminTab(admM[1], false);
        return;
    }
    const itemM = h.match(/^#item\/([^/?#]+)/);
    if (itemM && itemM[1]) {
        const target = globalAllItems.find(i => String(i.id) === String(itemM[1]));
        if (target) {
            if ((target.category || '').toLowerCase() === 'server') {
                window.switchScreen('screen-home');
                window.setCategoryFilter('Server');
                window.showToast('Item Server tidak memiliki halaman detail.', 'info');
            } else {
                window.openDetail(target.id);
            }
        }
    }
}
window.addEventListener('hashchange', handleAppHashRoute);


// ==========================================================
// POIN 5: ADMIN UPLOAD MASSAL DENGAN BANYAK FORM (ACCORDION,
// KOMPONEN FORM BERSAMA, DRAF INDEXEDDB 50MB, ANTREAN & ROLLBACK)
// ==========================================================
const BULK_MAX_FORMS = 30;
const BULK_MAX_DRAFT_BYTES = 50 * 1024 * 1024; // 50 MB total draft budget
const BULK_WARN_DRAFT_BYTES = 40 * 1024 * 1024; // 40 MB warning threshold
const BULK_IDB_NAME = 'stecy_bulk_upload_idb_v1';
const BULK_IDB_STORE = 'drafts';

let sharedFormMode = 'single'; // 'single' | 'bulk'
let singleUploadStateBackup = null;
let bulkDrafts = [];
let activeBulkOpenId = null;
let bulkPublishTarget = 'approved'; // 'approved' | 'pending'
let bulkApplyDefaults = { category: 'Mod', version: '0.15.10', ownerUid: '', ownerName: 'Admin' };
let bulkRunning = false;
let bulkPaused = false;
let bulkCancelled = false;
let bulkActiveAbortCtrl = null;
let bulkIdbAvailable = true;
let bulkIdbDb = null;
let bulkIdbRestored = false;
let bulkSaveDebounceTimer = null;
let bulkLastSavedAt = 0;
let bulkOwnerPickerTarget = 'apply_all'; // 'apply_all' | 'form'
let bulkOwnerSearchQuery = '';
let bulkHydratingForm = false;
const bulkThumbObjectUrls = new Map(); // draftId -> objectURL (revoked on change/delete/unmount)

// --- INDEXEDDB DRAF ENGINE (FALLBACK KE MEMORI BILA TIDAK TERSEDIA) ---
function openBulkDraftDB() {
    if (!bulkIdbAvailable) return Promise.resolve(null);
    if (bulkIdbDb) return Promise.resolve(bulkIdbDb);
    if (typeof indexedDB === 'undefined') {
        bulkIdbAvailable = false;
        showBulkIdbFallbackWarn(true);
        return Promise.resolve(null);
    }
    return new Promise((resolve) => {
        try {
            const req = indexedDB.open(BULK_IDB_NAME, 1);
            req.onupgradeneeded = (ev) => {
                const dbInst = ev.target.result;
                if (!dbInst.objectStoreNames.contains(BULK_IDB_STORE)) {
                    dbInst.createObjectStore(BULK_IDB_STORE, { keyPath: 'id' });
                }
            };
            req.onsuccess = (ev) => {
                bulkIdbDb = ev.target.result;
                showBulkIdbFallbackWarn(false);
                resolve(bulkIdbDb);
            };
            req.onerror = () => {
                bulkIdbAvailable = false;
                showBulkIdbFallbackWarn(true);
                resolve(null);
            };
        } catch {
            bulkIdbAvailable = false;
            showBulkIdbFallbackWarn(true);
            resolve(null);
        }
    });
}

function showBulkIdbFallbackWarn(show) {
    const el = document.getElementById('bulk-idb-fallback-warn');
    if (el) el.classList.toggle('hidden', !show);
}

function formatClockHHMM(ts) {
    try {
        return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts));
    } catch {
        return '';
    }
}

function serializeBulkDraftForIDB(d, idx) {
    return {
        id: d.id,
        order: idx,
        category: d.category || 'Mod',
        title: d.title || '',
        serverName: d.serverName || '',
        serverShortDesc: d.serverShortDesc || '',
        country: d.country || 'Indonesia',
        serverIp: d.serverIp || '',
        serverPort: d.serverPort || '19132',
        version: d.version || '0.15.10',
        desc: d.desc || '',
        imgUrl: d.imgUrl || '',
        imgBlob: d.imgBlob instanceof Blob ? d.imgBlob : null,
        imgName: d.imgName || '',
        imgThumbDataUrl: d.imgThumbDataUrl || '',
        fileUrl: d.fileUrl || '',
        fileBlob: d.fileBlob instanceof Blob ? d.fileBlob : null,
        fileName: d.fileName || '',
        fileExt: d.fileExt || '',
        ownerUid: d.ownerUid || '',
        ownerName: d.ownerName || 'Admin',
        manualOverrides: d.manualOverrides || { category: false, version: false, owner: false },
        pubError: d.pubError || '',
        updatedAt: d.updatedAt || Date.now()
    };
}

async function saveAllBulkDraftsToIDBNow() {
    updateBulkDraftMetaUI();
    const dbInst = await openBulkDraftDB();
    if (!dbInst) return;
    try {
        await new Promise((resolve, reject) => {
            const tx = dbInst.transaction(BULK_IDB_STORE, 'readwrite');
            const store = tx.objectStore(BULK_IDB_STORE);
            store.clear();
            bulkDrafts.forEach((d, idx) => {
                store.put(serializeBulkDraftForIDB(d, idx));
            });
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
        });
        bulkLastSavedAt = Date.now();
        updateBulkDraftMetaUI();
    } catch (err) {
        console.warn('[BulkIDB Save]', err);
    }
}

function scheduleBulkDraftIDBSave() {
    clearTimeout(bulkSaveDebounceTimer);
    bulkSaveDebounceTimer = setTimeout(() => {
        saveAllBulkDraftsToIDBNow();
    }, 800);
}

async function deleteSingleBulkDraftFromIDB(draftId) {
    const dbInst = await openBulkDraftDB();
    if (!dbInst) return;
    try {
        await new Promise((resolve) => {
            const tx = dbInst.transaction(BULK_IDB_STORE, 'readwrite');
            tx.objectStore(BULK_IDB_STORE).delete(draftId);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
    } catch {}
}

async function clearAllBulkDraftsFromIDB() {
    const dbInst = await openBulkDraftDB();
    if (!dbInst) return;
    try {
        await new Promise((resolve) => {
            const tx = dbInst.transaction(BULK_IDB_STORE, 'readwrite');
            tx.objectStore(BULK_IDB_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
    } catch {}
}

async function loadBulkDraftsFromIDB() {
    const statusEl = document.getElementById('bulk-draft-status-text');
    const dbInst = await openBulkDraftDB();
    if (!dbInst) return [];
    try {
        const rows = await new Promise((resolve) => {
            const tx = dbInst.transaction(BULK_IDB_STORE, 'readonly');
            const req = tx.objectStore(BULK_IDB_STORE).getAll();
            req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
            req.onerror = () => resolve([]);
        });
        rows.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
        if (rows.length > 0 && statusEl) {
            statusEl.textContent = t(`Memulihkan ${rows.length} draf...`, `Restoring ${rows.length} drafts...`);
        }
        return rows.map(r => ({
            ...createEmptyBulkFormDraft(),
            ...r,
            pubStatus: 'idle',
            pubError: r.pubError || '',
            incompleteHighlight: false
        }));
    } catch {
        return [];
    }
}

function getBulkDraftItemByteSize(d) {
    if (!d) return 0;
    const imgSize = d.imgBlob instanceof Blob ? d.imgBlob.size : 0;
    const fileSize = d.fileBlob instanceof Blob ? d.fileBlob.size : 0;
    const textSize = (d.title?.length || 0) + (d.desc?.length || 0) + (d.imgUrl?.length || 0) + (d.fileUrl?.length || 0);
    return imgSize + fileSize + textSize;
}

function getTotalBulkDraftBytes() {
    return bulkDrafts.reduce((acc, d) => acc + getBulkDraftItemByteSize(d), 0);
}

function checkBulkDraftBudgetForNewBlob(newBlobBytes, kind) {
    const openDraft = bulkDrafts.find(d => d.id === activeBulkOpenId);
    const existingKindBytes = openDraft
        ? (kind === 'img'
            ? (openDraft.imgBlob instanceof Blob ? openDraft.imgBlob.size : 0)
            : (openDraft.fileBlob instanceof Blob ? openDraft.fileBlob.size : 0))
        : 0;
    const projected = getTotalBulkDraftBytes() - existingKindBytes + (Number(newBlobBytes) || 0);
    if (projected > BULK_MAX_DRAFT_BYTES) {
        window.showModalAlert(t(
            'Total ukuran draf melebihi batas 50 MB. Terbitkan atau hapus sebagian draf, atau gunakan link URL download.',
            'Total draft size exceeds the 50 MB limit. Publish or delete some drafts, or use a download URL.'
        ));
        return false;
    }
    if (projected >= BULK_WARN_DRAFT_BYTES) {
        window.showToast(t(
            `Peringatan: total draf mendekati batas 50 MB (${(projected / (1024 * 1024)).toFixed(1)} MB).`,
            `Warning: total drafts approaching 50 MB limit (${(projected / (1024 * 1024)).toFixed(1)} MB).`
        ), 'error');
    }
    return true;
}

function updateBulkDraftMetaUI() {
    const statusEl = document.getElementById('bulk-draft-status-text');
    const sizeEl = document.getElementById('bulk-draft-size-text');
    const totalBytes = getTotalBulkDraftBytes();
    const totalMB = (totalBytes / (1024 * 1024)).toFixed(1);

    if (sizeEl) {
        sizeEl.textContent = `${totalMB} / 50 MB`;
        sizeEl.classList.toggle('bulk-draft-size-warn', totalBytes >= BULK_WARN_DRAFT_BYTES);
    }
    if (statusEl) {
        if (!bulkIdbAvailable) {
            statusEl.textContent = t('Mode memori sementara', 'Temporary memory mode');
        } else if (bulkLastSavedAt > 0) {
            statusEl.textContent = t(`Tersimpan sementara • ${formatClockHHMM(bulkLastSavedAt)}`, `Draft saved • ${formatClockHHMM(bulkLastSavedAt)}`);
        } else {
            statusEl.textContent = t(`${bulkDrafts.length} draf aktif`, `${bulkDrafts.length} active drafts`);
        }
    }
}

// --- THUMBNAIL RINGAN & OBJECT URL MANAGEMENT ---
async function makeSmallThumbDataUrl(blob) {
    try {
        if (!blob || !blob.type || !blob.type.startsWith('image/')) return '';
        const smallBlob = await compressImageForFreeTier(blob, 96, 0.65);
        return await blobToDataUrlAsync(smallBlob);
    } catch {
        return '';
    }
}

function revokeBulkThumbUrl(draftId) {
    const prev = bulkThumbObjectUrls.get(draftId);
    if (prev) {
        try { URL.revokeObjectURL(prev); } catch {}
        bulkThumbObjectUrls.delete(draftId);
    }
}

function revokeAllBulkThumbUrls() {
    bulkThumbObjectUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch {} });
    bulkThumbObjectUrls.clear();
}

function getBulkDraftHeaderThumbSrc(d) {
    if (d.imgThumbDataUrl) return d.imgThumbDataUrl;
    if (d.imgUrl && isValidPreviewUrl(d.imgUrl)) return d.imgUrl;
    if (d.imgBlob instanceof Blob && d.imgBlob.type && d.imgBlob.type.startsWith('image/')) {
        let objUrl = bulkThumbObjectUrls.get(d.id);
        if (!objUrl) {
            try {
                objUrl = URL.createObjectURL(d.imgBlob);
                bulkThumbObjectUrls.set(d.id, objUrl);
            } catch {
                objUrl = '';
            }
        }
        if (objUrl) return objUrl;
    }
    return BROKEN_IMG_PLACEHOLDER;
}

// --- VALIDASI BERSAMA UNTUK SATU FORM UPLOAD ---
function createEmptyBulkFormDraft(overrides = {}) {
    const defUid = bulkApplyDefaults.ownerUid || currentUser?.uid || '';
    const defName = bulkApplyDefaults.ownerName || currentUsername || 'Admin';
    return {
        id: 'bf_' + Date.now() + '_' + Math.floor(Math.random() * 100000),
        category: bulkApplyDefaults.category || 'Mod',
        title: '',
        serverName: '',
        serverShortDesc: '',
        country: 'Indonesia',
        serverIp: '',
        serverPort: '19132',
        version: bulkApplyDefaults.version || '0.15.10',
        desc: '',
        imgUrl: '',
        imgBlob: null,
        imgName: '',
        imgThumbDataUrl: '',
        fileUrl: '',
        fileBlob: null,
        fileName: '',
        fileExt: '',
        ownerUid: defUid,
        ownerName: defName,
        manualOverrides: { category: false, version: false, owner: false },
        pubStatus: 'idle', // idle | waiting | sending | success | failed
        pubError: '',
        incompleteHighlight: false,
        updatedAt: Date.now(),
        ...overrides
    };
}

function evaluateBulkFormStatus(d) {
    const isSrv = (d.category || 'Mod') === 'Server';
    const titleVal = (isSrv ? d.serverName : d.title || '').trim();
    const descVal = (d.desc || '').trim();
    const hasImg = (d.imgBlob instanceof Blob) || isValidPreviewUrl(d.imgUrl);
    const hasFile = isSrv ? true : ((d.fileBlob instanceof Blob) || isValidDownloadUrl(d.fileUrl));
    const hasIp = !isSrv || Boolean((d.serverIp || '').trim());
    const portNum = parseInt(String(d.serverPort || ''), 10);
    const hasPort = !isSrv || (Number.isFinite(portNum) && portNum >= 1 && portNum <= 65535);
    const extVal = isSrv ? 'srv' : (normalizeFileExt(d.fileExt) || extractFileInfoFromUrlOrName(d.fileName || d.fileUrl).fileExt);

    const hasAnyInput = Boolean(
        titleVal || descVal || (d.imgUrl || '').trim() || (d.imgBlob instanceof Blob) ||
        (d.fileUrl || '').trim() || (d.fileBlob instanceof Blob) || (isSrv && (d.serverIp || '').trim())
    );

    const missing = [];
    if (!titleVal || titleVal.toLowerCase() === 'tanpa judul') missing.push(isSrv ? t('Nama Server', 'Server Name') : t('Judul', 'Title'));
    if (!descVal) missing.push(t('Deskripsi', 'Description'));
    if (!hasImg) missing.push(t('Gambar Preview', 'Preview Image'));
    else if (d.imgUrl && safeIsTempHostUrl(d.imgUrl)) missing.push(t('Host gambar sementara', 'Temp image host'));

    if (isSrv) {
        if (!hasIp) missing.push('IP Server');
        if (!hasPort) missing.push('Port');
    } else {
        if (!hasFile) missing.push(t('File / URL Download', 'File / Download URL'));
        else if (d.fileUrl && safeIsTempHostUrl(d.fileUrl)) missing.push(t('Host file sementara', 'Temp file host'));
        if (hasFile && !extVal) missing.push(t('Ekstensi file', 'File extension'));
    }

    if (!hasAnyInput) {
        return { state: 'empty', missingCount: missing.length, missing, ready: false };
    }
    if (missing.length > 0) {
        return { state: 'incomplete', missingCount: missing.length, missing, ready: false };
    }
    return { state: 'ready', missingCount: 0, missing: [], ready: true };
}

// --- KOMPONEN FORM UPLOAD BERSAMA (#shared-upload-form-fields) ---
function readCurrentSharedFormFields() {
    const catWrap = document.getElementById('selected-category-text-wrap')?.querySelector('span');
    const ctryWrap = document.getElementById('selected-country-text-wrap')?.querySelector('span');
    return {
        category: catWrap ? catWrap.innerText.trim() : 'Mod',
        title: document.getElementById('add-title')?.value || '',
        serverName: document.getElementById('add-server-name')?.value || '',
        serverShortDesc: document.getElementById('add-server-short-desc')?.value || '',
        country: ctryWrap ? ctryWrap.innerText.trim() : 'Indonesia',
        serverIp: document.getElementById('add-server-ip')?.value || '',
        serverPort: document.getElementById('add-server-port')?.value || '19132',
        version: document.getElementById('selected-version-text')?.innerText?.trim() || '0.15.10',
        desc: document.getElementById('add-desc')?.value || '',
        imgUrl: document.getElementById('add-img')?.value || '',
        imgBlob: localImageFileObj || null,
        imgName: localImageFileObj?.name || '',
        fileUrl: document.getElementById('add-file')?.value || '',
        fileBlob: localDocFileObj || null,
        fileName: document.getElementById('add-file-name-value')?.value || localDocFileObj?.name || '',
        fileExt: document.getElementById('add-file-ext-value')?.value || ''
    };
}

function hydrateSharedFormFields(state, isBulkMode = false) {
    bulkHydratingForm = true;
    try {
        const ownerRow = document.getElementById('shared-form-bulk-owner-row');
        const ownerBtn = document.getElementById('shared-form-owner-btn');
        if (ownerRow) ownerRow.classList.toggle('hidden', !isBulkMode);
        if (ownerBtn && isBulkMode) ownerBtn.textContent = '@' + (state.ownerName || currentUsername || 'Admin');

        const cat = categoryOptions.includes(state.category) ? state.category : 'Mod';
        window.selectCategoryForm(cat);

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        setVal('add-title', state.title);
        setVal('add-server-name', state.serverName);
        setVal('add-server-short-desc', state.serverShortDesc);
        setVal('add-server-ip', state.serverIp);
        setVal('add-server-port', state.serverPort || '19132');
        setVal('add-desc', state.desc);
        setVal('add-img', state.imgUrl);
        setVal('add-file', state.fileUrl);
        setVal('add-file-name-value', state.fileName);
        setVal('add-file-ext-value', state.fileExt);

        const sDescEl = document.getElementById('add-server-short-desc');
        if (sDescEl && typeof window.handleServerShortDescInput === 'function') {
            window.handleServerShortDescInput(sDescEl, 'add-server-short-desc-counter', 'add-server-short-desc-err');
        }

        const verEl = document.getElementById('selected-version-text');
        if (verEl) verEl.innerText = state.version || '0.15.10';

        const country = flagIcons[state.country] ? state.country : 'Indonesia';
        const ctryEl = document.getElementById('selected-country-text-wrap');
        if (ctryEl) {
            ctryEl.innerHTML = `<img src="https://flagcdn.com/${flagIcons[country]}.svg" style="width:20px; height:15px; object-fit:contain; border-radius:2px;"> <span>${country}</span>`;
        }

        const extTxt = document.getElementById('add-file-ext-text');
        const extHint = document.getElementById('add-file-ext-hint');
        const cleanExt = normalizeFileExt(state.fileExt);
        if (extTxt) {
            extTxt.textContent = cleanExt ? `.${cleanExt}` : t('Pilih ekstensi (.zip, .modpkg, .js)', 'Select extension (.zip, .modpkg, .js)');
            extTxt.style.color = cleanExt ? 'var(--primary)' : 'var(--text-muted)';
        }
        if (extHint) {
            extHint.textContent = state.fileName ? t(`File: ${state.fileName}`, `File: ${state.fileName}`) : t('Terdeteksi otomatis dari file/URL', 'Auto-detected from file/URL');
        }

        localImageBase64 = null;
        localFileBase64 = null;
        localImageFileObj = state.imgBlob instanceof Blob ? state.imgBlob : null;
        if (localImageFileObj && state.imgName) localImageFileObj.name = state.imgName;
        localDocFileObj = state.fileBlob instanceof Blob ? state.fileBlob : null;
        if (localDocFileObj && state.fileName) localDocFileObj.name = state.fileName;

        const imgStat = document.getElementById('img-status');
        const fileStat = document.getElementById('file-status');
        if (imgStat) imgStat.innerText = localImageFileObj ? t(`Siap: ${state.imgName || 'gambar'} (${formatFileSizeMB(localImageFileObj.size)})`, `Ready: ${state.imgName || 'image'} (${formatFileSizeMB(localImageFileObj.size)})`) : '';
        if (fileStat) fileStat.innerText = localDocFileObj ? t(`Siap: ${state.fileName || 'file'} (${formatFileSizeMB(localDocFileObj.size)})`, `Ready: ${state.fileName || 'file'} (${formatFileSizeMB(localDocFileObj.size)})`) : '';

        ['img-retry-btn', 'img-repick-btn', 'file-retry-btn', 'file-repick-btn', 'file-use-url-btn'].forEach(bid => {
            document.getElementById(bid)?.classList.add('hidden');
        });

        window.syncAddMediaFieldDisplay('img');
        window.syncAddMediaFieldDisplay('file');
        window.applyTranslation();
    } finally {
        bulkHydratingForm = false;
    }
}

function syncActiveOpenBulkDraftFromDOM(changedField = '') {
    if (sharedFormMode !== 'bulk' || !activeBulkOpenId) return;
    const d = bulkDrafts.find(x => x.id === activeBulkOpenId);
    if (!d) return;
    const snap = readCurrentSharedFormFields();
    Object.assign(d, {
        category: snap.category,
        title: snap.title,
        serverName: snap.serverName,
        serverShortDesc: snap.serverShortDesc,
        country: snap.country,
        serverIp: snap.serverIp,
        serverPort: snap.serverPort,
        version: snap.version,
        desc: snap.desc,
        imgUrl: snap.imgUrl,
        imgBlob: snap.imgBlob,
        imgName: snap.imgName,
        fileUrl: snap.fileUrl,
        fileBlob: snap.fileBlob,
        fileName: snap.fileName,
        fileExt: snap.fileExt,
        updatedAt: Date.now()
    });
    if (changedField === 'category') d.manualOverrides = { ...(d.manualOverrides || {}), category: true };
    if (changedField === 'version') d.manualOverrides = { ...(d.manualOverrides || {}), version: true };
    if (changedField === 'img') {
        revokeBulkThumbUrl(d.id);
        if (d.imgBlob instanceof Blob) {
            makeSmallThumbDataUrl(d.imgBlob).then(thumbUrl => {
                if (thumbUrl && d.imgBlob) {
                    d.imgThumbDataUrl = thumbUrl;
                    patchBulkAccordionHeader(d.id);
                    scheduleBulkDraftIDBSave();
                }
            });
        } else {
            d.imgThumbDataUrl = '';
        }
    }
    const ev = evaluateBulkFormStatus(d);
    if (ev.ready) d.incompleteHighlight = false;
    if (d.pubStatus === 'failed') {
        d.pubStatus = 'idle';
        d.pubError = '';
    }
}

function onSharedUploadFormMutated(changedField = 'text') {
    if (bulkHydratingForm || sharedFormMode !== 'bulk') return;
    syncActiveOpenBulkDraftFromDOM(changedField);
    if (activeBulkOpenId) patchBulkAccordionHeader(activeBulkOpenId);
    updateBulkStickyBarAndFab();
    updateBulkDraftMetaUI();
    scheduleBulkDraftIDBSave();
}

function mountSharedUploadFormToSingle() {
    const sharedEl = document.getElementById('shared-upload-form-fields');
    const singleHost = document.getElementById('screen-add-form-host');
    if (!sharedEl || !singleHost) return;
    if (sharedFormMode === 'bulk') {
        syncActiveOpenBulkDraftFromDOM();
        saveAllBulkDraftsToIDBNow();
    }
    sharedFormMode = 'single';
    document.getElementById('shared-form-bulk-owner-row')?.classList.add('hidden');
    if (sharedEl.parentElement !== singleHost) {
        singleHost.appendChild(sharedEl);
    }
    if (singleUploadStateBackup) {
        hydrateSharedFormFields(singleUploadStateBackup, false);
        singleUploadStateBackup = null;
    }
}

function mountSharedUploadFormIntoBulkBody(draftId) {
    const sharedEl = document.getElementById('shared-upload-form-fields');
    const targetBody = document.getElementById(`bulk-acc-body-${draftId}`);
    const draft = bulkDrafts.find(d => d.id === draftId);
    if (!sharedEl || !targetBody || !draft) return;

    if (sharedFormMode === 'single') {
        singleUploadStateBackup = readCurrentSharedFormFields();
    }
    sharedFormMode = 'bulk';
    targetBody.appendChild(sharedEl);
    hydrateSharedFormFields(draft, true);
}

function unmountBulkUploadUI() {
    document.getElementById('bulk-sticky-action-bar')?.classList.add('hidden');
    document.getElementById('bulk-fab-add-btn')?.classList.add('hidden');
    if (sharedFormMode === 'bulk') {
        mountSharedUploadFormToSingle();
    }
    revokeAllBulkThumbUrls();
}

// --- INISIALISASI TAB UPLOAD MASSAL ---
async function initBulkUploadTab() {
    if (!isAdmin || !adminModeActive) return;
    if (!bulkApplyDefaults.ownerUid && currentUser) {
        bulkApplyDefaults.ownerUid = currentUser.uid;
        bulkApplyDefaults.ownerName = currentUsername || 'Admin';
    }
    syncBulkApplyAllLabels();

    if (!bulkIdbRestored) {
        bulkIdbRestored = true;
        const restored = await loadBulkDraftsFromIDB();
        if (restored.length > 0) {
            bulkDrafts = restored;
            activeBulkOpenId = bulkDrafts[0].id;
            window.showToast(t(`Memulihkan ${restored.length} draf tersimpan.`, `Restored ${restored.length} saved drafts.`), 'info');
        }
    }

    if (bulkDrafts.length === 0) {
        const first = createEmptyBulkFormDraft();
        bulkDrafts.push(first);
        activeBulkOpenId = first.id;
    } else if (!activeBulkOpenId || !bulkDrafts.some(d => d.id === activeBulkOpenId)) {
        activeBulkOpenId = bulkDrafts[0].id;
    }

    renderBulkAccordionList();
    updateBulkStickyBarAndFab();
    updateBulkDraftMetaUI();
}

// --- BILAH "TERAPKAN KE SEMUA" (OPSIONAL, DAPAT DILIPAT) ---
window.toggleBulkApplyAllBar = () => {
    const card = document.getElementById('bulk-apply-all-card');
    const btn = document.getElementById('bulk-apply-all-toggle');
    if (!card) return;
    const isOpen = card.classList.toggle('is-open');
    if (btn) btn.setAttribute('aria-expanded', String(isOpen));
};

function syncBulkApplyAllLabels() {
    const cEl = document.getElementById('bulk-apply-cat-text');
    const vEl = document.getElementById('bulk-apply-ver-text');
    const oEl = document.getElementById('bulk-apply-owner-text');
    if (cEl) cEl.textContent = `${t('Kategori', 'Category')}: ${bulkApplyDefaults.category}`;
    if (vEl) vEl.textContent = `${t('Versi', 'Version')}: ${bulkApplyDefaults.version}`;
    if (oEl) oEl.textContent = `${t('Atas nama', 'On behalf')}: @${bulkApplyDefaults.ownerName || 'Admin'}`;
}

window.openBulkApplyAllSheet = (field, triggerEl) => {
    const opts = document.getElementById('sheet-options');
    if (!opts) return;
    if (field === 'category') {
        opts.innerHTML = categoryOptions.map(c =>
            `<button type="button" class="sheet-option ${c === bulkApplyDefaults.category ? 'selected' : ''}" onclick="window.setBulkApplyDefault('category','${c}')">${catIcons[c]} <span>${c}</span></button>`
        ).join('');
        openGenericBottomSheet(t('Pilih Kategori Bawaan', 'Select Default Category'), triggerEl);
    } else if (field === 'version') {
        opts.innerHTML = versionOptions.map(v =>
            `<button type="button" class="sheet-option ${v === bulkApplyDefaults.version ? 'selected' : ''}" onclick="window.setBulkApplyDefault('version','${v}')"><span>${v}</span></button>`
        ).join('');
        openGenericBottomSheet(t('Pilih Versi MCPE Bawaan', 'Select Default MCPE Version'), triggerEl);
    }
};

window.setBulkApplyDefault = (field, val) => {
    bulkApplyDefaults[field] = val;
    syncBulkApplyAllLabels();
    window.closeBottomSheet();
};

window.openBulkOwnerPickerSheet = (target, triggerEl) => {
    bulkOwnerPickerTarget = target === 'form' ? 'form' : 'apply_all';
    bulkOwnerSearchQuery = '';
    renderBulkOwnerPickerSheetOptions();
    openGenericBottomSheet(t('Terbitkan Atas Nama', 'Publish On Behalf Of'), triggerEl);
};

window.filterBulkOwnerPicker = (q) => {
    bulkOwnerSearchQuery = String(q || '').trim().toLowerCase();
    renderBulkOwnerPickerSheetOptions(true);
};

function renderBulkOwnerPickerSheetOptions(keepSearch = false) {
    const opts = document.getElementById('sheet-options');
    if (!opts) return;
    const allUsers = Object.entries(allProfilesMap || {})
        .filter(([uid, p]) => !uid.startsWith('_perm') && p && p.username)
        .map(([uid, p]) => ({ uid, username: String(p.username) }));

    if (currentUser && !allUsers.some(u => u.uid === currentUser.uid)) {
        allUsers.unshift({ uid: currentUser.uid, username: currentUsername || 'Admin' });
    }
    const filtered = bulkOwnerSearchQuery
        ? allUsers.filter(u => u.username.toLowerCase().includes(bulkOwnerSearchQuery) || u.uid.toLowerCase().includes(bulkOwnerSearchQuery))
        : allUsers;

    const listHtml = filtered.slice(0, 50).map(u => {
        const safeName = jsArg(u.username);
        const isSelf = currentUser && u.uid === currentUser.uid;
        return `<button type="button" class="sheet-option" onclick="window.selectBulkOwnerOption('${u.uid}','${safeName}')"><span>@${escapeHtml(u.username)}${isSelf ? ' (Admin)' : ''}</span></button>`;
    }).join('') || `<p style="text-align:center; color:var(--text-muted); font-size:12px; padding:12px;">${t('Pengguna tidak ditemukan.', 'No user found.')}</p>`;

    if (keepSearch) {
        const listBox = document.getElementById('bulk-owner-sheet-list');
        if (listBox) { listBox.innerHTML = listHtml; return; }
    }
    opts.innerHTML = `
      <div class="bulk-owner-search-wrap">
        <input type="text" class="input-field text-selectable" style="margin-bottom:0; padding:10px;" placeholder="${t('Cari username atau UID...', 'Search username or UID...')}" value="${escapeHtml(bulkOwnerSearchQuery)}" oninput="window.filterBulkOwnerPicker(this.value)">
      </div>
      <div id="bulk-owner-sheet-list" style="display:flex; flex-direction:column;">${listHtml}</div>`;
}

window.selectBulkOwnerOption = (uid, username) => {
    if (bulkOwnerPickerTarget === 'form' && activeBulkOpenId) {
        const d = bulkDrafts.find(x => x.id === activeBulkOpenId);
        if (d) {
            d.ownerUid = uid;
            d.ownerName = username;
            d.manualOverrides = { ...(d.manualOverrides || {}), owner: true };
            const btn = document.getElementById('shared-form-owner-btn');
            if (btn) btn.textContent = '@' + username;
            patchBulkAccordionHeader(d.id);
            scheduleBulkDraftIDBSave();
        }
    } else {
        bulkApplyDefaults.ownerUid = uid;
        bulkApplyDefaults.ownerName = username;
        syncBulkApplyAllLabels();
    }
    window.closeBottomSheet();
};

window.applyBulkDefaultsToForms = () => {
    if (bulkRunning) return;
    syncActiveOpenBulkDraftFromDOM();
    let updatedCount = 0;
    bulkDrafts.forEach(d => {
        let touched = false;
        if (!d.manualOverrides?.category) { d.category = bulkApplyDefaults.category; touched = true; }
        if (!d.manualOverrides?.version) { d.version = bulkApplyDefaults.version; touched = true; }
        if (!d.manualOverrides?.owner && bulkApplyDefaults.ownerUid) {
            d.ownerUid = bulkApplyDefaults.ownerUid;
            d.ownerName = bulkApplyDefaults.ownerName;
            touched = true;
        }
        if (touched) { d.updatedAt = Date.now(); updatedCount++; }
    });
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();
    scheduleBulkDraftIDBSave();
    window.showToast(t(`Diterapkan ke ${updatedCount} form yang belum diubah manual.`, `Applied to ${updatedCount} unmodified forms.`), 'success');
};

// --- RENDER ACCORDION RINGAN (HANYA 1 FORM TERBUKA YANG DIRENDER PENUH) ---
function buildBulkAccordionHeaderInnerHTML(d, idx) {
    const ev = evaluateBulkFormStatus(d);
    const isSrv = d.category === 'Server';
    const rawTitle = (isSrv ? d.serverName : d.title || '').trim();
    const displayTitle = rawTitle || t('Belum ada judul', 'Untitled');
    const thumbSrc = getBulkDraftHeaderThumbSrc(d);

    let statusChipHtml = '';
    if (d.pubStatus === 'waiting') {
        statusChipHtml = `<span class="bulk-acc-status-chip waiting">${t('Menunggu', 'Waiting')}</span>`;
    } else if (d.pubStatus === 'sending') {
        statusChipHtml = `<span class="bulk-acc-status-chip sending">${t('Mengirim...', 'Uploading...')}</span>`;
    } else if (d.pubStatus === 'success') {
        statusChipHtml = `<span class="bulk-acc-status-chip success">${t('Sukses', 'Done')}</span>`;
    } else if (d.pubStatus === 'failed') {
        statusChipHtml = `<span class="bulk-acc-status-chip failed">${t('Gagal', 'Failed')}</span>`;
    } else if (ev.state === 'empty') {
        statusChipHtml = `<span class="bulk-acc-status-chip empty">${t('Kosong', 'Empty')}</span>`;
    } else if (ev.state === 'incomplete') {
        statusChipHtml = `<span class="bulk-acc-status-chip incomplete">${t(`Belum Lengkap (${ev.missingCount})`, `Incomplete (${ev.missingCount})`)}</span>`;
    } else {
        statusChipHtml = `<span class="bulk-acc-status-chip ready">${t('Siap', 'Ready')}</span>`;
    }

    const errLineHtml = d.pubStatus === 'failed' && d.pubError
        ? `<div class="bulk-acc-err-line">${escapeHtml(d.pubError)}</div>`
        : (d.incompleteHighlight && ev.missing.length > 0
            ? `<div class="bulk-acc-err-line">${t('Kurang: ', 'Missing: ')}${escapeHtml(ev.missing.join(', '))}</div>`
            : '');

    return `
      <img src="${thumbSrc}" alt="" class="bulk-acc-thumb" loading="lazy" decoding="async" onerror="this.onerror=null; this.src=window.BROKEN_IMG_PLACEHOLDER">
      <div class="bulk-acc-info">
        <div class="bulk-acc-top-line">
          <span class="bulk-acc-num">Item ${idx + 1}</span>
          <span class="bulk-acc-title">${escapeHtml(displayTitle)}</span>
        </div>
        <div class="bulk-acc-meta-line">
          <span class="card-meta ${getCategoryBadgeClass(d.category)}" style="font-size:9.5px; padding:1px 6px; margin:0;">${escapeHtml(d.category)}</span>
          ${statusChipHtml}
          <span style="font-size:10px; color:var(--text-muted); font-weight:600;">@${escapeHtml(d.ownerName || 'Admin')}</span>
        </div>
        ${errLineHtml}
      </div>
      <button type="button" class="admin-kebab-btn" aria-label="Aksi Item ${idx + 1}" onclick="event.stopPropagation(); window.openBulkItemMenuSheet('${d.id}', this)" ${bulkRunning ? 'disabled' : ''}>
        ${KEBAB_ICON_SVG}
      </button>`;
}

function patchBulkAccordionHeader(draftId) {
    const idx = bulkDrafts.findIndex(d => d.id === draftId);
    if (idx === -1) return;
    const d = bulkDrafts[idx];
    const card = document.getElementById(`bulk-acc-card-${draftId}`);
    const header = document.getElementById(`bulk-acc-header-${draftId}`);
    if (header) header.innerHTML = buildBulkAccordionHeaderInnerHTML(d, idx);
    if (card) {
        card.classList.toggle('is-incomplete-error', !!d.incompleteHighlight);
        card.classList.toggle('is-uploading', d.pubStatus === 'sending');
        card.classList.toggle('is-failed', d.pubStatus === 'failed');
    }
}

function renderBulkAccordionList() {
    const listEl = document.getElementById('bulk-forms-accordion');
    if (!listEl) return;

    // Pindahkan dulu #shared-upload-form-fields ke host aman sebelum mengganti innerHTML agar tidak terhapus!
    const sharedEl = document.getElementById('shared-upload-form-fields');
    const singleHost = document.getElementById('screen-add-form-host');
    if (sharedEl && singleHost && listEl.contains(sharedEl)) {
        singleHost.appendChild(sharedEl);
    }

    listEl.innerHTML = bulkDrafts.map((d, idx) => {
        const isOpen = d.id === activeBulkOpenId;
        const cardCls = [
            'bulk-acc-card',
            isOpen ? 'is-open' : '',
            d.incompleteHighlight ? 'is-incomplete-error' : '',
            d.pubStatus === 'sending' ? 'is-uploading' : '',
            d.pubStatus === 'failed' ? 'is-failed' : ''
        ].filter(Boolean).join(' ');
        const lockCls = (bulkRunning && (d.pubStatus === 'sending' || d.pubStatus === 'waiting')) ? ' is-locked' : '';
        return `
        <div id="bulk-acc-card-${d.id}" class="${cardCls}">
          <div id="bulk-acc-header-${d.id}" class="bulk-acc-header" role="button" tabindex="0" aria-expanded="${isOpen}" onclick="window.toggleBulkAccordionItem('${d.id}')" onkeydown="if(event.key==='Enter'||event.key===' ')window.toggleBulkAccordionItem('${d.id}')">
            ${buildBulkAccordionHeaderInnerHTML(d, idx)}
          </div>
          ${isOpen ? `<div id="bulk-acc-body-${d.id}" class="bulk-acc-body${lockCls}"></div>` : ''}
        </div>`;
    }).join('');

    if (activeBulkOpenId && bulkDrafts.some(d => d.id === activeBulkOpenId)) {
        mountSharedUploadFormIntoBulkBody(activeBulkOpenId);
    }
}

window.toggleBulkAccordionItem = (draftId) => {
    if (bulkRunning) {
        const target = bulkDrafts.find(d => d.id === draftId);
        if (target && (target.pubStatus === 'sending' || target.pubStatus === 'waiting')) {
            window.showToast(t('Form yang sedang diunggah dikunci sementara.', 'Form being uploaded is temporarily locked.'), 'info');
            return;
        }
    }
    syncActiveOpenBulkDraftFromDOM();
    activeBulkOpenId = (activeBulkOpenId === draftId) ? null : draftId;
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();
    if (activeBulkOpenId) {
        requestAnimationFrame(() => {
            document.getElementById(`bulk-acc-card-${activeBulkOpenId}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
    }
};

// --- TAMBAH, DUPLIKAT, PINDAH, HAPUS FORM ---
window.addBulkFormItem = () => {
    if (bulkRunning) return;
    if (bulkDrafts.length >= BULK_MAX_FORMS) {
        window.showModalAlert(t(`Batas maksimal ${BULK_MAX_FORMS} form per sesi telah tercapai.`, `Maximum limit of ${BULK_MAX_FORMS} forms per session reached.`));
        return;
    }
    syncActiveOpenBulkDraftFromDOM();
    // Form sebelumnya yang sudah Siap otomatis diciutkan (dan hanya 1 terbuka -> form baru langsung terbuka & difokuskan)
    const next = createEmptyBulkFormDraft();
    bulkDrafts.push(next);
    activeBulkOpenId = next.id;
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();
    updateBulkDraftMetaUI();
    scheduleBulkDraftIDBSave();
    requestAnimationFrame(() => {
        const cardEl = document.getElementById(`bulk-acc-card-${next.id}`);
        if (cardEl) cardEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        const focusEl = next.category === 'Server'
            ? document.getElementById('add-server-name')
            : document.getElementById('add-title');
        if (focusEl) focusEl.focus({ preventScroll: true });
    });
};

window.openBulkItemMenuSheet = (draftId, triggerEl) => {
    if (bulkRunning) return;
    const idx = bulkDrafts.findIndex(d => d.id === draftId);
    if (idx === -1) return;
    const opts = document.getElementById('sheet-options');
    if (!opts) return;
    const canUp = idx > 0;
    const canDown = idx < bulkDrafts.length - 1;
    opts.innerHTML = `
      <button type="button" class="sheet-option" onclick="window.duplicateBulkFormItem('${draftId}')">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        <span>${t('Duplikat (Kategori, Versi & Atas Nama)', 'Duplicate (Category, Version & Owner)')}</span>
      </button>
      <button type="button" class="sheet-option" ${canUp ? '' : 'disabled style="opacity:0.45;"'} onclick="window.moveBulkFormItem('${draftId}', -1)">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="18 15 12 9 6 15"/></svg>
        <span>${t('Pindah Naik', 'Move Up')}</span>
      </button>
      <button type="button" class="sheet-option" ${canDown ? '' : 'disabled style="opacity:0.45;"'} onclick="window.moveBulkFormItem('${draftId}', 1)">
        <svg class="icon icon-sm" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
        <span>${t('Pindah Turun', 'Move Down')}</span>
      </button>
      <button type="button" class="sheet-option" style="color:var(--danger);" onclick="window.confirmDeleteBulkFormItem('${draftId}')">
        <svg class="icon icon-sm" viewBox="0 0 24 24" stroke="var(--danger)"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        <span>${t('Hapus Item', 'Delete Item')}</span>
      </button>`;
    openGenericBottomSheet(`Item ${idx + 1}`, triggerEl);
};

window.duplicateBulkFormItem = (draftId) => {
    window.closeBottomSheet();
    if (bulkRunning) return;
    if (bulkDrafts.length >= BULK_MAX_FORMS) {
        window.showModalAlert(t(`Batas maksimal ${BULK_MAX_FORMS} form per sesi telah tercapai.`, `Maximum limit of ${BULK_MAX_FORMS} forms per session reached.`));
        return;
    }
    syncActiveOpenBulkDraftFromDOM();
    const idx = bulkDrafts.findIndex(d => d.id === draftId);
    if (idx === -1) return;
    const src = bulkDrafts[idx];
    const clone = createEmptyBulkFormDraft({
        category: src.category,
        version: src.version,
        ownerUid: src.ownerUid,
        ownerName: src.ownerName,
        country: src.country,
        manualOverrides: { ...(src.manualOverrides || {}) }
    });
    bulkDrafts.splice(idx + 1, 0, clone);
    activeBulkOpenId = clone.id;
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();
    scheduleBulkDraftIDBSave();
};

window.moveBulkFormItem = (draftId, delta) => {
    window.closeBottomSheet();
    if (bulkRunning) return;
    syncActiveOpenBulkDraftFromDOM();
    const idx = bulkDrafts.findIndex(d => d.id === draftId);
    const nextIdx = idx + delta;
    if (idx === -1 || nextIdx < 0 || nextIdx >= bulkDrafts.length) return;
    const [moved] = bulkDrafts.splice(idx, 1);
    bulkDrafts.splice(nextIdx, 0, moved);
    renderBulkAccordionList();
    scheduleBulkDraftIDBSave();
};

window.confirmDeleteBulkFormItem = (draftId) => {
    window.closeBottomSheet();
    const idx = bulkDrafts.findIndex(d => d.id === draftId);
    if (idx === -1) return;
    window.showModalConfirm(t(`Hapus form Item ${idx + 1} dari draf?`, `Delete form Item ${idx + 1} from drafts?`), async () => {
        syncActiveOpenBulkDraftFromDOM();
        revokeBulkThumbUrl(draftId);
        bulkDrafts = bulkDrafts.filter(d => d.id !== draftId);
        await deleteSingleBulkDraftFromIDB(draftId);
        if (bulkDrafts.length === 0) {
            const fresh = createEmptyBulkFormDraft();
            bulkDrafts.push(fresh);
            activeBulkOpenId = fresh.id;
        } else if (activeBulkOpenId === draftId) {
            activeBulkOpenId = bulkDrafts[Math.max(0, idx - 1)].id;
        }
        renderBulkAccordionList();
        updateBulkStickyBarAndFab();
        updateBulkDraftMetaUI();
        scheduleBulkDraftIDBSave();
    });
};

window.confirmClearAllBulkDrafts = () => {
    if (bulkRunning) return;
    window.showModalConfirm(t('Hapus semua draf upload massal yang tersimpan di perangkat ini?', 'Delete all bulk upload drafts saved on this device?'), async () => {
        revokeAllBulkThumbUrls();
        await clearAllBulkDraftsFromIDB();
        const fresh = createEmptyBulkFormDraft();
        bulkDrafts = [fresh];
        activeBulkOpenId = fresh.id;
        bulkLastSavedAt = 0;
        renderBulkAccordionList();
        updateBulkStickyBarAndFab();
        updateBulkDraftMetaUI();
        window.showToast(t('Semua draf berhasil dihapus.', 'All drafts cleared.'), 'success');
    });
};

// --- STICKY ACTION BAR & FLOATING "+" BUTTON ---
function updateBulkStickyBarAndFab() {
    const isVisibleBulk = activeScreenId === 'screen-admin' && activeAdminTab === 'konten' && activeAdminContentSubTab === 'bulk';
    const stickyBar = document.getElementById('bulk-sticky-action-bar');
    const fab = document.getElementById('bulk-fab-add-btn');
    const sumEl = document.getElementById('bulk-sticky-summary');
    const pubBtn = document.getElementById('btn-bulk-publish-all');

    if (stickyBar) stickyBar.classList.toggle('hidden', !isVisibleBulk);
    if (fab) fab.classList.toggle('hidden', !isVisibleBulk || bulkRunning || bulkDrafts.length < 3 || bulkDrafts.length >= BULK_MAX_FORMS);

    let readyN = 0;
    let incompleteN = 0;
    bulkDrafts.forEach(d => {
        const ev = evaluateBulkFormStatus(d);
        if (ev.ready) readyN++;
        else incompleteN++;
    });

    if (sumEl) {
        sumEl.textContent = t(`${readyN} siap, ${incompleteN} belum lengkap`, `${readyN} ready, ${incompleteN} incomplete`);
    }
    if (pubBtn) {
        pubBtn.disabled = bulkRunning || readyN === 0;
    }
}

window.setBulkPublishTarget = (target) => {
    bulkPublishTarget = target === 'pending' ? 'pending' : 'approved';
    document.getElementById('bulk-status-approved')?.classList.toggle('active', bulkPublishTarget === 'approved');
    document.getElementById('bulk-status-pending')?.classList.toggle('active', bulkPublishTarget === 'pending');
};

// --- KONFIRMASI & ANTREAN UPLOAD MASSAL ---
window.requestBulkPublishAll = () => {
    if (!isAdmin || !adminModeActive || bulkRunning) return;
    syncActiveOpenBulkDraftFromDOM();

    const readyItems = [];
    const incompleteItems = [];
    bulkDrafts.forEach(d => {
        const ev = evaluateBulkFormStatus(d);
        if (ev.ready) {
            d.incompleteHighlight = false;
            readyItems.push(d);
        } else {
            incompleteItems.push(d);
        }
    });

    if (readyItems.length === 0) {
        window.showToast(t('Minimal 1 form harus siap sebelum diterbitkan.', 'At least 1 form must be ready before publishing.'), 'error');
        return;
    }

    if (incompleteItems.length > 0) {
        incompleteItems.forEach(d => { d.incompleteHighlight = true; });
        const firstBad = incompleteItems[0];
        activeBulkOpenId = firstBad.id;
        renderBulkAccordionList();
        requestAnimationFrame(() => {
            document.getElementById(`bulk-acc-card-${firstBad.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
        const msgEl = document.getElementById('dialog-bulk-incomplete-msg');
        if (msgEl) {
            msgEl.textContent = t(
                `Terdapat ${readyItems.length} item siap dan ${incompleteItems.length} form yang masih belum lengkap. Lanjutkan menerbitkan item yang siap saja, atau perbaiki dulu?`,
                `There are ${readyItems.length} ready items and ${incompleteItems.length} incomplete forms. Continue publishing only the ready items, or fix them first?`
            );
        }
        window.openDialog('dialog-bulk-incomplete');
        return;
    }

    window.showModalConfirm(
        t(`Terbitkan ${readyItems.length} item sekarang?`, `Publish ${readyItems.length} items now?`),
        () => runBulkMultiFormQueue(readyItems)
    );
};

window.confirmBulkPublishReadyOnly = () => {
    window.closeDialog('dialog-bulk-incomplete');
    const readyItems = bulkDrafts.filter(d => evaluateBulkFormStatus(d).ready);
    if (readyItems.length === 0) return;
    window.showModalConfirm(
        t(`Terbitkan ${readyItems.length} item yang siap sekarang?`, `Publish ${readyItems.length} ready items now?`),
        () => runBulkMultiFormQueue(readyItems)
    );
};

window.toggleBulkPause = () => {
    bulkPaused = !bulkPaused;
    const btn = document.getElementById('btn-bulk-pause');
    if (btn) btn.textContent = bulkPaused ? t('Lanjut', 'Resume') : t('Jeda', 'Pause');
};

window.cancelBulkPublish = () => {
    bulkCancelled = true;
    bulkPaused = false;
    if (bulkActiveAbortCtrl) {
        try { bulkActiveAbortCtrl.abort(); } catch {}
    }
};

async function uploadSingleBulkFormDraft(d, batchId, targetNode, abortSignal) {
    const isSrv = d.category === 'Server';
    const ownerUid = d.ownerUid || currentUser.uid;
    const ownerName = d.ownerName || currentUsername || 'Admin';

    // 1. Proses Preview Image memakai alur upload yang sama dengan upload biasa (kompres 1280px q 0.8 + thumbnail 360px untuk daftar)
    let finalImgUrl = (d.imgUrl || '').trim();
    let heavyFullImgData = null;
    if (d.imgBlob instanceof Blob) {
        finalImgUrl = await uploadBinaryToFirebaseStorage(
            d.imgBlob,
            'previews',
            d.imgName || 'preview.jpg',
            null,
            abortSignal
        );
        if (typeof finalImgUrl === 'string' && finalImgUrl.startsWith('data:image/') && finalImgUrl.length > 45000 && d.imgBlob.type !== 'image/gif') {
            heavyFullImgData = finalImgUrl;
            const thumbBlob = await compressImageForFreeTier(d.imgBlob, 360, 0.68);
            finalImgUrl = await blobToDataUrlAsync(thumbBlob);
        }
    }

    // 2. Proses File Download (jika non-Server) memakai alur upload yang sama (retry otomatis 3x, baca dari memori Blob)
    let finalFileUrl = isSrv ? '#' : (d.fileUrl || '').trim();
    if (!isSrv && d.fileBlob instanceof Blob) {
        finalFileUrl = await uploadBinaryToFirebaseStorage(
            d.fileBlob,
            'items',
            d.fileName || 'item.bin',
            null,
            abortSignal
        );
    }

    if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const cleanTitle = sanitizePlainText(isSrv ? d.serverName : d.title, 120);
    const cleanDesc = sanitizePlainText(d.desc, 1500);
    const newRef = push(ref(db, targetNode));
    const itemId = newRef.key;

    const itemData = {
        title: cleanTitle,
        category: d.category,
        version: d.version || '0.15.10',
        desc_id: cleanDesc,
        url_img: finalImgUrl,
        url_file: finalFileUrl,
        uid: ownerUid,
        username: ownerName,
        createdAt: serverTimestamp(),
        status: bulkPublishTarget === 'pending' ? 'pending' : 'approved',
        batchId: batchId,
        createdByAdmin: true,
        linkStatus: 'active',
        linkFailCount: 0,
        stars: 0,
        downloadCount: 0
    };

    if (isSrv) {
        itemData.server_ip = (d.serverIp || '').trim();
        itemData.server_port = String(d.serverPort || '19132').trim();
        itemData.country = flagIcons[d.country] ? d.country : 'Indonesia';
        const shortDesc = sanitizePlainText(d.serverShortDesc || '', 100);
        if (shortDesc) itemData.desc_short = shortDesc;
    } else {
        const info = extractFileInfoFromUrlOrName(d.fileName || finalFileUrl);
        const ext = normalizeFileExt(d.fileExt) || info.fileExt || 'zip';
        itemData.fileExt = ext;
        itemData.fileName = (d.fileName || info.fileName || `${cleanTitle.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)}.${ext}`).slice(0, 140);
    }

    const writePatch = {};
    const hasInlineFile = !isSrv && typeof itemData.url_file === 'string' && itemData.url_file.startsWith('data:');
    if (hasInlineFile || heavyFullImgData) {
        const filesNode = {
            uid: ownerUid,
            fileName: itemData.fileName || '',
            fileExt: itemData.fileExt || '',
            updatedAt: Date.now()
        };
        if (hasInlineFile) {
            filesNode.fileData = itemData.url_file;
            itemData.url_file = `file://items_files/${itemId}`;
        }
        if (heavyFullImgData) {
            filesNode.imgData = heavyFullImgData;
            itemData.hasFullImg = true;
        }
        writePatch[`items_files/${itemId}`] = filesNode;
    }
    writePatch[`${targetNode}/${itemId}`] = itemData;

    await adminWrite(`Upload Massal (${cleanTitle})`, writePatch);
    return { itemId, ownerUid };
}

async function runBulkMultiFormQueue(targets) {
    if (!isAdmin || !adminModeActive || !currentUser || bulkRunning || targets.length === 0) return;
    bulkRunning = true;
    bulkPaused = false;
    bulkCancelled = false;

    const batchId = `bulk_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;
    const targetNode = bulkPublishTarget === 'pending' ? 'items_pending' : 'items_public';

    targets.forEach(d => { d.pubStatus = 'waiting'; d.pubError = ''; });
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();

    const progPanel = document.getElementById('bulk-progress-panel');
    const progTxt = document.getElementById('bulk-progress-text');
    const progPct = document.getElementById('bulk-progress-pct');
    const progFill = document.getElementById('bulk-progress-fill');
    const pauseBtn = document.getElementById('btn-bulk-pause');
    const cancelBtn = document.getElementById('btn-bulk-cancel');
    const retryBtn = document.getElementById('btn-bulk-retry-failed');

    if (progPanel) progPanel.classList.remove('hidden');
    if (pauseBtn) { pauseBtn.classList.remove('hidden'); pauseBtn.textContent = t('Jeda', 'Pause'); }
    if (cancelBtn) cancelBtn.classList.remove('hidden');
    if (retryBtn) retryBtn.classList.add('hidden');

    const total = targets.length;
    const succeededDraftIds = [];
    const createdItemIds = [];
    const uploaderSuccessCounts = {};
    let processed = 0;
    let failedCount = 0;

    for (const d of targets) {
        while (bulkPaused && !bulkCancelled) {
            await new Promise(r => setTimeout(r, 200));
        }
        if (bulkCancelled) {
            d.pubStatus = 'idle';
            patchBulkAccordionHeader(d.id);
            continue;
        }

        d.pubStatus = 'sending';
        d.pubError = '';
        patchBulkAccordionHeader(d.id);
        if (progTxt) progTxt.textContent = t(`Mengunggah ${processed + 1} dari ${total}...`, `Uploading ${processed + 1} of ${total}...`);

        bulkActiveAbortCtrl = new AbortController();
        try {
            const res = await uploadSingleBulkFormDraft(d, batchId, targetNode, bulkActiveAbortCtrl.signal);
            d.pubStatus = 'success';
            createdItemIds.push(res.itemId);
            succeededDraftIds.push(d.id);
            uploaderSuccessCounts[res.ownerUid] = (uploaderSuccessCounts[res.ownerUid] || 0) + 1;
            patchBulkAccordionHeader(d.id);
            // Hapus langsung dari draf IndexedDB agar keberhasilan parsial terjaga
            await deleteSingleBulkDraftFromIDB(d.id);
            revokeBulkThumbUrl(d.id);
        } catch (err) {
            failedCount++;
            d.pubStatus = 'failed';
            d.pubError = getFriendlyUploadError(err);
            patchBulkAccordionHeader(d.id);
        } finally {
            bulkActiveAbortCtrl = null;
        }

        processed++;
        const pct = Math.round((processed / total) * 100);
        if (progPct) progPct.textContent = `${pct}%`;
        if (progFill) progFill.style.width = `${pct}%`;
        await new Promise(r => setTimeout(r, 180));
    }

    // Update approvedCount & itemCount uploader tujuan bila status Langsung publik
    if (bulkPublishTarget === 'approved' && Object.keys(uploaderSuccessCounts).length > 0) {
        const profPatch = {};
        for (const [uid, inc] of Object.entries(uploaderSuccessCounts)) {
            try {
                const pSnap = await get(ref(db, `profiles/${uid}`));
                if (pSnap.exists()) {
                    const pv = pSnap.val() || {};
                    profPatch[`profiles/${uid}/approvedCount`] = (Number(pv.approvedCount) || 0) + inc;
                    profPatch[`profiles/${uid}/itemCount`] = (Number(pv.itemCount) || 0) + inc;
                }
            } catch {}
        }
        if (Object.keys(profPatch).length > 0) {
            await adminWrite('Update approvedCount Upload Massal', profPatch).catch(() => {});
        }
    }

    // Catat 1 entri auditLogs per batch
    if (createdItemIds.length > 0) {
        const logKey = push(ref(db, 'auditLogs')).key;
        await adminWrite('Catat Audit Batch Upload Massal', {
            [`auditLogs/${logKey}`]: {
                adminUid: currentUser.uid,
                adminName: currentUsername || 'Admin',
                targetUid: bulkApplyDefaults.ownerUid || currentUser.uid,
                action: 'bulk_upload',
                batchId,
                targetNode,
                successCount: createdItemIds.length,
                failedCount,
                itemIds: createdItemIds,
                uploaderCounts: uploaderSuccessCounts,
                rolledBack: false,
                details: `${createdItemIds.length} sukses, ${failedCount} gagal (${targetNode})`,
                at: serverTimestamp()
            }
        }).catch(() => {});
    }

    // Hapus form yang sukses dari daftar draf aktif; form yang gagal tetap ada sebagai draf!
    if (succeededDraftIds.length > 0) {
        const doneSet = new Set(succeededDraftIds);
        bulkDrafts = bulkDrafts.filter(d => !doneSet.has(d.id));
    }
    if (bulkDrafts.length === 0) {
        const fresh = createEmptyBulkFormDraft();
        bulkDrafts = [fresh];
        activeBulkOpenId = fresh.id;
    } else if (!bulkDrafts.some(d => d.id === activeBulkOpenId)) {
        activeBulkOpenId = bulkDrafts[0].id;
    }

    bulkRunning = false;
    if (pauseBtn) pauseBtn.classList.add('hidden');
    if (cancelBtn) cancelBtn.classList.add('hidden');

    const remainingFailed = bulkDrafts.filter(d => d.pubStatus === 'failed');
    if (retryBtn) retryBtn.classList.toggle('hidden', remainingFailed.length === 0);
    if (progPanel && remainingFailed.length === 0) {
        setTimeout(() => { if (!bulkRunning) progPanel.classList.add('hidden'); }, 1500);
    }

    await saveAllBulkDraftsToIDBNow();
    renderBulkAccordionList();
    updateBulkStickyBarAndFab();

    window.showToast(
        bulkCancelled
            ? t(`Upload massal dihentikan (${createdItemIds.length} sukses disimpan).`, `Bulk upload stopped (${createdItemIds.length} published).`)
            : t(`Selesai: ${createdItemIds.length} sukses, ${remainingFailed.length} gagal.`, `Done: ${createdItemIds.length} succeeded, ${remainingFailed.length} failed.`),
        remainingFailed.length > 0 ? 'error' : 'success'
    );
}

window.retryBulkFailed = () => {
    const failed = bulkDrafts.filter(d => d.pubStatus === 'failed' && evaluateBulkFormStatus(d).ready);
    if (failed.length === 0) {
        window.showToast(t('Tidak ada item gagal yang siap dicoba ulang.', 'No failed ready items to retry.'), 'info');
        return;
    }
    runBulkMultiFormQueue(failed);
};

// --- RIWAYAT UPLOAD MASSAL & BATALKAN BATCH (ROLLBACK) ---
window.loadBulkUploadHistory = async () => {
    if (!isAdmin || !adminModeActive) return;
    const cont = document.getElementById('admin-bulk-history-list');
    if (!cont) return;
    cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:12.5px; padding:12px;">${t('Memuat riwayat batch...', 'Loading batch history...')}</p>`;
    try {
        const snap = await get(query(ref(db, 'auditLogs'), orderByChild('action'), equalTo('bulk_upload')));
        const batches = [];
        if (snap.exists()) {
            snap.forEach(c => {
                const v = c.val();
                if (v && v.batchId) batches.push({ logId: c.key, ...v });
            });
        }
        batches.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
        if (batches.length === 0) {
            cont.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:12.5px; padding:14px;">${t('Belum ada riwayat upload massal.', 'No bulk upload history yet.')}</p>`;
            return;
        }
        cont.innerHTML = batches.map(b => {
            const count = Array.isArray(b.itemIds) ? b.itemIds.length : (Number(b.successCount) || 0);
            const isRolled = !!b.rolledBack;
            const actionBtn = isRolled
                ? `<span class="card-meta" style="margin:0;">${t('Dibatalkan', 'Rolled back')}</span>`
                : `<button type="button" class="btn btn-danger" style="width:auto; padding:6px 10px; font-size:11px; min-height:36px;" onclick="window.rollbackBulkBatch('${b.logId}', '${jsArg(b.batchId)}')">${t('Batalkan Batch', 'Rollback Batch')}</button>`;
            return `<div class="admin-user-row">
                <div class="admin-user-row-info">
                    <div class="admin-user-row-top">
                        <span class="admin-user-name">${escapeHtml(b.batchId)}</span>
                    </div>
                    <div class="admin-user-row-meta">
                        <span>${escapeHtml(b.details || `${count} item`)}</span>
                        <span>${t('Oleh: ', 'By: ')}${escapeHtml(b.adminName || 'Admin')}</span>
                        <span>${formatDate(b.at)}</span>
                    </div>
                </div>
                ${actionBtn}
            </div>`;
        }).join('');
    } catch {
        cont.innerHTML = `<p style="text-align:center; color:var(--danger); font-size:12px;">${t('Gagal memuat riwayat batch.', 'Failed loading batch history.')}</p>`;
    }
};

window.rollbackBulkBatch = (logId, batchId) => {
    if (!isAdmin || !adminModeActive) return;
    window.showModalConfirm(
        t(`Batalkan dan hapus semua item dalam batch "${batchId}" serta koreksi approvedCount?`, `Rollback and delete all items in batch "${batchId}" and correct approvedCount?`),
        async () => {
            TopLoader.start();
            try {
                const logSnap = await get(ref(db, `auditLogs/${logId}`));
                if (!logSnap.exists()) return;
                const b = logSnap.val();
                if (b.rolledBack) {
                    window.showToast(t('Batch ini sudah pernah dibatalkan.', 'Batch was already rolled back.'), 'info');
                    return;
                }
                const node = b.targetNode === 'items_pending' ? 'items_pending' : 'items_public';
                const ids = Array.isArray(b.itemIds) ? b.itemIds : [];
                const delPatch = {};
                const nowDel = Date.now();
                const expDel = nowDel + 30 * 86400000;
                for (const iid of ids) {
                    try {
                        const iSnap = await get(ref(db, `${node}/${iid}`));
                        if (iSnap.exists()) {
                            delPatch[`trash/items/${iid}`] = {
                                origNode: node,
                                origId: iid,
                                reason: `bulk_rollback:${batchId}`,
                                deletedByUid: currentUser.uid,
                                deletedByName: currentUsername || 'Admin',
                                deletedAt: nowDel,
                                expiresAt: expDel,
                                data: iSnap.val()
                            };
                        }
                    } catch {}
                    delPatch[`${node}/${iid}`] = null;
                }
                delPatch[`auditLogs/${logId}/rolledBack`] = true;

                if (node === 'items_public' && b.uploaderCounts && typeof b.uploaderCounts === 'object') {
                    for (const [uid, dec] of Object.entries(b.uploaderCounts)) {
                        try {
                            const pSnap = await get(ref(db, `profiles/${uid}`));
                            if (pSnap.exists()) {
                                const pv = pSnap.val() || {};
                                delPatch[`profiles/${uid}/approvedCount`] = Math.max(0, (Number(pv.approvedCount) || 0) - (Number(dec) || 0));
                                delPatch[`profiles/${uid}/itemCount`] = Math.max(0, (Number(pv.itemCount) || 0) - (Number(dec) || 0));
                            }
                        } catch {}
                    }
                }

                await adminWrite(`Batalkan Batch ${batchId}`, delPatch);
                await writeAuditLog('bulk_rollback', batchId, `Hapus ${ids.length} item dari ${node}`);
                window.showToast(t(`Batch ${batchId} berhasil dibatalkan (${ids.length} item dihapus).`, `Batch ${batchId} rolled back (${ids.length} items removed).`), 'success');
                window.loadBulkUploadHistory();
            } catch (err) {
                window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal membatalkan batch.', 'Failed to rollback batch.'));
            } finally {
                TopLoader.done();
            }
        }
    );
};


// ==========================================================
// V42 PRIORITY SUITE:
// 1. DIAGNOSA DATA ITEM (BACA-SAJA)
// 2. EKSPOR CADANGAN DATA JSON + SAMPAH (SOFT DELETE 30 HARI)
// 3. PERBAIKI OTOMATIS DATA LAMA (DRY-RUN & UPDATE() PER-FIELD)
// 4. PENGUMUMAN BERANDA OPSIONAL (config/announcement)
// ==========================================================
let hasExportedBackupThisSession = false;
let lastDiagnosticsPlainText = '';
let homeAnnouncementConfig = { text: '', expiresAt: 0 };

// --- PENGUMUMAN BERANDA OPSIONAL ---
function getAnnouncementDismissKey(cfg) {
    return `stecy_ann_dismissed_${String(cfg?.text || '').slice(0, 40)}_${Number(cfg?.expiresAt) || 0}`;
}

function syncHomeAnnouncementUI() {
    const strip = document.getElementById('home-announcement-strip');
    const txtEl = document.getElementById('home-announcement-text');
    const inpText = document.getElementById('admin-announcement-text');
    const inpExp = document.getElementById('admin-announcement-expire');

    if (inpText && document.activeElement !== inpText) inpText.value = homeAnnouncementConfig.text || '';
    if (inpExp && document.activeElement !== inpExp) {
        if (homeAnnouncementConfig.expiresAt && Number(homeAnnouncementConfig.expiresAt) > 0) {
            const d = new Date(Number(homeAnnouncementConfig.expiresAt));
            if (!isNaN(d.getTime())) inpExp.value = d.toISOString().slice(0, 10);
        } else {
            inpExp.value = '';
        }
    }

    if (!strip || !txtEl) return;
    const msg = String(homeAnnouncementConfig.text || '').trim();
    const exp = Number(homeAnnouncementConfig.expiresAt) || 0;
    const expired = exp > 0 && Date.now() > exp;
    let dismissed = false;
    try { dismissed = localStorage.getItem(getAnnouncementDismissKey(homeAnnouncementConfig)) === '1'; } catch {}

    if (!msg || expired || dismissed) {
        strip.classList.add('hidden');
        return;
    }
    txtEl.textContent = msg;
    strip.classList.remove('hidden');
}

window.dismissHomeAnnouncement = () => {
    try { localStorage.setItem(getAnnouncementDismissKey(homeAnnouncementConfig), '1'); } catch {}
    document.getElementById('home-announcement-strip')?.classList.add('hidden');
};

window.saveHomeAnnouncementConfig = async () => {
    if (!isAdmin || !adminModeActive) return;
    const text = sanitizePlainText(document.getElementById('admin-announcement-text')?.value || '', 260);
    const expDateStr = (document.getElementById('admin-announcement-expire')?.value || '').trim();
    const expiresAt = expDateStr ? Date.parse(expDateStr + 'T23:59:59') : 0;
    const payload = text ? { text, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 } : null;
    const btn = document.getElementById('btn-save-announcement');
    setButtonLoading(btn, true, t('Menyimpan...', 'Saving...'));
    try {
        await adminWrite('Simpan Pengumuman Beranda', { 'config/announcement': payload });
        homeAnnouncementConfig = payload || { text: '', expiresAt: 0 };
        syncHomeAnnouncementUI();
        window.showToast(text ? t('Pengumuman Beranda disimpan.', 'Home announcement saved.') : t('Pengumuman dihapus.', 'Announcement cleared.'), 'success');
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal menyimpan pengumuman.', 'Failed saving announcement.'));
    } finally {
        setButtonLoading(btn, false);
    }
};

window.clearHomeAnnouncementConfig = () => {
    const tEl = document.getElementById('admin-announcement-text');
    const eEl = document.getElementById('admin-announcement-expire');
    if (tEl) tEl.value = '';
    if (eEl) eEl.value = '';
    window.saveHomeAnnouncementConfig();
};

// --- SOFT DELETE KE NODE trash/items/{id} (30 HARI) ---
async function moveItemToTrash(origNode, itemId, reason = 'manual_delete') {
    if (!isAdmin || !adminModeActive || !origNode || !itemId) {
        throw new Error('Akses khusus admin.');
    }
    const itemSnap = await get(ref(db, `${origNode}/${itemId}`));
    if (!itemSnap.exists()) {
        throw new Error(t('Item sudah tidak ada di database.', 'Item no longer exists in database.'));
    }
    const itemData = itemSnap.val();
    const nowMs = Date.now();
    const trashPatch = {
        [`trash/items/${itemId}`]: {
            origNode,
            origId: itemId,
            reason: String(reason || 'manual_delete').slice(0, 120),
            deletedByUid: currentUser?.uid || '',
            deletedByName: currentUsername || 'Admin',
            deletedAt: nowMs,
            expiresAt: nowMs + 30 * 86400000,
            data: itemData
        },
        [`${origNode}/${itemId}`]: null
    };
    await adminWrite(`Pindah ke Sampah (${origNode}/${itemId})`, trashPatch);
    if (origNode === 'items_public' && itemData && itemData.uid && itemData.uid !== 'deleted_user') {
        try {
            const pSnap = await get(ref(db, `profiles/${itemData.uid}`));
            if (pSnap.exists()) {
                const curApp = Math.max(0, (Number(pSnap.val().approvedCount) || 0) - 1);
                await adminWrite('Koreksi approvedCount (Sampah)', { [`profiles/${itemData.uid}/approvedCount`]: curApp });
            }
        } catch {}
    }
    dynamicItemsMap.delete(itemId);
    removeItemCardIncrementally(itemId);
    await writeAuditLog('move_to_trash', itemId, `${origNode}: ${itemData?.title || itemId} (${reason})`);
    return true;
}

window.loadAdminTrashList = async (showSpinner = false) => {
    if (!isAdmin || !adminModeActive) return;
    const listEl = document.getElementById('admin-trash-list');
    const countEl = document.getElementById('admin-trash-count');
    if (showSpinner) TopLoader.start();
    try {
        const snap = await get(ref(db, 'trash/items'));
        const rows = [];
        if (snap.exists()) {
            snap.forEach(c => {
                const v = c.val();
                if (v && typeof v === 'object') rows.push({ id: c.key, ...v });
            });
        }
        rows.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
        if (countEl) countEl.textContent = String(rows.length);
        if (!listEl) return;

        if (rows.length === 0) {
            listEl.innerHTML = `<p style="text-align:center; color:var(--text-muted); font-size:12.5px; padding:18px;">${t('Sampah kosong.', 'Trash is empty.')}</p>`;
            return;
        }

        const expiredRows = rows.filter(r => Number(r.expiresAt) > 0 && Date.now() > Number(r.expiresAt));
        let html = '';
        if (expiredRows.length > 0) {
            html += `<div class="diag-conclusion-box" style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
                <span>${t(`${expiredRows.length} item di Sampah telah melewati batas 30 hari.`, `${expiredRows.length} trashed items have passed 30 days.`)}</span>
                <button type="button" class="btn btn-danger" style="width:auto; min-height:34px; padding:5px 10px; font-size:11px;" onclick="window.purgeExpiredTrashItems()">${t('Hapus yang Kedaluwarsa', 'Purge Expired')}</button>
            </div>`;
        }

        rows.forEach(r => {
            const d = r.data || {};
            const daysLeft = Math.max(0, Math.ceil(((Number(r.expiresAt) || 0) - Date.now()) / 86400000));
            const title = d.title || '(Tanpa Judul)';
            const safeTitle = jsArg(title);
            html += `
            <div class="trash-item-card">
                <div style="font-weight:700; font-size:13.5px; color:var(--text-main);">${escapeHtml(title)}</div>
                <div class="trash-item-meta">
                    <span>Asal: <b>${escapeHtml(r.origNode || 'items_public')}</b></span>
                    <span>Kategori: <b>${escapeHtml(d.category || '-')}</b></span>
                    <span>Dihapus: ${escapeHtml(formatDate(r.deletedAt))}</span>
                    <span>Oleh: ${escapeHtml(r.deletedByName || 'Admin')}</span>
                    <span>Sisa: <b>${daysLeft} hari</b></span>
                </div>
                <div class="broken-link-actions">
                    <button type="button" class="btn btn-success" onclick="window.restoreTrashItem('${jsArg(r.id)}')">${t('Pulihkan', 'Restore')}</button>
                    <button type="button" class="btn btn-danger" onclick="window.deleteTrashItemPermanently('${jsArg(r.id)}', '${safeTitle}')">${t('Hapus Permanen', 'Delete Permanently')}</button>
                </div>
            </div>`;
        });
        listEl.innerHTML = html;
    } catch (err) {
        if (listEl) listEl.innerHTML = `<p style="text-align:center; color:var(--danger); font-size:12px;">${escapeHtml(err?.message || 'Gagal memuat Sampah.')}</p>`;
    } finally {
        if (showSpinner) TopLoader.done();
    }
};

window.restoreTrashItem = async (trashId) => {
    if (!isAdmin || !adminModeActive || !trashId) return;
    TopLoader.start();
    try {
        const snap = await get(ref(db, `trash/items/${trashId}`));
        if (!snap.exists()) {
            window.showToast(t('Item tidak ditemukan di Sampah.', 'Item not found in Trash.'), 'error');
            return;
        }
        const entry = snap.val();
        const destNode = entry.origNode === 'items_pending' ? 'items_pending' : 'items_public';
        const restoredData = entry.data || {};
        await adminWrite(`Pulihkan Item (${destNode}/${trashId})`, {
            [`${destNode}/${trashId}`]: restoredData,
            [`trash/items/${trashId}`]: null
        });
        if (destNode === 'items_public') {
            const norm = normalizeDynamicItem(trashId, restoredData);
            if (norm) upsertDynamicItemLive(norm, true);
            if (restoredData.uid && restoredData.uid !== 'deleted_user') {
                const pSnap = await get(ref(db, `profiles/${restoredData.uid}`));
                if (pSnap.exists()) {
                    await adminWrite('Pulihkan approvedCount', {
                        [`profiles/${restoredData.uid}/approvedCount`]: (Number(pSnap.val().approvedCount) || 0) + 1
                    }).catch(() => {});
                }
            }
        }
        await writeAuditLog('restore_from_trash', trashId, `${destNode}: ${restoredData.title || trashId}`);
        window.showToast(t('Item berhasil dipulihkan utuh!', 'Item restored intact!'), 'success');
        window.loadAdminTrashList(false);
    } catch (err) {
        window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal memulihkan item.', 'Failed restoring item.'));
    } finally {
        TopLoader.done();
    }
};

window.deleteTrashItemPermanently = (trashId, title) => {
    if (!isAdmin || !adminModeActive) return;
    window.showModalConfirm(
        t(`Hapus PERMANEN "${title}" dari Sampah? Aksi ini tidak bisa dibatalkan.`, `PERMANENTLY delete "${title}" from Trash? This cannot be undone.`),
        async () => {
            TopLoader.start();
            try {
                await adminWrite('Hapus Permanen dari Sampah', {
                    [`trash/items/${trashId}`]: null,
                    [`items_files/${trashId}`]: null,
                    [`item_blobs/${trashId}`]: null
                });
                await writeAuditLog('trash_permanent_delete', trashId, title);
                window.showToast(t('Item dihapus permanen.', 'Item permanently deleted.'), 'success');
                window.loadAdminTrashList(false);
            } catch (err) {
                window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal menghapus permanen.', 'Failed permanent delete.'));
            } finally {
                TopLoader.done();
            }
        }
    );
};

window.purgeExpiredTrashItems = () => {
    if (!isAdmin || !adminModeActive) return;
    window.showModalConfirm(
        t('Hapus permanen semua item di Sampah yang sudah lewat 30 hari?', 'Permanently delete all Trash items older than 30 days?'),
        async () => {
            TopLoader.start();
            try {
                const snap = await get(ref(db, 'trash/items'));
                const patch = {};
                let cnt = 0;
                if (snap.exists()) {
                    snap.forEach(c => {
                        const v = c.val() || {};
                        if (Number(v.expiresAt) > 0 && Date.now() > Number(v.expiresAt)) {
                            patch[`trash/items/${c.key}`] = null;
                            patch[`items_files/${c.key}`] = null;
                            patch[`item_blobs/${c.key}`] = null;
                            cnt++;
                        }
                    });
                }
                if (cnt > 0) await adminWrite('Bersihkan Sampah >30 Hari', patch);
                window.showToast(t(`${cnt} item kedaluwarsa dihapus permanen.`, `${cnt} expired items permanently deleted.`), 'success');
                window.loadAdminTrashList(false);
            } catch (err) {
                window.showModalAlert(err?.isAdminWriteError ? err.message : t('Gagal membersihkan Sampah.', 'Failed purging Trash.'));
            } finally {
                TopLoader.done();
            }
        }
    );
};

// --- LANGKAH 2A: EKSPOR CADANGAN DATA JSON BERTAHAP ---
window.exportDatabaseBackupJson = async () => {
    if (!isAdmin || !adminModeActive) return;
    const btn = document.getElementById('btn-export-backup-json');
    const progWrap = document.getElementById('admin-backup-progress');
    const progBar = document.getElementById('admin-backup-bar');
    const progStat = document.getElementById('admin-backup-status');
    const lastLbl = document.getElementById('admin-backup-last-status');

    setButtonLoading(btn, true, t('Mengekspor...', 'Exporting...'));
    if (progWrap) progWrap.classList.remove('hidden');

    const nodes = [
        'items_public', 'items_pending', 'items_files', 'item_blobs',
        'profiles', 'comments', 'link_reports', 'auditLogs',
        'config', 'articles', 'article_covers', 'feedback',
        'notifications', 'trash', 'votes_static', 'downloads'
    ];
    const backup = {
        meta: { app: 'StecyMaster', exportedAt: new Date().toISOString(), byUid: currentUser?.uid || '' },
        data: {},
        warnings: []
    };

    try {
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (progStat) progStat.textContent = `${t('Membaca node', 'Reading node')}: ${node} (${i + 1}/${nodes.length})`;
            if (progBar) progBar.style.width = `${Math.round(((i + 1) / nodes.length) * 95)}%`;
            try {
                const snap = await get(ref(db, node));
                backup.data[node] = snap.exists() ? snap.val() : null;
            } catch (err) {
                backup.data[node] = null;
                backup.warnings.push(`${node}: ${err?.code || err?.message || 'akses ditolak'}`);
            }
            await yieldToMainThread();
        }

        const jsonStr = JSON.stringify(backup);
        const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
        const objUrl = URL.createObjectURL(blob);
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
        const fileName = `stecymaster_backup_${stamp}.json`;
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(objUrl); a.remove(); }, 3000);

        hasExportedBackupThisSession = true;
        if (lastLbl) lastLbl.textContent = `${t('Terekspor:', 'Exported:')} ${formatBytesLocalized(blob.size)} (${stamp})`;
        if (progBar) progBar.style.width = '100%';
        if (progStat) progStat.textContent = t('Cadangan selesai diunduh!', 'Backup downloaded!');
        window.showToast(t('Cadangan JSON berhasil diunduh ke perangkat Anda.', 'JSON backup downloaded to your device.'), 'success');
    } catch (err) {
        window.showModalAlert(t('Gagal mengekspor cadangan: ', 'Failed exporting backup: ') + (err?.message || ''));
    } finally {
        setButtonLoading(btn, false);
        setTimeout(() => progWrap?.classList.add('hidden'), 1500);
    }
};

// --- LANGKAH 1: DIAGNOSA DATA ITEM (BACA-SAJA) ---
window.runItemDataDiagnostics = async () => {
    if (!isAdmin || !adminModeActive) return;
    const btn = document.getElementById('btn-run-item-diagnostics');
    const copyBtn = document.getElementById('btn-copy-item-diagnostics');
    const progWrap = document.getElementById('admin-diag-progress');
    const progBar = document.getElementById('admin-diag-bar');
    const progStat = document.getElementById('admin-diag-status');
    const outBox = document.getElementById('admin-diag-output');

    setButtonLoading(btn, true, t('Mendiagnosa...', 'Diagnosing...'));
    if (progWrap) progWrap.classList.remove('hidden');
    if (outBox) { outBox.classList.remove('hidden'); outBox.innerHTML = ''; }

    try {
        const readNode = async (node, pct, label) => {
            if (progStat) progStat.textContent = label;
            if (progBar) progBar.style.width = pct + '%';
            try {
                const s = await get(ref(db, node));
                return { ok: true, val: s.exists() ? s.val() : {} };
            } catch (e) {
                return { ok: false, val: {}, err: e?.code || e?.message || 'ERR' };
            }
        };

        const pubRes = await readNode('items_public', 20, t('Membaca items_public...', 'Reading items_public...'));
        const pendRes = await readNode('items_pending', 40, t('Membaca items_pending...', 'Reading items_pending...'));
        const filesRes = await readNode('items_files', 55, t('Membaca items_files...', 'Reading items_files...'));
        const blobsRes = await readNode('item_blobs', 65, t('Membaca item_blobs...', 'Reading item_blobs...'));
        const repRes = await readNode('link_reports', 78, t('Membaca link_reports...', 'Reading link_reports...'));
        const logRes = await readNode('auditLogs', 88, t('Membaca auditLogs...', 'Reading auditLogs...'));
        const trashRes = await readNode('trash/items', 96, t('Membaca trash/items...', 'Reading trash/items...'));

        const pubEntries = Object.entries(pubRes.val || {}).filter(([k, v]) => !k.startsWith('_perm') && v && typeof v === 'object');
        const pendEntries = Object.entries(pendRes.val || {}).filter(([k, v]) => !k.startsWith('_perm') && v && typeof v === 'object');

        const byCategory = {};
        const byStatus = { approved: 0, pending: 0, hidden: 0, rejected: 0, missing: 0 };
        const hiddenFromHome = [];
        const downloadIssues = { temp_expired: [], http_dead: [], invalid_url: [], corrupt_data: [], missing_meta: [], stale_dataurl: [], perm_risk: [] };
        const dataLossItems = [];

        const scanEntry = (id, it, node) => {
            const rawCat = String(it.category || '').trim();
            const normCat = normalizeLegacyCategory(rawCat) || rawCat || '(kosong)';
            byCategory[normCat] = (byCategory[normCat] || 0) + 1;

            const st = String(it.status || '').trim().toLowerCase();
            if (it.isHidden) byStatus.hidden++;
            if (st === 'approved') byStatus.approved++;
            else if (st === 'pending') byStatus.pending++;
            else if (st === 'rejected') byStatus.rejected++;
            else byStatus.missing++;

            if (node === 'items_public') {
                const missingFields = [];
                if (!parseTimestampMs(it.createdAt)) missingFields.push('createdAt');
                if (!it.status) missingFields.push('status');
                if (!normalizeLegacyCategory(it.category)) missingFields.push(`category("${rawCat}")`);
                if (!it.uid) missingFields.push('uid');
                const valErrs = getItemValidationErrors(it);
                if (it.isHidden) missingFields.push('isHidden:true');
                if (missingFields.length > 0 || valErrs.length > 0) {
                    hiddenFromHome.push({ id, title: it.title || '(Tanpa Judul)', node, reasons: [...missingFields, ...valErrs] });
                }

                // Cek potensi kehilangan field pasca edit
                if (!it.url_img || (!it.url_file && normCat !== 'Server')) {
                    dataLossItems.push({ id, title: it.title || '(Tanpa Judul)', reasons: ['Thumbnail atau file kosong'] });
                }

                // Kelompok penyebab gagal download (non-server)
                if (normCat.toLowerCase() !== 'server') {
                    const repCnt = Object.keys((repRes.val && repRes.val[id]) || {}).length;
                    const cause = classifyDownloadIssueCause({ id, ...it }, repCnt);
                    if (cause && downloadIssues[cause]) {
                        downloadIssues[cause].push({ id, title: it.title || '(Tanpa Judul)', cat: normCat, url: String(it.url_file || '').slice(0, 65) });
                    }
                    if (isItemsFilesRefUrl(it.url_file)) {
                        const fid = String(it.url_file).replace('file://items_files/', '').trim();
                        if (filesRes.ok && (!filesRes.val[fid] || !filesRes.val[fid].fileData)) {
                            downloadIssues.perm_risk.push({ id, title: it.title || '(Tanpa Judul)', cat: normCat, url: 'node items_files hilang/kosong' });
                        }
                    } else if (isBlobRefUrl(it.url_file)) {
                        const bid = String(it.url_file).replace('blob://item_blobs/', '').trim();
                        if (blobsRes.ok && (!blobsRes.val[bid] || !blobsRes.val[bid].fileData)) {
                            downloadIssues.perm_risk.push({ id, title: it.title || '(Tanpa Judul)', cat: normCat, url: 'node item_blobs hilang/kosong' });
                        }
                    }
                }
            }
        };

        pubEntries.forEach(([id, v]) => scanEntry(id, v, 'items_public'));
        pendEntries.forEach(([id, v]) => scanEntry(id, v, 'items_pending'));

        const auditEntries = Object.entries(logRes.val || {});
        const deletionLogs = auditEntries.filter(([, l]) => l && /delete|clean|rollback|purge|trash/i.test(String(l.action || '')));

        const lines = [];
        lines.push('=== LAPORAN DIAGNOSA DATA ITEM STECYMASTER ===');
        lines.push(`Waktu: ${new Date().toISOString()}`);
        lines.push(`items_public: ${pubEntries.length} | items_pending: ${pendEntries.length} | trash/items: ${Object.keys(trashRes.val || {}).length}`);
        lines.push(`items_files: ${filesRes.ok ? Object.keys(filesRes.val || {}).length : 'Dibatasi (' + filesRes.err + ')'} | item_blobs: ${blobsRes.ok ? Object.keys(blobsRes.val || {}).length : 'Dibatasi'}`);
        lines.push(`Status -> approved:${byStatus.approved}, pending:${byStatus.pending}, hidden:${byStatus.hidden}, rejected:${byStatus.rejected}, tanpa_status:${byStatus.missing}`);
        lines.push('Kategori: ' + Object.entries(byCategory).map(([k, v]) => `${k}=${v}`).join(', '));
        lines.push(`Item kurang field / gagal lolos Beranda awal: ${hiddenFromHome.length}`);
        lines.push(`Masalah unduhan -> host_sementara:${downloadIssues.temp_expired.length}, http_mati:${downloadIssues.http_dead.length}, url_invalid:${downloadIssues.invalid_url.length}, data_rusak:${downloadIssues.corrupt_data.length}, meta_hilang:${downloadIssues.missing_meta.length}, flag_dataurl_lama:${downloadIssues.stale_dataurl.length}, ref_file_hilang:${downloadIssues.perm_risk.length}`);
        lines.push(`Jejak penghapusan di auditLogs: ${deletionLogs.length} catatan`);
        lastDiagnosticsPlainText = lines.join('\n');

        const sampleListHtml = (arr) => arr.slice(0, 20).map(x => `<div class="diag-sample-row"><b>${escapeHtml(x.title)}</b> <span style="color:var(--text-muted);">(${escapeHtml(x.id)})</span><br>${escapeHtml(Array.isArray(x.reasons) ? x.reasons.join(', ') : (x.cat + ' — ' + x.url))}</div>`).join('') || `<div class="diag-sample-row">Tidak ada temuan.</div>`;

        if (outBox) {
            outBox.innerHTML = `<div class="diag-summary-box">
                <div>
                    <div class="diag-section-heading">Ringkasan Node &amp; Status</div>
                    <div class="admin-cat-stats-grid">
                        <span class="admin-cat-stat-pill">items_public: <b>${pubEntries.length}</b></span>
                        <span class="admin-cat-stat-pill">items_pending: <b>${pendEntries.length}</b></span>
                        <span class="admin-cat-stat-pill">trash/items: <b>${Object.keys(trashRes.val || {}).length}</b></span>
                        <span class="admin-cat-stat-pill">Tanpa status: <b>${byStatus.missing}</b></span>
                        <span class="admin-cat-stat-pill">Hidden: <b>${byStatus.hidden}</b></span>
                        <span class="admin-cat-stat-pill">Jejak hapus: <b>${deletionLogs.length}</b></span>
                    </div>
                </div>
                <div>
                    <div class="diag-section-heading">Distribusi Kategori</div>
                    <div class="admin-cat-stats-grid">${Object.entries(byCategory).map(([k, v]) => `<span class="admin-cat-stat-pill">${escapeHtml(k)}: <b>${v}</b></span>`).join('')}</div>
                </div>
                <div>
                    <div class="diag-section-heading">Item Tidak Lengkap / Tersembunyi dari Query Lama (${hiddenFromHome.length})</div>
                    <div class="diag-sample-list">${sampleListHtml(hiddenFromHome)}</div>
                </div>
                <div>
                    <div class="diag-section-heading">Masalah Unduhan per Penyebab</div>
                    <div class="admin-cat-stats-grid" style="margin-bottom:6px;">
                        <span class="admin-cat-stat-pill">Host sementara: <b>${downloadIssues.temp_expired.length}</b></span>
                        <span class="admin-cat-stat-pill">HTTP mati/lapor: <b>${downloadIssues.http_dead.length}</b></span>
                        <span class="admin-cat-stat-pill">URL invalid: <b>${downloadIssues.invalid_url.length}</b></span>
                        <span class="admin-cat-stat-pill">Data rusak: <b>${downloadIssues.corrupt_data.length}</b></span>
                        <span class="admin-cat-stat-pill">Ekstensi hilang: <b>${downloadIssues.missing_meta.length}</b></span>
                        <span class="admin-cat-stat-pill">Flag dataURL lama: <b>${downloadIssues.stale_dataurl.length}</b></span>
                        <span class="admin-cat-stat-pill">Ref DB hilang: <b>${downloadIssues.perm_risk.length}</b></span>
                    </div>
                    <div class="diag-sample-list">${sampleListHtml([...downloadIssues.temp_expired, ...downloadIssues.http_dead, ...downloadIssues.perm_risk, ...downloadIssues.stale_dataurl])}</div>
                </div>
                <div class="diag-conclusion-box">
                    <b>Kesimpulan Jujur:</b> ${hiddenFromHome.length > 0 ? `Ditemukan ${hiddenFromHome.length} item lama yang kekurangan field query (createdAt/status/category/uid) sehingga terpotong oleh limitToLast(20).` : 'Semua item publik memiliki field utama lengkap.'} ${downloadIssues.stale_dataurl.length > 0 ? `${downloadIssues.stale_dataurl.length} item data URL masih menyimpan flag bermasalah lama.` : ''} ${downloadIssues.temp_expired.length > 0 ? `${downloadIssues.temp_expired.length} item memakai host sementara yang kedaluwarsa (wajib uploader perbarui link).` : ''} ${deletionLogs.length > 0 ? `Tercatat ${deletionLogs.length} jejak hapus/pembersihan di auditLogs.` : 'Tidak ditemukan jejak penghapusan massal di auditLogs.'}
                </div>
            </div>`;
        }
        if (copyBtn) copyBtn.classList.remove('hidden');
        if (progBar) progBar.style.width = '100%';
        if (progStat) progStat.textContent = t('Diagnosa selesai (baca-saja, nol data diubah).', 'Diagnostics complete (read-only).');
    } catch (err) {
        if (outBox) outBox.innerHTML = `<div class="diag-summary-box" style="color:var(--danger);">${escapeHtml(err?.message || 'Gagal menjalankan diagnosa.')}</div>`;
    } finally {
        setButtonLoading(btn, false);
        setTimeout(() => progWrap?.classList.add('hidden'), 1200);
    }
};

window.copyItemDiagnosticsReport = () => {
    if (!lastDiagnosticsPlainText) return;
    window.copyText(lastDiagnosticsPlainText);
};

// --- LANGKAH 3: PERBAIKI OTOMATIS DATA LAMA (DRY-RUN & UPDATE() PER-FIELD) ---
window.runAutoFixOldItems = async (isDryRun = true) => {
    if (!isAdmin || !adminModeActive) return;
    if (!isDryRun && !hasExportedBackupThisSession) {
        window.showModalAlert(t('Wajib klik "Ekspor Cadangan Data" terlebih dahulu sebelum menjalankan Perbaiki Otomatis!', 'Please click "Export Backup Data" first before running Auto-Fix!'));
        return;
    }
    const btn = document.getElementById(isDryRun ? 'btn-autofix-dryrun' : 'btn-autofix-execute');
    const progWrap = document.getElementById('admin-autofix-progress');
    const progBar = document.getElementById('admin-autofix-bar');
    const progStat = document.getElementById('admin-autofix-status');
    const outBox = document.getElementById('admin-autofix-output');

    setButtonLoading(btn, true, isDryRun ? t('Dry-Run...', 'Dry-Run...') : t('Memperbaiki...', 'Fixing...'));
    if (progWrap) progWrap.classList.remove('hidden');
    if (outBox) { outBox.classList.remove('hidden'); outBox.innerHTML = ''; }

    try {
        const [pubSnap, pendSnap] = await Promise.all([
            get(ref(db, 'items_public')),
            get(ref(db, 'items_pending'))
        ]);

        const patch = {};
        let fixedItems = 0;
        let skippedItems = 0;
        let needsReview = 0;
        const reviewSamples = [];

        const processNode = (snap, nodeName, defaultStatus) => {
            if (!snap.exists()) return;
            snap.forEach(c => {
                const id = c.key;
                if (id.startsWith('_perm')) return;
                const it = c.val();
                if (!it || typeof it !== 'object') {
                    skippedItems++;
                    return;
                }
                const itemUpdates = {};
                const reviewNotes = [];

                // 1. createdAt dari push key bila hilang
                if (!parseTimestampMs(it.createdAt)) {
                    const decodedTs = decodeFirebasePushIdTimestamp(id);
                    if (decodedTs > 0) itemUpdates.createdAt = decodedTs;
                    else reviewNotes.push('createdAt tidak dapat diturunkan dari key');
                }
                // 2. status (approved untuk items_public, pending untuk items_pending)
                if (!it.status || (String(it.status).toLowerCase() !== 'approved' && String(it.status).toLowerCase() !== 'pending')) {
                    itemUpdates.status = defaultStatus;
                }
                // 3. normalisasi category lama bila berbeda ejaan
                const normCat = normalizeLegacyCategory(it.category);
                if (normCat && normCat !== it.category) {
                    itemUpdates.category = normCat;
                } else if (!normCat) {
                    reviewNotes.push(`kategori tidak dikenali ("${it.category || ''}")`);
                }
                // 4. bersihkan flag bermasalah palsu pada data URL
                if (isDirectStoredFile(it.url_file) && (it.linkStatus === 'dead' || it.linkStatus === 'broken')) {
                    itemUpdates.linkStatus = 'active';
                    itemUpdates.linkStatusLabel = 'File tersimpan langsung';
                    itemUpdates.linkFailCount = 0;
                    itemUpdates.linkLastError = null;
                    patch[`link_reports/${id}`] = null;
                }

                if (Object.keys(itemUpdates).length > 0) {
                    fixedItems++;
                    Object.entries(itemUpdates).forEach(([k, v]) => {
                        patch[`${nodeName}/${id}/${k}`] = v;
                    });
                } else {
                    skippedItems++;
                }

                if (reviewNotes.length > 0) {
                    needsReview++;
                    if (reviewSamples.length < 20) {
                        reviewSamples.push({ id, title: it.title || '(Tanpa Judul)', reasons: reviewNotes });
                    }
                }
            });
        };

        processNode(pubSnap, 'items_public', 'approved');
        processNode(pendSnap, 'items_pending', 'pending');

        const summary = t(
            `Diperbaiki ${fixedItems}, dilewati ${skippedItems} (sudah lengkap), perlu tinjauan ${needsReview}.`,
            `Fixed ${fixedItems}, skipped ${skippedItems} (complete), needs review ${needsReview}.`
        );

        if (!isDryRun && Object.keys(patch).length > 0) {
            const entries = Object.entries(patch);
            const CHUNK = 40;
            for (let i = 0; i < entries.length; i += CHUNK) {
                const subPatch = Object.fromEntries(entries.slice(i, i + CHUNK));
                await adminWrite('Perbaiki Otomatis Data Lama', subPatch);
                if (progBar) progBar.style.width = `${Math.round(((i + CHUNK) / entries.length) * 100)}%`;
            }
            fullPublicCatalogLoaded = false;
            await loadFullPublicCatalogFallback(true);
            updateAdminStatsUI();
            await writeAuditLog('autofix_old_items', 'items_public', summary);
            window.showToast(summary, 'success');
        } else if (!isDryRun) {
            window.showToast(t('Tidak ada field yang perlu diperbaiki.', 'No fields needed fixing.'), 'info');
        }

        if (outBox) {
            const samplesHtml = reviewSamples.map(r => `<div class="diag-sample-row"><b>${escapeHtml(r.title)}</b> (${escapeHtml(r.id)}): ${escapeHtml(r.reasons.join(', '))}</div>`).join('');
            outBox.innerHTML = `<div class="diag-summary-box">
                <div><b>${isDryRun ? t('Hasil Dry-Run (belum menulis DB):', 'Dry-Run Result (nothing written):') : t('Perbaikan Selesai:', 'Auto-Fix Complete:')}</b> ${escapeHtml(summary)}</div>
                ${samplesHtml ? `<div class="diag-sample-list">${samplesHtml}</div>` : ''}
            </div>`;
        }
        if (progBar) progBar.style.width = '100%';
        if (progStat) progStat.textContent = summary;
    } catch (err) {
        if (outBox) outBox.innerHTML = `<div class="diag-summary-box" style="color:var(--danger);">${escapeHtml(err?.isAdminWriteError ? err.message : (err?.message || 'Gagal memperbaiki data.'))}</div>`;
    } finally {
        setButtonLoading(btn, false);
        setTimeout(() => progWrap?.classList.add('hidden'), 1400);
    }
};

// Jalankan inisialisasi auth & UI setelah seluruh modul selesai dideklarasikan (bebas TDZ)
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapAuthAndApp, { once: true });
} else {
    bootstrapAuthAndApp();
}

// SEGARKAN WEBSITE (config/cacheVersion)
const CACHE_VER_KEY = 'stecy_cache_version';
let remoteCacheInfo = null;
onValue(ref(db, 'config/cacheVersion'), async (snap) => {
    const v = Number(snap.val()) || 0;
    remoteCacheInfo = v;
    const label = document.getElementById('refresh-site-last');
    if (label) label.textContent = v ? 'Terakhir disegarkan: ' + new Date(v).toLocaleString('id-ID') : 'Belum pernah disegarkan';
    try {
        const old = localStorage.getItem(CACHE_VER_KEY);
        if (old !== null && Number(old) === v) return;
        if (old === null || !v) { localStorage.setItem(CACHE_VER_KEY, String(v)); return; } // pengunjung baru tidak perlu muat ulang
        localStorage.setItem(CACHE_VER_KEY, String(v));
        if (localStorage.getItem(CACHE_VER_KEY) !== String(v)) return; // cegah muat ulang berulang
        [CATALOG_CACHE_KEY, APP_CONFIG_CACHE_KEY, SERVER_CACHE_KEY, 'stecy_article_covers'].forEach(k => localStorage.removeItem(k));
    } catch { return; }
    window.showToast('Memperbarui aplikasi...', 'info');
    try {
        if (window.caches) await Promise.all((await caches.keys()).map(k => caches.delete(k)));
        const reg = await navigator.serviceWorker?.getRegistration();
        if (reg) await withTimeout(reg.update(), 4000);
    } catch {}
    setTimeout(() => location.reload(), 800);
}, () => {});

window.askRefreshSite = () => {
    const btn = document.getElementById('btn-refresh-site');
    if (!isAdmin || !btn) return;
    if (Date.now() - (remoteCacheInfo || 0) < 600000) return window.showToast('Tunggu 10 menit sebelum menyegarkan lagi.', 'info');
    // konfirmasi dua ketukan, tanpa popup bawaan
    if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = 'Ketuk lagi untuk konfirmasi';
        setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Segarkan untuk Semua Pengguna'; }, 4000);
        return;
    }
    btn.dataset.armed = '';
    btn.disabled = true;
    const now = Date.now();
    update(ref(db), {
        'config/cacheVersion': now,
        [`auditLogs/${push(ref(db, 'auditLogs')).key}`]: { action: 'refresh_site', adminUid: currentUser.uid, at: now }
    }).catch(() => window.showToast('Gagal menyegarkan website.', 'error'))
      .finally(() => { btn.disabled = false; btn.textContent = 'Segarkan untuk Semua Pengguna'; });
};

// KOLABORASI ITEM
import { orderByKey, startAt, limitToFirst } from "./db-client.js";

const COLLAB_SLOTS = ['collab', 'collab2', 'collab3'];
function collabList(item, status = 'accepted') {
    if (!item) return [];
    return COLLAB_SLOTS.map((slot) => ({ slot, ...(item[slot] || {}) })).filter((c) => c.uid && (!status || c.status === status));
}
function collabSig(item) {
    return collabList(item, '').map((c) => c.uid + c.status).join(',');
}

function renderCollabChip(item) {
    const list = collabList(item);
    if (!list.length) return '';
    list.forEach((c) => { if (!allProfilesMap[c.uid]) ensureCreatorProfileLoaded(c.uid); });
    const people = [resolveCreatorInfo(item.uid, item.username), ...list.map((c) => resolveCreatorInfo(c.uid, ''))];
    const imgs = people.map((p, i) => `<img src="${p.avatar}" alt="" class="creator-chip-avatar" style="width:24px;height:24px;border-radius:50%;border:2px solid var(--bg-surface);${i ? 'margin-left:-14px;' : ''}">`).join('');
    const names = people.length > 2
        ? `${escapeHtml(people[0].name)} +${people.length - 1}`
        : `${escapeHtml(people[0].name)} ${t('dan', 'and')} ${escapeHtml(people[1].name)}`;
    return `<div class="creator-chip">${imgs}<span class="creator-chip-name">${names}</span></div>`;
}

async function collabPerson(el, uid, text) {
    if (!el.querySelector('img')) {
        el.textContent = '';
        el.style.display = 'flex'; el.style.alignItems = 'center'; el.style.gap = '10px';
        const img = document.createElement('img');
        img.alt = ''; img.src = resolveCreatorInfo(uid, text).avatar;
        img.style.cssText = 'width:36px;height:36px;border-radius:50%;object-fit:cover;flex:0 0 36px;';
        el.append(img, document.createTextNode(text));
    }
    if (allProfilesMap[uid]) return;
    try {
        const snap = await withTimeout(get(ref(db, `profiles/${uid}`)), 8000);
        if (!snap.exists()) return;
        allProfilesMap[uid] = snap.val();
        el.querySelector('img').src = resolveCreatorInfo(uid, text).avatar;
    } catch {}
}

const sayFail = () => window.showToast('Gagal menyimpan kolaborasi.', 'error');

window.openCollabSheet = (itemId) => {
    const item = globalAllItems.find(i => String(i.id) === String(itemId));
    if (!item || !currentUser) return;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:flex-end;justify-content:center;';
    box.innerHTML = '<div style="background:var(--bg-surface);color:var(--text-main);width:100%;max-width:480px;max-height:calc(85vh / var(--z, 1));overflow-y:auto;padding:16px;border-radius:16px 16px 0 0;display:flex;flex-direction:column;gap:10px;"><b>Kolaborator</b><small style="color:var(--text-muted)">Maksimal 3 kolaborator. Item ini dihitung sebagai upload untuk tiap kolaborator yang menerima.</small><div data-body style="display:flex;flex-direction:column;gap:8px;"></div><button type="button" class="btn btn-secondary" data-close>Tutup</button></div>';
    const body = box.querySelector('[data-body]');
    const close = () => box.remove();
    box.querySelector('[data-close]').onclick = close;
    const button = (text, fn) => {
        const el = document.createElement('button');
        el.type = 'button'; el.className = 'btn'; el.textContent = text; el.onclick = fn;
        return el;
    };
    const team = collabList(item, '').filter((c) => c.status !== 'declined');
    team.forEach((c) => {
        const name = resolveCreatorInfo(c.uid, 'pengguna').name;
        const row = document.createElement('div');
        body.append(row);
        collabPerson(row, c.uid, (c.status === 'pending' ? 'Menunggu persetujuan ' : 'Kolaborasi dengan ') + name);
        body.append(button(c.status === 'pending' ? 'Batalkan Undangan' : 'Keluarkan Kolaborator', () =>
            update(ref(db), { [`items_public/${item.id}/${c.slot}`]: null, [`collabInvites/${c.uid}/${item.id}`]: null })
                .then(() => { delete item[c.slot]; close(); window.openCollabSheet(item.id); }).catch(sayFail)));
    });
    const free = COLLAB_SLOTS.find((slot) => !item[slot] || item[slot].status === 'declined');
    if (free) {
        const input = document.createElement('input');
        input.className = 'form-control'; input.placeholder = 'Cari username untuk diundang';
        const list = document.createElement('div');
        list.style.cssText = 'display:flex;flex-direction:column;gap:8px;max-height:calc(36vh / var(--z, 1));overflow-y:auto;';
        let timer;
        input.oninput = () => {
            clearTimeout(timer);
            timer = setTimeout(async () => {
                const q = toUsernameDbKey(input.value);
                list.textContent = '';
                if (q.length < 2) return;
                try {
                    const snap = await withTimeout(get(query(ref(db, 'usernames'), orderByKey(), startAt(q), endAt(q + '\uf8ff'), limitToFirst(6))), 8000);
                    snap.forEach(s => {
                        const uid = s.val(), uname = s.key.replace(/__dot__/g, '.');
                        if (uid === currentUser.uid || team.some((c) => c.uid === uid)) return;
                        const choice = button(uname, () => {
                            const at = Date.now();
                            const old = collabList(item, 'declined').find((c) => c.uid === uid);
                            if (old && at - (Number(old.respondedAt) || 0) < 86400000) return window.showToast('Tunggu 24 jam sebelum mengundang pengguna ini lagi.', 'info');
                            const slot = old ? old.slot : free;
                            update(ref(db), {
                                [`items_public/${item.id}/${slot}`]: { uid, status: 'pending', invitedAt: at },
                                [`collabInvites/${uid}/${item.id}`]: { ownerUid: currentUser.uid, title: String(item.title || '').slice(0, 200), status: 'pending', at }
                            }).then(() => { item[slot] = { uid, status: 'pending', invitedAt: at }; close(); window.showToast('Undangan dikirim.', 'info'); }).catch(sayFail);
                        });
                        list.append(choice);
                        collabPerson(choice, uid, uname);
                    });
                    if (!list.children.length) list.textContent = 'Pengguna tidak ditemukan.';
                } catch { list.textContent = 'Gagal mencari. Ketik ulang untuk mencoba lagi.'; }
            }, 350);
        };
        body.append(input, list);
    }
    document.body.append(box);
};

let collabRef = null;
onAuthStateChanged(getAuth(), (user) => {
    if (collabRef) off(collabRef);
    collabRef = null;
    document.getElementById('collab-invites')?.remove();
    const anchor = document.getElementById('notif-list-profile');
    if (!user || !anchor) return;
    const wrap = document.createElement('div');
    wrap.id = 'collab-invites';
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-bottom:10px;';
    anchor.before(wrap);
    collabRef = query(ref(db, `collabInvites/${user.uid}`), limitToLast(20));
    onValue(collabRef, (snap) => {
        wrap.textContent = '';
        snap.forEach(s => {
            const v = s.val(), id = s.key;
            if (v.status === 'declined') return;
            const card = document.createElement('div');
            card.className = 'notif-card';
            if (v.status === 'pending') card.dataset.pending = '1';
            const who = document.createElement('div');
            card.append(who);
            collabPerson(who, v.ownerUid, (v.status === 'pending' ? 'Undangan Kolaborasi: ' : 'Kolaborasi Saya: ') + v.title);
            const act = (text, status) => {
                const el = document.createElement('button');
                el.type = 'button'; el.className = 'btn btn-secondary'; el.textContent = text; el.style.marginTop = '8px';
                el.onclick = async () => {
                    if (!status && el.dataset.armed !== '1') { el.dataset.armed = '1'; el.textContent = 'Ketuk lagi untuk keluar'; return; }
                    el.disabled = true;
                    try {
                        let slot = '';
                        for (const key of COLLAB_SLOTS) {
                            const snap = await get(ref(db, `items_public/${id}/${key}`));
                            if (snap.exists() && snap.val().uid === user.uid) { slot = key; break; }
                        }
                        if (!slot) throw new Error('slot');
                        const patch = status
                            ? { [`items_public/${id}/${slot}/status`]: status, [`items_public/${id}/${slot}/respondedAt`]: Date.now(), [`collabInvites/${user.uid}/${id}/status`]: status }
                            : { [`items_public/${id}/${slot}`]: null, [`collabInvites/${user.uid}/${id}`]: null };
                        await update(ref(db), patch);
                    } catch { el.disabled = false; sayFail(); }
                };
                card.append(el);
            };
            if (v.status === 'pending') { act('Terima', 'accepted'); act('Tolak', 'declined'); }
            else act('Keluar dari Kolaborasi');
            wrap.append(card);
        });
        updateNavBadge();
    }, (err) => console.warn('[collab]', err));
});

window.addEventListener('offline', () => window.showToast?.('Koneksi terputus.', 'error'));
window.addEventListener('online', () => window.showToast?.('Koneksi tersambung kembali.', 'info'));

// SIMPAN DAN PULIHKAN POSISI GULIR ANTARHALAMAN UTAMA
const screenScroll = {};
const baseSwitchScreen = window.switchScreen;
window.switchScreen = (id) => {
    screenScroll[activeScreenId] = window.scrollY;
    const result = baseSwitchScreen(id);
    if (['screen-home', 'screen-profile'].includes(id)) requestAnimationFrame(() => window.scrollTo(0, screenScroll[id] || 0));
    return result;
};

// Navigasi hanya disembunyikan selama keyboard dipakai untuk mengetik
let fullHeight = window.innerHeight, fullWidth = window.innerWidth;
const syncNavKeyboard = () => {
    if (window.innerWidth !== fullWidth) { fullWidth = window.innerWidth; fullHeight = window.innerHeight; }
    fullHeight = Math.max(fullHeight, window.innerHeight);
    const typing = document.activeElement?.matches?.('input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea');
    const open = !!window.visualViewport && fullHeight - window.visualViewport.height > 150;
    document.getElementById('main-bottom-nav')?.classList.toggle('nav-away', !!typing && open);
};
window.visualViewport?.addEventListener('resize', syncNavKeyboard);
document.addEventListener('focusout', () => setTimeout(syncNavKeyboard, 100));

// FILTER URUTAN
window.sortMode = '';
(() => {
    const grid = document.getElementById('public-items-container');
    if (!grid) return;
    const bar = document.createElement('div');
    bar.className = 'sort-bar';
    [['', 'Terbaru'], ['stars', 'Terpopuler'], ['downloads', 'Paling Diunduh']].forEach(([mode, label]) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sort-chip' + (mode ? '' : ' active'); b.textContent = label;
        b.onclick = async () => {
            window.sortMode = mode;
            bar.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
            if (mode) await loadFullPublicCatalogFallback();
            lastCatalogStructureSig = '';
            renderItemsToUI(true);
        };
        bar.append(b);
    });
    grid.before(bar);
})();

function makeOverlay(title) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:99998;background:var(--bg-surface);color:var(--text-main);overflow-y:auto;padding:16px;';
    const inner = document.createElement('div');
    inner.style.cssText = 'max-width:480px;margin:0 auto;display:flex;flex-direction:column;gap:12px;';
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'btn btn-secondary'; close.textContent = 'Kembali';
    close.style.cssText = 'width:auto;align-self:flex-start;padding:8px 16px;';
    close.onclick = () => box.remove();
    const h = document.createElement('h3'); h.textContent = title; h.className = 'channel-title';
    const top = document.createElement('div'); top.className = 'overlay-top'; top.append(close, h);
    inner.append(top); box.append(inner); document.body.append(box);
    return { box, inner };
}
const makeBtn = (text, fn, cls = 'btn') => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.textContent = text; b.onclick = fn;
    return b;
};
const YT_RE = /^https:\/\/(www\.|m\.)?youtube\.com\/(@[A-Za-z0-9_.-]+|channel\/[A-Za-z0-9_-]+|c\/[A-Za-z0-9_.-]+|user\/[A-Za-z0-9_.-]+)\/?$/;

// PROFIL PUBLIK DAN PENGIKUT
window.openPublicProfile = async (uid) => {
    const { box, inner } = makeOverlay('Channel');
    const status = document.createElement('p'); status.innerHTML = '<div class="sk sk-avatar"></div><div class="sk sk-line"></div><div class="sk sk-box"></div><div class="sk-grid">' + '<div class="sk sk-card"></div>'.repeat(6) + '</div>';
    status.setAttribute('aria-busy', 'true'); inner.append(status);
    try {
        const [pr, fr, ir, cr] = await Promise.allSettled([
            withTimeout(get(ref(db, `profiles/${uid}`)), 12000), withTimeout(get(ref(db, `follows/${uid}`)), 8000),
            withTimeout(get(query(ref(db, 'items_public'), orderByChild('uid'), equalTo(uid))), 12000),
            fetchCollabItems(uid)
        ]);
        const profile = (pr.status === 'fulfilled' && pr.value.val()) || allProfilesMap[uid];
        if (!profile) throw new Error('profile');
        const f = fr.status === 'fulfilled' ? fr.value : { exists: () => false, val: () => null };
        const local = globalAllItems.filter(x => x.uid === uid);
        const own = ir.status === 'fulfilled' ? ir.value : { forEach: (cb) => local.forEach(x => cb({ key: x.id, val: () => x })) };
        const shared = cr.status === 'fulfilled' ? cr.value : [];
        const items = { forEach: (cb) => { own.forEach(cb); shared.forEach(([key, val]) => cb({ key, val: () => val })); } };
        allProfilesMap[uid] = profile;
        const info = resolveCreatorInfo(uid, profile.username);
        status.remove();
        let total = 0, stars = 0;
        items.forEach(x => { const v = x.val(); if (!v.isHidden) { total++; stars += Number(v.starCount ?? v.stars) || 0; } });
        const head = document.createElement('div');
        head.className = 'channel-head';
        head.innerHTML = `<img src="${info.avatar}" alt=""><div class="channel-name"><b>@${escapeHtml(info.name)}</b><span class="channel-badges">${info.badgesHtml || ''}</span></div>
            <div class="channel-stats"><div><strong data-count></strong><span><svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M16 4a4 4 0 0 1 0 8M22 21c0-3-2-5-4-5.5"/></svg>${t('Pengikut', 'Followers')}</span></div><div><strong>${total}</strong><span><svg viewBox="0 0 24 24"><path d="M12 16V4M7 9l5-5 5 5M4 20h16"/></svg>${t('Upload', 'Uploads')}</span></div><div><strong>${formatCompactCount(stars)}</strong><span><svg viewBox="0 0 24 24"><path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/></svg>${t('Bintang', 'Stars')}</span></div></div>
            ${profile.bio ? `<div class="channel-bio"><small>Bio</small><p>${escapeHtml(profile.bio)}</p></div>` : ''}`;
        inner.append(head);
        let count = f.exists() ? Object.keys(f.val()).length : 0;
        let following = !!(currentUser && f.val()?.[currentUser.uid]);
        const countEl = head.querySelector('[data-count]');
        const follow = makeBtn('', async () => {
            if (!currentUser) return window.showToast('Masuk dulu untuk mengikuti.', 'info');
            follow.disabled = true;
            try {
                await set(ref(db, `follows/${uid}/${currentUser.uid}`), following ? null : true);
                following = !following; count += following ? 1 : -1; paint();
            } catch { window.showToast('Gagal menyimpan.', 'error'); }
            follow.disabled = false;
        }, 'btn btn-primary');
        const paint = () => { countEl.textContent = formatCompactCount(count + (Number(profile.followerBonus) || 0)); setFollowBtn(follow, following); };
        paint();
        if (currentUser?.uid !== uid) inner.append(follow);
        if (YT_RE.test(profile.youtube || '')) {
            const part = profile.youtube.replace(/\/$/, '').split('/').pop();
            const handle = part.startsWith('@') ? part : (/\/channel\//.test(profile.youtube) ? 'Channel YouTube' : part);
            const yt = makeBtn('', () => window.open(profile.youtube, '_blank', 'noopener'), 'btn yt-btn');
            yt.innerHTML = '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><rect x="1" y="5" width="22" height="14" rx="4" fill="#FF0000"/><path d="M10 9l6 3-6 3z" fill="#fff"/></svg><span></span>';
            yt.querySelector('span').textContent = handle;
            inner.append(yt);
        }
        const grid = document.createElement('div'); grid.className = 'profile-grid channel-grid';
        const serverList = document.createElement('div'); serverList.className = 'channel-servers';
        items.forEach(s => {
            const it = s.val();
            if (it.isHidden || getItemValidationErrors({ id: s.key, ...it }).length) return;
            const isSrv = normalizeLegacyCategory(it.category) === 'Server';
            const card = makeBtn('', () => {
                box.remove();
                if (!isSrv) return window.openDetail(s.key);
                window.switchScreen('screen-home');
                window.setCategoryFilter('Server');
            });
            card.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:6px;min-width:0;';
            const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy'; img.src = it.url_img || window.BROKEN_IMG_PLACEHOLDER;
            img.onerror = () => { if (isSrv) window.serverBannerFallback(img); else { img.onerror = null; img.src = window.BROKEN_IMG_PLACEHOLDER; } };
            let media = img;
            if (isSrv && /data:video|\.(mp4|webm)(\?|$)/i.test(it.url_img || '')) {
                media = document.createElement('video');
                Object.assign(media, { src: it.url_img, autoplay: true, loop: true, muted: true, playsInline: true });
            }
            media.classList.add(isSrv ? 'server-banner-media' : 'channel-thumb');
            const name = document.createElement('span'); name.textContent = it.title || ''; name.style.cssText = 'font-size:12px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:100%;';
            const stars = Math.max(Number(it.starCount ?? it.stars) || 0, Object.keys(it.votes || {}).length);
            const downloads = Number(it.downloadCount) || 0;
            Object.assign(card.dataset, { stars, downloads, time: parseTimestampMs(it.createdAt) || decodeFirebasePushIdTimestamp(s.key) || 0 });
            const nums = document.createElement('span');
            nums.className = 'channel-nums';
            const icon = (path) => `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">${path}</svg>`;
            nums.innerHTML = `<span>${icon('<path d="M12 4v11m-5-4l5 5 5-5M5 20h14"/>')}${formatCompactCount(downloads)}</span><span>${icon('<path d="M12 3l2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9 6.6 19.8l1.1-6.1-4.5-4.3 6.1-.8z"/>')}${formatCompactCount(stars)}</span>`;
            if (isSrv) {
                card.style.cssText = '';
                card.className = 'channel-server';
                const banner = document.createElement('span'); banner.className = 'channel-banner'; banner.append(media);
                const row = document.createElement('span'); row.className = 'channel-server-row';
                name.style.cssText = '';
                row.append(name, nums); card.append(banner, row); serverList.prepend(card);
            } else { card.append(media, name, nums); grid.prepend(card); }
        });
        const bar = document.createElement('div');
        bar.className = 'sort-bar channel-sort';
        const sortGrid = (key) => [grid, serverList].forEach(box => [...box.children].sort((a, b) => (b.dataset[key] - a.dataset[key]) || (b.dataset.time - a.dataset.time)).forEach(el => box.append(el)));
        [['time', t('Terbaru', 'Latest')], ['downloads', t('Diunduh', 'Downloads')], ['stars', t('Bintang', 'Stars')]].forEach(([key, label], i) => {
            const chip = makeBtn(label, () => {
                bar.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === chip));
                sortGrid(key);
            }, 'sort-chip' + (i ? '' : ' active'));
            bar.append(chip);
        });
        sortGrid('time');
        inner.append(bar);
        const section = (label, node) => {
            if (!node.children.length) return;
            const h = document.createElement('h4'); h.className = 'channel-section'; h.textContent = `${label} (${node.children.length})`;
            inner.append(h, node);
        };
        section('Server', serverList);
        section(t('Item', 'Items'), grid);
        // angka Upload hanya menghitung item yang benar-benar tampil
        head.querySelectorAll('.channel-stats strong')[1].textContent = serverList.children.length + grid.children.length;
    } catch (err) {
        console.warn('[channel]', err);
        status.className = 'state-card';
        status.removeAttribute('aria-busy');
        status.innerHTML = `${svgIcon('<path d="M2 8a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M9 16a5 5 0 0 1 6 0M3 3l18 18"/>')}<b></b><p></p>`;
        status.querySelector('b').textContent = t('Channel belum bisa dimuat', 'Channel could not load');
        status.querySelector('p').textContent = t('Koneksi sedang lambat atau terputus.', 'Your connection is slow or offline.');
        status.append(makeBtn(t('Coba Lagi', 'Try Again'), () => { box.remove(); window.openPublicProfile(uid); }, 'btn btn-primary'));
    }
};
document.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-follow]')) return;
    const el = e.target.closest?.('[data-creator-uid]');
    const uid = el?.dataset.creatorUid;
    if (!uid || uid === 'system' || uid === 'deleted_user') return;
    e.preventDefault(); e.stopPropagation();
    window.openPublicProfile(uid);
}, true);

// LINK YOUTUBE DI EDIT PROFIL
(() => {
    const bio = document.getElementById('input-self-bio');
    if (!bio) return;
    const input = document.createElement('input');
    input.className = 'input-field text-selectable'; input.placeholder = 'https://youtube.com/@namachannel';
    input.style.cssText = 'padding:10px;margin-bottom:10px;font-size:12px;';
    const save = makeBtn('Simpan Link YouTube', async () => {
        const url = input.value.trim().replace(/[?#].*$/, '').replace(/\/$/, '');
        if (!currentUser) return;
        if (url && !YT_RE.test(url)) return window.showToast('Link tidak sesuai aturan. Gunakan URL profil channel YouTube.', 'error');
        try { await set(ref(db, `profiles/${currentUser.uid}/youtube`), url || null); window.showToast('Link YouTube disimpan.', 'info'); }
        catch { window.showToast('Gagal menyimpan.', 'error'); }
    });
    save.style.marginBottom = '10px';
    bio.before(input, save);
    onAuthStateChanged(getAuth(), async (u) => {
        input.value = '';
        if (u) input.value = (await get(ref(db, `profiles/${u.uid}/youtube`)).catch(() => null))?.val() || '';
    });
})();

// PERINGATAN ITEM DARI ADMIN
const WARNINGS = {
    link: 'Link unduhan bermasalah.',
    fake: 'File atau link terindikasi rekayasa.',
    type: 'Jenis file tidak sesuai kategori.'
};
const warnText = (w) => `Peringatan admin: ${WARNINGS[w.reason] || WARNINGS.link} Segera ganti link atau file. Jika tidak, akun berisiko dibatasi mengunggah dan mengunduh, atau diblokir permanen.`;
const warnBox = (text) => { const d = document.createElement('div'); d.className = 'warn-box'; d.textContent = text; return d; };

new MutationObserver(() => {
    const slot = document.getElementById('detail-creator-card-slot');
    const uid = slot?.querySelector('[data-creator-uid]')?.dataset.creatorUid;
    if (!slot || !uid || slot.querySelector('[data-warn]')) return;
    const item = globalAllItems.find(i => String(i.id) === String(window.lastDetailId));
    if (!item || item.uid !== uid) return;
    const wrap = document.createElement('div'); wrap.dataset.warn = '1';
    if (item.warning && (isAdmin || currentUser?.uid === uid)) wrap.append(warnBox(warnText(item.warning)));
    if (isAdmin) {
        const save = (value) => set(ref(db, `items_public/${item.id}/warning`), value)
            .then(() => { item.warning = value; wrap.remove(); window.showToast('Peringatan diperbarui.', 'info'); })
            .catch(() => window.showToast('Gagal menyimpan peringatan.', 'error'));
        const panel = document.createElement('div');
        panel.className = 'warn-panel'; panel.hidden = true;
        Object.entries(WARNINGS).forEach(([reason, label]) => panel.append(makeBtn(label, () => save({ reason, at: Date.now() }))));
        if (item.warning) panel.append(makeBtn('Cabut Peringatan', () => save(null)));
        wrap.append(makeBtn('Kelola Peringatan', () => { panel.hidden = !panel.hidden; }), panel);
    }
    slot.append(wrap);
}).observe(document.getElementById('detail-creator-card-slot') || document.body, { childList: true, subtree: true });
const baseOpenDetail = window.openDetail;
window.openDetail = (id) => {
    window.lastDetailId = id;
    const result = baseOpenDetail(id);
    withTimeout(get(ref(db, `items_public/${id}`)), 8000).then((snap) => {
        const item = snap.exists() && normalizeDynamicItem(id, snap.val());
        if (!item) return;
        upsertDynamicItemLive(item, false);
        const text = document.getElementById('detail-download-count-text');
        if (text && window.lastDetailId === id && item.downloadCount) { text.textContent = formatCompactCount(item.downloadCount); document.getElementById('detail-download-count-badge')?.classList.remove('hidden'); }
    }).catch(() => {});
    return result;
};

onAuthStateChanged(getAuth(), (u) => {
    document.getElementById('my-warnings')?.remove();
    const anchor = document.getElementById('my-content-list');
    if (!u || !anchor) return;
    const wrap = document.createElement('div'); wrap.id = 'my-warnings'; anchor.before(wrap);
    get(query(ref(db, 'items_public'), orderByChild('uid'), equalTo(u.uid))).then(snap => snap.forEach(s => {
        const it = s.val();
        if (it.warning) wrap.append(warnBox(`${it.title}: ${warnText(it.warning)}`));
    })).catch(() => {});
});

// PENGIKUT DAN TOMBOL IKUTI DI KARTU KREATOR DETAIL
async function decorateCreatorCard(card) {
    card.dataset.followReady = '1';
    const uid = card.dataset.creatorUid;
    const body = card.querySelector('.creator-card-body');
    if (!body || !uid || uid === 'system' || uid === 'deleted_user') return;
    const row = document.createElement('div');
    row.className = 'follow-row';
    const label = document.createElement('span');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'follow-mini'; btn.dataset.follow = '1';
    row.append(label);
    if (currentUser?.uid !== uid) row.append(btn);
    card.append(row);
    let followers = {}, bonus = 0;
    const paint = () => {
        const mine = !!(currentUser && followers[currentUser.uid]);
        label.textContent = `${formatCompactCount(Object.keys(followers).length + bonus)} ${t('pengikut', 'followers')}`;
        setFollowBtn(btn, mine);
    };
    paint();
    btn.onclick = async () => {
        if (!currentUser) return window.showToast(t('Masuk dulu untuk mengikuti.', 'Sign in to follow.'), 'info');
        const me = currentUser.uid, mine = !!followers[me];
        btn.disabled = true;
        try {
            await set(ref(db, `follows/${uid}/${me}`), mine ? null : true);
            if (mine) delete followers[me]; else followers[me] = true;
            paint();
        } catch { window.showToast(t('Gagal menyimpan.', 'Failed to save.'), 'error'); }
        btn.disabled = false;
    };
    try { bonus = Number((await get(ref(db, `profiles/${uid}/followerBonus`))).val()) || 0; } catch {}
    try { followers = (await withTimeout(get(ref(db, `follows/${uid}`)), 8000)).val() || {}; paint(); } catch {}
}
new MutationObserver(() => {
    document.querySelectorAll('#detail-creator-card-slot .creator-card:not([data-follow-ready])').forEach(decorateCreatorCard);
}).observe(document.getElementById('detail-creator-card-slot') || document.body, { childList: true, subtree: true });

// IKON DAN BAHASA FILTER
const SORT_META = [
    ['Terbaru', 'Latest', '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
    ['Populer', 'Popular', '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9 6.6 19.8l1.1-6.1-4.5-4.3 6.1-.8z"/>'],
    ['Diunduh', 'Downloads', '<path d="M12 4v11m-5-4l5 5 5-5M5 20h14"/>']
];
function paintSortBar() {
    document.querySelectorAll('.sort-bar .sort-chip').forEach((b, i) => {
        const [id, en, path] = SORT_META[i];
        b.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${path}</svg><span>${t(id, en)}</span>`;
    });
}
paintSortBar();
const baseSetLanguage = window.setLanguage;
if (baseSetLanguage) window.setLanguage = (...args) => { const r = baseSetLanguage(...args); paintSortBar(); return r; };

// TOMBOL CHANNEL DAN NOTIFIKASI PENGIKUT BARU
let followRef = null;
onAuthStateChanged(getAuth(), (user) => {
    if (followRef) off(followRef);
    followRef = null;
    document.getElementById('btn-my-channel')?.remove();
    document.getElementById('follow-notifs')?.remove();
    if (!user) return;
    const stats = document.querySelector('#screen-profile .profile-stats-grid');
    if (stats) {
        const b = makeBtn(t('Lihat Channel Saya', 'View My Channel'), () => window.openPublicProfile(user.uid), 'btn btn-primary');
        b.id = 'btn-my-channel';
        stats.before(b);
    }
    const anchor = document.getElementById('notif-list-profile');
    const list = document.createElement('div');
    list.id = 'follow-notifs';
    anchor?.before(list);
    const key = 'stecy_seen_followers_' + user.uid;
    followRef = ref(db, `follows/${user.uid}`);
    onValue(followRef, async (snap) => {
        const uids = Object.keys(snap.val() || {});
        let seen = null;
        try { seen = JSON.parse(localStorage.getItem(key)); localStorage.setItem(key, JSON.stringify(uids)); } catch {}
        const names = await Promise.all(uids.slice(-20).map(async (uid) => {
            if (!allProfilesMap[uid]) {
                const p = await get(ref(db, `profiles/${uid}`)).catch(() => null);
                if (p?.exists()) allProfilesMap[uid] = p.val();
            }
            return [uid, resolveCreatorInfo(uid, 'pengguna').name];
        }));
        window.stecyFollowers = names.slice().reverse().map(([uid, name]) => ({ uid, name, avatar: resolveCreatorInfo(uid, 'pengguna').avatar }));
        renderNotificationsUI();
        list.textContent = '';
        names.reverse().forEach(([uid, name]) => {
            const text = `@${name} ${t('baru saja mengikuti Anda', 'just followed you')}`;
            const card = makeBtn('', () => window.openPublicProfile(uid), 'btn follow-notif');
            const face = document.createElement('img');
            face.className = 'card-avatar'; face.alt = '';
            face.src = resolveCreatorInfo(uid, 'pengguna').avatar;
            const label = document.createElement('span'); label.textContent = text;
            card.append(face, label);
            list.append(card);
            if (Array.isArray(seen) && !seen.includes(uid)) window.showToast(text, 'info');
        });
    }, (err) => console.warn('[follows]', err));
});

// TOMBOL IKUTI BERIKON
function setFollowBtn(btn, following) {
    const path = following ? '<path d="M17 11h6"/>' : '<path d="M20 8v6M17 11h6"/>';
    const label = following ? t('Batal Mengikuti', 'Unfollow') : t('Ikuti', 'Follow');
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/>${path}</svg><span>${label}</span>`;
    btn.classList.add('follow-btn');
    btn.classList.toggle('is-following', following);
}

// PANEL ADMIN: ATUR ANGKA PENGIKUT
(() => {
    const panel = document.getElementById('admin-panel-pengaturan');
    if (!panel) return;
    const card = document.createElement('div');
    card.className = 'admin-section-card';
    card.style.cssText = 'margin-bottom:14px;display:flex;flex-direction:column;gap:10px;';
    card.innerHTML = `<h3 class="admin-card-title">Atur Pengikut</h3>
        <p class="admin-card-desc">Angka tambahan yang dijumlahkan dengan pengikut asli. Isi 0 untuk menghapus.</p>
        <input class="input-field" data-user placeholder="Username">
        <input class="input-field" data-num type="number" min="0" max="1000000" inputmode="numeric" placeholder="Jumlah tambahan">
        <button type="button" class="btn btn-primary">Simpan Pengikut</button>`;
    panel.prepend(card);
    const btn = card.querySelector('button');
    btn.onclick = async () => {
        const name = toUsernameDbKey(card.querySelector('[data-user]').value.trim());
        const raw = card.querySelector('[data-num]').value;
        const num = Number(raw);
        if (!isAdmin || !name || raw === '' || !Number.isInteger(num) || num < 0 || num > 1000000) return window.showToast('Isi username dan angka 0 sampai 1000000.', 'error');
        btn.disabled = true;
        try {
            const uid = (await withTimeout(get(ref(db, `usernames/${name}`)), 8000)).val();
            if (!uid) window.showToast('Username tidak ditemukan.', 'error');
            else {
                await set(ref(db, `profiles/${uid}/followerBonus`), num || null);
                if (allProfilesMap[uid]) allProfilesMap[uid].followerBonus = num;
                window.showToast('Jumlah pengikut disimpan.', 'info');
            }
        } catch { window.showToast('Gagal menyimpan.', 'error'); }
        btn.disabled = false;
    };
})();

// IKON TOMBOL
const svgIcon = (path) => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const PENCIL = '<path d="M4 20l4-1L19 8l-3-3L5 16z"/>';
const BUTTON_ICONS = {
    'Edit': PENCIL, 'Edit Link': PENCIL, 'Edit File': PENCIL, 'Hapus': '<path d="M4 7h16M9 7V4h6v3m-8 0l1 13h8l1-13"/>',
    'Kembali': '<path d="M19 12H5m6-6l-6 6 6 6"/>', 'Kolaborator': '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M19 8v6M16 11h6"/>',
    'Kelola Peringatan': '<path d="M12 3l10 18H2zM12 10v5m0 3v.1"/>', 'Simpan Link YouTube': '<path d="M5 12l5 5 9-10"/>',
    'Lihat Channel Saya': '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>', 'View My Channel': '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>'
};
let iconQueued = false;
function decorateButtons() {
    iconQueued = false;
    paintRings();
    document.querySelectorAll('button:not([data-ic])').forEach(b => {
        const path = !b.querySelector('svg') && BUTTON_ICONS[b.textContent.trim()];
        if (!path) return;
        b.dataset.ic = '1';
        b.classList.add('with-icon');
        b.insertAdjacentHTML('afterbegin', svgIcon(path));
    });
}
new MutationObserver(() => {
    if (!iconQueued) { iconQueued = true; setTimeout(decorateButtons, 160); }
}).observe(document.body, { childList: true, subtree: true });
decorateButtons();

// PENSIL EDIT PROFIL DI SEBELAH NAMA
(() => {
    const name = document.getElementById('profile-name');
    if (!name) return;
    const b = makeBtn('', () => {
        window.switchProfileTab('settings');
        const card = document.getElementById('acc-profile');
        card?.classList.add('open');
        card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 'pencil-btn');
    b.setAttribute('aria-label', t('Edit profil dan nama', 'Edit profile and name'));
    b.innerHTML = svgIcon(PENCIL);
    name.after(b);
})();

// URUTAN BERANDA BISA DIBUKA TUTUP
(() => {
    const bar = document.querySelector('.sort-bar:not(.channel-sort)');
    if (!bar) return;
    bar.classList.add('closed');
    const toggle = makeBtn('', () => bar.classList.toggle('closed'), 'sort-toggle');
    const paint = () => {
        const current = bar.querySelector('.active')?.textContent || '';
        toggle.innerHTML = `${svgIcon('<path d="M4 7h16M7 12h10m-7 5h4"/>')}<span></span>${svgIcon('<path d="M6 9l6 6 6-6"/>')}`;
        toggle.querySelector('span').textContent = `${t('Urutkan', 'Sort')}: ${current}`;
    };
    bar.addEventListener('click', () => { bar.classList.add('closed'); setTimeout(paint, 0); });
    bar.before(toggle);
    paint();
    const prevLang = window.setLanguage;
    if (prevLang) window.setLanguage = (...args) => { const r = prevLang(...args); paint(); return r; };
})();

// BANNER TANGGAL EVENT BADGE
(() => {
    const target = document.querySelector('.badge-compact-bottom');
    if (!target) return;
    const days = Math.ceil((BADGE_EVENT_END - Date.now()) / 86400000);
    const banner = document.createElement('div');
    banner.className = 'event-banner' + (days > 0 ? '' : ' closed');
    banner.innerHTML = `${svgIcon('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4m8-4v4"/>')}<div><b></b><span></span></div>`;
    banner.querySelector('b').textContent = days > 0 ? 'Event berakhir 11 Januari 2027' : 'Event sudah berakhir';
    banner.querySelector('span').textContent = days > 0 ? `Sisa ${days} hari, sampai pukul 23.59 WITA` : 'Badge yang sudah diklaim tetap aman';
    target.before(banner);
})();

// PROFIL TAMPIL INSTAN DARI CACHE, LALU DIPERBARUI DATA ASLI
(() => {
    const nameEl = document.getElementById('profile-name');
    const img = document.getElementById('profile-img');
    const ids = ['stat-upload', 'stat-download'];
    if (!nameEl || !img) return;
    let key = '';
    onAuthStateChanged(getAuth(), (user) => {
        key = user ? 'stecy_my_profile_' + user.uid : '';
        if (!key) return;
        try {
            const c = JSON.parse(localStorage.getItem(key));
            if (!c) return;
            if (nameEl.textContent.trim() === 'User') nameEl.textContent = c.name;
            if (!img.getAttribute('src') && c.img) img.src = c.img;
            ids.forEach((id, i) => { const el = document.getElementById(id); if (el && el.textContent === '0') el.textContent = c.stats[i]; });
        } catch {}
    });
    const save = () => {
        const name = nameEl.textContent.trim();
        if (!key || name === 'User') return;
        const src = img.getAttribute('src') || '';
        try { localStorage.setItem(key, JSON.stringify({ name, img: src.length < 100000 ? src : '', stats: ids.map(id => document.getElementById(id)?.textContent || '0') })); } catch {}
    };
    const watch = new MutationObserver(save);
    [nameEl, ...ids.map(id => document.getElementById(id))].filter(Boolean).forEach(el => watch.observe(el, { childList: true, characterData: true, subtree: true }));
    img.addEventListener('load', save);
})();

// RING PROFIL (hadiah kode redeem), bingkai badge, dan privasi akun
function ringOf(p) { return p?.ringOn === 'ny2027' && p.ring2027 ? 'ny2027' : p?.ringOn && p.ringOwned ? 'fire' : ''; }
window.stecyRing = ringOf;
window.stecyTier = (p) => getUserHighestTier(p) || '';
function paintRings() {
    const rings = new Map(), tiers = new Map();
    for (const p of Object.values(allProfilesMap)) {
        if (!p?.avatar) continue;
        if (ringOf(p)) rings.set(p.avatar, ringOf(p));
        else if (getUserHighestTier(p)) tiers.set(p.avatar, getUserHighestTier(p));
    }
    document.querySelectorAll('img').forEach(img => {
        const src = img.getAttribute('src');
        const type = img.dataset.ringPreview || img.dataset.ring || rings.get(src) || '';
        img.classList.toggle('avatar-ring', type === 'fire');
        img.classList.toggle('avatar-ring2027', type === 'ny2027');
        if (!type) { if (img.dataset.pad) { img.style.padding = ''; delete img.dataset.pad; } }
        else if (!img.dataset.pad && img.offsetWidth) { img.dataset.pad = '1'; img.style.padding = Math.round(img.offsetWidth * 0.14) + 'px'; }
        // bingkai badge di chat dan komentar (keuntungan pemilik badge)
        const small = img.classList.contains('sc-avatar') || img.classList.contains('comment-avatar');
        const tier = small && !type ? String(img.dataset.tier || tiers.get(src) || '') : '';
        ['1', '2', '3'].forEach(n => img.classList.toggle('frame-t' + n, tier === n));
    });
}
(() => {
    const anchor = document.getElementById('acc-appearance');
    const stats = document.querySelector('#screen-profile .profile-stats-grid');
    const card = document.createElement('div');
    card.className = 'redeem-card'; card.hidden = true;
    anchor?.before(card);
    let uid = '', mine = {}, ready = Promise.resolve();
    const cacheKey = () => 'stecy_ring2_' + uid;
    const ERRORS = { SALAH: 'Kode salah.', BERAKHIR: 'Kode sudah berakhir.', HABIS: 'Kuota kode ini sudah habis.', SUDAH: 'Kamu sudah punya hadiah dari kode ini.', TUNGGU: 'Terlalu banyak percobaan. Tunggu 10 menit.', BANNED: 'Akun ini sedang diblokir.', FORMAT: 'Kode 4 sampai 24 huruf atau angka.', LIMIT: 'Isi batas klaim minimal 1.', ADMIN: 'Khusus admin.' };
    const REWARDS = { ring2027: 'Bingkai Tahun Baru 2027', ringfire: 'Ring Api', tier1: 'Badge Perak', tier2: 'Badge Emas', tier3: 'Badge Diamond' };
    const api = async (op, body = {}) => {
        const user = getAuth().currentUser;
        const res = await fetch('/api/redeem/' + op, { method: 'POST', headers: { Authorization: 'Bearer ' + (await user.getIdToken()), 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(ERRORS[out.error] || 'Gagal. Coba lagi.');
        return out;
    };
    function remember() {
        allProfilesMap[uid] = { ...allProfilesMap[uid], ...mine };
        try { localStorage.setItem(cacheKey(), JSON.stringify(mine)); } catch {}
        paintRedeem(); paintRings();
    }
    async function claim(input, button) {
        const code = input.value.trim();
        if (!code) return window.showToast('Isi kodenya dulu.', 'info');
        button.disabled = true;
        try {
            const { reward } = await api('claim', { code });
            if (reward === 'ring2027') { mine.ring2027 = true; mine.ringOn = 'ny2027'; remember(); }
            else if (reward === 'ringfire') { mine.ringOwned = true; mine.ringOn = true; remember(); }
            else if (allProfilesMap[uid]) allProfilesMap[uid].badges = { ...allProfilesMap[uid].badges, [reward]: true };
            window.showToast(`Berhasil klaim: ${REWARDS[reward] || 'hadiah'}.`, 'success');
            input.value = ''; button.disabled = false;
        } catch (e) { window.showToast(e.message, 'error'); button.disabled = false; }
    }
    function paintRedeem() {
        card.hidden = !uid;
        card.innerHTML = '<b class="redeem-tag">Kode Redeem</b><p>Punya kode hadiah? Tukarkan di sini. Kuota tiap kode terbatas.</p>';
        const row = document.createElement('div'); row.className = 'redeem-row';
        const input = document.createElement('input');
        input.className = 'input-field'; input.placeholder = 'Masukkan kode'; input.maxLength = 24; input.autocapitalize = 'characters';
        const go = makeBtn('Klaim', () => claim(input, go), 'btn btn-primary');
        row.append(input, go);
        card.append(row);
    }
    async function wear(value) {
        try { await withTimeout(set(ref(db, `profiles/${uid}/ringOn`), value), 8000); mine.ringOn = value; remember(); }
        catch { window.showToast('Gagal menyimpan ring.', 'error'); }
    }
    function openInventory() {
        const { inner } = makeOverlay('Koleksi Ring');
        const list = document.createElement('div');
        list.className = 'ring-list';
        inner.append(list);
        const paint = () => {
            list.textContent = '';
            const owned = [['ny2027', 'Bingkai Tahun Baru 2027', mine.ring2027, 'ny2027', 'Hadiah kode redeem'],
                ['fire', 'Ring Api', mine.ringOwned, true, 'Hadiah event akhir 2026']].filter(r => r[2]);
            if (!owned.length) {
                const empty = document.createElement('p'); empty.className = 'ring-empty'; empty.textContent = 'Kamu belum punya ring.';
                list.append(empty);
            }
            owned.forEach(([type, title, , value, note]) => {
                const box = document.createElement('div'); box.className = 'ring-item';
                const img = document.createElement('img');
                img.className = 'ring-preview'; img.alt = ''; img.dataset.ringPreview = type;
                img.onload = paintRings; img.src = resolveCreatorInfo(uid, '').avatar;
                const name = document.createElement('b'); name.textContent = title;
                const info = document.createElement('small'); info.textContent = note;
                const on = ringOf(mine) === type;
                const btn = makeBtn(on ? 'Lepas' : 'Pasang', async () => { btn.disabled = true; await wear(on ? false : value); paint(); }, on ? 'btn btn-secondary' : 'btn btn-primary');
                box.append(img, name, info, btn);
                list.append(box);
            });
            requestAnimationFrame(paintRings);
        };
        paint();
        ready.then(paint);
    }
    const open = makeBtn('Koleksi Ring', openInventory, 'btn ring-open');

    // Panel admin: buat kode redeem
    const admin = document.createElement('div');
    admin.className = 'redeem-card';
    admin.innerHTML = '<b class="redeem-tag">Kode Redeem</b><p>Pilih hadiahnya. Satu akun satu kali per kode.</p><div class="reward-pick" data-reward></div><label>Kode<input class="input-field" data-code maxlength="24" placeholder="Contoh: TAHUNBARU27"></label><label>Batas akun yang bisa klaim<input class="input-field" data-max type="number" min="1" value="47" inputmode="numeric"></label><label>Berlaku berapa hari (0 = tanpa batas)<input class="input-field" data-days type="number" min="0" value="0" inputmode="numeric"></label><button type="button" class="btn btn-primary" data-create>Simpan kode</button><div data-list></div>';
    document.getElementById('admin-panel-pengaturan')?.prepend(admin);
    let reward = 'ring2027';
    const pick = admin.querySelector('[data-reward]');
    Object.entries(REWARDS).forEach(([key, label]) => {
        const b = makeBtn(label, () => { reward = key; [...pick.children].forEach(x => x.classList.toggle('on', x === b)); }, 'reward-chip' + (key === reward ? ' on' : ''));
        pick.append(b);
    });
    const paintCodes = (codes) => {
        const list = admin.querySelector('[data-list]');
        list.textContent = codes.length ? '' : 'Belum ada kode.';
        codes.forEach(c => {
            const row = document.createElement('div'); row.className = 'code-row';
            const info = document.createElement('div');
            const name = document.createElement('b'); name.textContent = c.code;
            const sub = document.createElement('small'); sub.textContent = `${REWARDS[c.reward] || REWARDS.ring2027} \u2022 Diklaim ${c.used}/${c.max}` + (c.until ? ` \u2022 sampai ${formatShortDateOnly(c.until)}` : '');
            info.append(name, sub);
            row.append(info, makeBtn('Hapus', async () => { try { paintCodes((await api('remove', { code: c.code })).codes); } catch (e) { window.showToast(e.message, 'error'); } }, 'btn btn-secondary'));
            list.append(row);
        });
    };
    const loadCodes = () => { if (getAuth().currentUser) api('list').then(o => paintCodes(o.codes)).catch(() => {}); };
    document.addEventListener('click', (e) => { if (e.target.closest?.('[data-admin-tab="pengaturan"]')) loadCodes(); });
    admin.querySelector('[data-create]').onclick = async () => {
        const val = (k) => admin.querySelector(`[data-${k}]`).value;
        try { paintCodes((await api('create', { code: val('code'), max: val('max'), days: val('days'), reward })).codes); window.showToast('Kode disimpan.', 'success'); }
        catch (e) { window.showToast(e.message, 'error'); }
    };

    // Privasi akun
    const mail = document.getElementById('privacy-email'), show = document.getElementById('privacy-show'), reset = document.getElementById('privacy-reset');
    let email = '', visible = false;
    const paintMail = () => {
        if (!mail) return;
        mail.textContent = !email ? '-' : visible ? email : email.replace(/^(.{2}).*(@.*)$/, '$1*****$2');
        show.textContent = visible ? 'Sembunyikan' : 'Tampilkan';
    };
    if (show) show.onclick = () => { visible = !visible; paintMail(); };
    if (reset) reset.onclick = async () => {
        if (!email) return;
        reset.disabled = true;
        try { await window.sendResetMail(email); window.showModalAlert(`Link reset password sudah dikirim ke ${email}. Periksa kotak masuk atau folder Spam.`); }
        catch (e) { window.showModalAlert('Gagal mengirim: ' + (e?.message || '')); }
        setTimeout(() => { reset.disabled = false; }, 60000);
    };

    onAuthStateChanged(getAuth(), async (user) => {
        uid = user?.uid || ''; mine = {}; email = user?.email || ''; visible = false; paintMail();
        const ways = (user?.providerData || []).map(p => p.providerId);
        const hasPass = ways.includes('password');
        const method = document.getElementById('privacy-method');
        if (method) method.textContent = [ways.includes('google.com') && 'Google', hasPass && 'Email dan password'].filter(Boolean).join(' + ') || '-';
        document.getElementById('privacy-change')?.classList.toggle('hidden', !hasPass);
        if (reset) reset.textContent = hasPass ? 'Lupa password? Kirim link reset' : 'Buat password lewat email';
        open.remove(); card.hidden = true;
        if (!uid) return;
        stats?.before(open);
        try { mine = JSON.parse(localStorage.getItem(cacheKey())) || {}; } catch {}
        paintRedeem(); // tampil dulu, data server menyusul
        const read = (k) => get(ref(db, `profiles/${user.uid}/${k}`));
        ready = withTimeout(Promise.all([read('ringOwned'), read('ringOn'), read('ring2027')]), 6000)
            .then(([owned, on, ny]) => { if (uid === user.uid) { mine = { ringOwned: owned.val() || '', ringOn: on.val() || false, ring2027: ny.val() === true }; remember(); } })
            .catch(() => {});
    });
})();

// PENGGUNA AKTIF
(async () => {
    const { onDisconnect } = await import('./db-client.js');
    const bar = document.createElement('div');
    bar.className = 'online-bar'; bar.hidden = true;
    document.getElementById('category-filter-container')?.before(bar);
    onValue(ref(db, '.info/connected'), (snap) => {
        const user = getAuth().currentUser;
        if (!snap.val() || !user) return;
        const me = ref(db, `presence/${user.uid}`);
        onDisconnect(me).remove().then(() => set(me, { at: Date.now() })).catch(() => {});
    });
    onAuthStateChanged(getAuth(), (user) => {
        if (user) set(ref(db, `presence/${user.uid}`), { at: Date.now() }).then(() => onDisconnect(ref(db, `presence/${user.uid}`)).remove()).catch(() => {});
    });
    // keluar dari layar = langsung hilang dari daftar online, kembali = langsung muncul
    document.addEventListener('visibilitychange', () => {
        const u = getAuth().currentUser;
        if (u) set(ref(db, `presence/${u.uid}`), document.hidden ? null : { at: Date.now() }).catch(() => {});
    });
    let shown = '';
    const signOutBtn = document.getElementById('menu-profile-logout') || document.querySelector('[onclick*="logout" i]');
    signOutBtn?.addEventListener('click', () => { const u = getAuth().currentUser; if (u) set(ref(db, `presence/${u.uid}`), null).catch(() => {}); }, true);
    onValue(query(ref(db, 'presence'), limitToLast(100)), async (snap) => {
        const uids = Object.keys(snap.val() || {}).sort();
        if (uids.join() === shown) return;
        shown = uids.join();
        const faces = await Promise.all(uids.slice(0, 5).map(async (uid) => {
            if (!allProfilesMap[uid]) {
                const p = await get(ref(db, `profiles/${uid}`)).catch(() => null);
                if (p?.exists()) allProfilesMap[uid] = p.val();
            }
            return resolveCreatorInfo(uid, 'pengguna').avatar;
        }));
        bar.hidden = !uids.length;
        bar.textContent = '';
        faces.forEach(src => { const img = document.createElement('img'); img.src = src; img.alt = ''; bar.append(img); });
        const label = document.createElement('span');
        label.textContent = `${uids.length >= 100 ? '100+' : uids.length} ${t('pengguna aktif', 'users online')}`;
        bar.append(label);
    }, () => {});
})();

// ambil statistik begitu sesi siap
onAuthStateChanged(getAuth(), (user) => { if (user) setTimeout(updateMyProfileStats, 300); });


// ---------- buka item/artikel dari link yang dibagikan ----------
(() => {
    const q = new URLSearchParams(location.search);
    const hash = /^#item\/([^/?#]+)/.exec(location.hash);
    const itemId = q.get('item') || hash?.[1];
    const articleId = q.get('article');
    if (!itemId && !articleId) return;
    let tries = 0;
    const open = async () => {
        const home = document.getElementById('screen-home');
        if (!home || home.classList.contains('hidden')) { if (++tries < 400) setTimeout(open, 300); return; }
        history.replaceState(null, '', '/#home');
        try {
            if (articleId) {
                await loadArticlesAndCoversOnce().catch(() => {});
                window.openArticleReader(articleId);
                return;
            }
            let item = globalAllItems.find(i => String(i.id) === String(itemId));
            if (!item) {
                const snap = await withTimeout(get(ref(db, `items_public/${itemId}`)), 10000);
                item = snap.exists() && normalizeDynamicItem(itemId, snap.val());
                if (item) upsertDynamicItemLive(item, false);
            }
            if (!item) window.showToast(t('Item ini sudah tidak tersedia.', 'This item is no longer available.'), 'info');
            else window.openDetail(item.id);
        } catch {
            window.showToast(t('Gagal membuka link.', 'Could not open the link.'), 'error');
        }
    };
    setTimeout(open, 600);
})();

// ---------- menu bawah bersembunyi saat menggulir ke bawah ----------
(() => {
    let last = window.scrollY;
    window.addEventListener('scroll', () => {
        const y = window.scrollY, nav = document.getElementById('main-bottom-nav');
        if (Math.abs(y - last) < 10) return;
        nav?.classList.toggle('nav-scrolled', y > last && y > 120);
        last = y;
    }, { passive: true });
    document.getElementById('main-bottom-nav')?.addEventListener('focusin', (e) => e.currentTarget.classList.remove('nav-scrolled'));
})();

// ---------- layar penuh di browser HP (tombol navigasi muncul lagi dengan swipe) ----------
window.toggleFullscreen = () => {
    window.closeAllDrawers();
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => window.showToast(t('Layar penuh tidak didukung.', 'Full screen is not supported.'), 'info'));
};
if (!document.fullscreenEnabled) document.getElementById('drawer-fullscreen')?.remove();
