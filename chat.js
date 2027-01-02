// Chat teman (tampilan). Teks saja, isi chat direset berkala.
import { getAuth } from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js';
import { ref, set } from './db-client.js';

const GROUP_AVATAR = 'https://files.catbox.moe/f7cz1u.png';
const groupName = () => t('Komunitas StecyMaster', 'StecyMaster Community');
const seenGroup = () => { try { return Number(localStorage.getItem('sc_group_seen')) || 0; } catch { return 0; } };

const en = () => { try { return localStorage.getItem('lang') === 'en' || document.documentElement.lang === 'en'; } catch { return false; } };
const t = (id, eng) => (en() ? eng : id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const btn = (cls, text, fn) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = fn; return b; };

let auth, data = { friends: [] }, peer = null, messages = [], info = null, isOpen = false, timer, busy = false, again = false, results = [], query = '', note = '';

async function api(op, body = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('LOGIN');
  const res = await fetch('/api/chat/' + op, { method: 'POST', headers: { Authorization: 'Bearer ' + (await user.getIdToken()) }, body: JSON.stringify(body), cache: 'no-store' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'NET');
  return json;
}
const errorText = (e) => /^MUTED:/.test(e.message) ? t(`Kamu dijeda karena spam. Bisa chat lagi dalam ${left(Number(e.message.slice(6)))}.`, `Muted for spamming. You can chat again in ${left(Number(e.message.slice(6)))}.`) : ({
  SLOW_DOWN: t('Terlalu cepat, tunggu sebentar.', 'Too fast, wait a moment.'),
  NOT_FRIEND: t('Kalian harus saling follow dulu.', 'You need to follow each other first.'),
  ADMIN_ONLY: t('Hanya admin yang bisa mengirim di grup.', 'Only admins can send in this group.'),
  BANNED: t('Akun kamu sedang diblokir.', 'Your account is banned.')
}[e.message] || t('Gagal, cek koneksi lalu coba lagi.', 'Failed, check your connection and retry.'));

const ago = (at) => {
  if (!at) return t('belum pernah aktif di chat', 'not seen in chat yet');
  const m = Math.floor((Date.now() - at) / 60000);
  if (m < 3) return t('online', 'online');
  const span = m < 60 ? m + t(' menit', ' min') : m < 1440 ? Math.floor(m / 60) + t(' jam', ' h') : Math.floor(m / 1440) + t(' hari', ' d');
  return t(`terakhir aktif ${span} lalu`, `last seen ${span} ago`);
};
const clock = (at) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const day = (at) => {
  const d = new Date(at).toDateString(), now = Date.now();
  if (d === new Date(now).toDateString()) return t('Hari ini', 'Today');
  if (d === new Date(now - 86400000).toDateString()) return t('Kemarin', 'Yesterday');
  return new Date(at).toLocaleDateString(en() ? 'en-GB' : 'id-ID', { day: 'numeric', month: 'long' });
};
const left = (at) => {
  const m = Math.max(1, Math.ceil((at - Date.now()) / 60000));
  return m >= 1440 ? Math.ceil(m / 1440) + t(' hari', ' d') : m >= 60 ? `${Math.floor(m / 60)}${t('j', 'h')} ${m % 60}m` : m + 'm';
};

// ---------- ikon, menu pilihan, dan konfirmasi buatan sendiri ----------
const PATHS = {
  back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>',
  clock: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M9 2h6"/>',
  people: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M16 4a4 4 0 0 1 0 8M22 21c0-3-2-5-4-5.5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  reply: '<path d="M10 8 4 13l6 5v-3c5 0 8 1 10 4 0-7-4-9-10-9z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-5-5"/>',
  reply: '<path d="M9 17l-5-5 5-5"/><path d="M4 12h10a6 6 0 0 1 6 6v1"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
  eraser: '<path d="M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M8 12h8"/>',
  sticker: '<path d="M20 12a8 8 0 1 1-8-8v4a4 4 0 0 0 4 4z"/><path d="M12 4l8 8M8.5 14.5c1 1.2 2.5 1.5 4 1"/>',
  check: '<path d="M4 12l5 5L20 6"/>',
  read: '<path d="M2 12l5 5L17 7M11 16l1 1L22 7"/>'
};
const icon = (name, cls = '') => {
  const s = el('span', 'sc-ic ' + cls);
  s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;
  return s;
};
const iconBtn = (cls, name, label, fn) => { const b = btn(cls, null, fn); b.append(icon(name)); b.setAttribute('aria-label', label); return b; };
let sheetBox = null;
const closeSheet = () => { sheetBox?.remove(); sheetBox = null; };
function sheet(title, items) {
  closeSheet();
  sheetBox = el('div', 'sc-sheet');
  sheetBox.onclick = (e) => { if (e.target === sheetBox) closeSheet(); };
  const card = el('div', 'sc-sheet-card');
  card.append(el('h4', null, title));
  for (const item of items) {
    const b = btn('sc-option' + (item.on ? ' on' : '') + (item.danger ? ' danger' : ''), null, () => { closeSheet(); item.run?.(); });
    if (item.icon) b.append(icon(item.icon, 'sc-opt-ic ' + (item.tone || '')));
    b.append(el('span', null, item.label));
    if (item.on) b.append(icon('check'));
    card.append(b);
  }
  sheetBox.append(card);
  panel.append(sheetBox);
}
const ask = (title, yes, run) => sheet(title, [{ label: yes, danger: true, run }, { label: t('Batal', 'Cancel') }]);
function picker(iconName, title, options, value, onPick) {
  const chip = btn('sc-ttl', null, () => sheet(title, options.map(([v, label]) => ({ label, on: String(v) === String(chip.dataset.value), run: () => { chip.set(v); onPick(v); } }))));
  const text = el('span');
  chip.append(icon(iconName), text);
  chip.set = (v) => { chip.dataset.value = v; text.textContent = options.find((o) => String(o[0]) === String(v))?.[1] || ''; };
  chip.set(value);
  return chip;
}

// ---------- kerangka ----------
const panel = el('section', 'sc-panel');
const head = el('header', 'sc-head'), body = el('div', 'sc-body'), foot = el('footer', 'sc-foot');
panel.append(head, body, foot);
panel.hidden = true;
document.body.append(panel);
const navBtn = () => document.getElementById('nav-btn-inbox');
let view = 'list', notifUnread = 0, searching = false, navMemo = null;

const avatar = (u) => {
  if (!u.avatar) return el('span', 'sc-avatar', (u.username || '?')[0].toUpperCase());
  const img = el('img', 'sc-avatar');
  img.dataset.ring = window.stecyRing?.(u) || '';
  img.dataset.tier = window.stecyTier?.(u) || '';
  img.src = u.avatar;
  img.alt = '';
  img.onerror = () => img.replaceWith(el('span', 'sc-avatar', (u.username || '?')[0].toUpperCase()));
  return img;
};
const badges = (u) => { const s = el('span', 'sc-badges'); s.innerHTML = window.stecyBadges?.(u) || ''; return s; };
// nama + badge; kalau string biasa (grup) dibiarkan
const nameTag = (u) => { const b = el('b', 'sc-name'); b.append(el('span', null, u.username), badges(u)); return b; };
const row = (u, sub, ...actions) => {
  const r = el('div', 'sc-row');
  const text = el('div', 'sc-row-text');
  text.append(nameTag(u), el('small', null, sub));
  r.append(avatar(u), text, ...actions);
  return r;
};
const profileOf = (uid) => () => { closeChat(); window.openPublicProfile(uid); };
const followBack = (uid) => async (e) => {
  e.stopPropagation();
  try { await set(ref(null, `follows/${uid}/${data.me}`), true); note = ''; } catch { note = errorText(new Error('NET')); }
  await sync(); render(true);
};

// ---------- centang biru, sembunyikan pesan ----------
const verified = () => { const s = el('span', 'sc-verified'); s.title = 'Verified'; s.innerHTML = '<svg viewBox="0 0 24 24"><path class="bg" d="M12 1l2.6 2.2 3.4-.3 1 3.3 3 1.8-1.3 3.1 1.3 3.2-3 1.8-1 3.3-3.4-.3L12 21.3l-2.6-2.2-3.4.3-1-3.3-3-1.8L3.3 11 2 7.9l3-1.8 1-3.3 3.4.3z" transform="translate(0 1)"/><path class="tick" d="M7.5 12.3l3 3 6-6.2"/></svg>'; return s; };
const named = (name) => { const b = el('b', 'sc-named'); b.append(el('span', null, name), verified()); return b; };
const hidden = () => { try { return new Set(JSON.parse(localStorage.getItem('sc_hidden')) || []); } catch { return new Set(); } };
const hide = (key) => { try { localStorage.setItem('sc_hidden', JSON.stringify([...hidden(), key].slice(-500))); } catch {} };
let replyTo = null, replyBar = null;
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
// Tambah stiker baru: taruh stiker-N.webp di root web lalu naikkan angka ini
const STICKERS = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`[stiker:${i + 1}]`, `/stiker-${i + 1}.webp`]));
const recentStickers = () => { try { return JSON.parse(localStorage.getItem('sc_recent_stickers') || '[]').filter((k) => STICKERS[k]); } catch { return []; } };
const useSticker = (token) => { try { localStorage.setItem('sc_recent_stickers', JSON.stringify([token, ...recentStickers().filter((k) => k !== token)].slice(0, 8))); } catch {} };
const TIER_NAMES = ['', 'Perak', 'Emas', 'Diamond'];
const pretty = (text) => (STICKERS[text] || /^\[stiker:\d{1,3}\]$/.test(text) ? t('Stiker', 'Sticker') : text);
const canSend = () => peer !== 'group' || Boolean(data.group?.admin) || data.group?.mode === 'all';
const startReply = (m, name) => { replyTo = { id: m.id, name, text: pretty(m.text).slice(0, 90) }; showReply(); input?.focus(); };
const react = (m, emoji) => run('react', { uid: peer, id: m.id, emoji });
// geser ke kanan untuk balas, tahan (atau klik kanan) untuk reaksi dan menu
function gestures(target, m, name, mine) {
  let x = 0, y = 0, dx = 0, hold = 0, mode = '';
  const open = () => { mode = 'held'; navigator.vibrate?.(15); menu(m, name, mine); };
  const reset = () => { clearTimeout(hold); target.style.transform = ''; target.classList.remove('swiping', 'ready'); };
  target.addEventListener('touchstart', (e) => { x = e.touches[0].clientX; y = e.touches[0].clientY; dx = 0; mode = ''; clearTimeout(hold); hold = setTimeout(open, 450); }, { passive: true });
  target.addEventListener('touchmove', (e) => {
    const mx = e.touches[0].clientX - x, my = e.touches[0].clientY - y;
    if (Math.abs(mx) > 9 || Math.abs(my) > 9) clearTimeout(hold);
    if (!mode && Math.abs(my) > 14 && Math.abs(my) > Math.abs(mx) * 1.2) mode = 'scroll';
    if (!mode && mx > 8 && mx > Math.abs(my) && canSend()) { mode = 'swipe'; target.classList.add('swiping'); }
    if (mode !== 'swipe') return;
    if (e.cancelable) e.preventDefault(); // geser ini milik balas pesan, bukan milik browser
    e.stopPropagation();
    dx = Math.max(0, Math.min(mx, 80));
    target.style.transform = `translateX(${dx}px)`;
    target.classList.toggle('ready', dx > 44);
  }, { passive: false });
  target.addEventListener('touchend', (e) => {
    if (mode === 'held') e.preventDefault(); // jangan sampai jari mengklik menu yang baru muncul
    else if (mode === 'swipe' && dx > 44) { navigator.vibrate?.(10); startReply(m, name); }
    reset();
  });
  target.addEventListener('touchcancel', reset);
  target.oncontextmenu = (e) => { e.preventDefault(); clearTimeout(hold); if (mode !== 'held') open(); };
}
function showReply() {
  if (!replyBar) return;
  replyBar.hidden = !replyTo;
  if (!replyTo) return;
  const text = el('div');
  text.append(el('b', null, replyTo.name), el('span', null, replyTo.text));
  replyBar.replaceChildren(text, iconBtn('sc-x', 'close', t('Batal', 'Cancel'), () => { replyTo = null; showReply(); }));
}
const copy = (text) => navigator.clipboard?.writeText(text).catch(() => {});
const full = (at) => (at ? `${day(at)} ${clock(at)}` : '-');
const person = (u, sub, extra) => {
  const b = btn('sc-person', null, () => { closeSheet(); profileOf(u.uid)(); });
  const text = el('div');
  text.append(nameTag(u), el('small', null, sub));
  b.append(avatar(u), text, ...(extra ? [el('em', null, extra)] : []));
  return b;
};
async function showInfo(m) {
  try {
    const group = peer === 'group';
    const r = await api(group ? 'ginfo' : 'info', { uid: peer, id: m.id });
    const nodes = [el('p', 'sc-info-msg', pretty(m.text).slice(0, 160))];
    const head2 = (label) => nodes.push(el('p', 'sc-info-head', label));
    nodes.push(el('p', 'sc-info-head', t('Terkirim ', 'Sent ') + full(r.at)));
    if (group) {
      head2(t(`Dibaca ${r.readers.length} orang`, `Read by ${r.readers.length}`));
      nodes.push(...r.readers.map((u) => person(u, t('Terakhir baca grup: ', 'Last read the group: ') + full(u.at))));
      if (!r.readers.length) nodes.push(el('p', 'sc-note', t('Belum ada yang membaca.', 'Nobody has read it yet.')));
    } else {
      const f = data.friends.find((x) => x.uid === peer) || { uid: peer, username: '…' };
      head2(r.seen ? t('Sudah dibaca', 'Read') : r.got ? t('Sudah sampai, belum dibaca', 'Delivered, not read') : t('Belum sampai', 'Not delivered'));
      nodes.push(person(f, t('Sampai: ', 'Delivered: ') + full(r.got)), person(f, t('Dibaca: ', 'Read: ') + full(r.seen)));
    }
    if (r.reactions?.length) {
      head2(t('Reaksi', 'Reactions'));
      nodes.push(...r.reactions.map((u) => person(u, u.uid === data.me ? t('Kamu', 'You') : t('Memberi reaksi', 'Reacted'), u.emoji)));
    }
    sheet(t('Info pesan', 'Message info'), []);
    sheetBox.firstChild.append(...nodes);
  } catch (e) { note = errorText(e); render(); }
}
function menu(m, name, mine) {
  const group = peer === 'group', admin = Boolean(data.group?.admin);
  const items = [];
  if (canSend()) items.push({ icon: 'reply', label: t('Balas', 'Reply'), run: () => startReply(m, name) });
  if (!STICKERS[m.text]) items.push({ icon: 'copy', label: t('Salin teks', 'Copy text'), run: () => copy(m.text) });
  if (mine || (group && admin)) items.push({ icon: 'info', label: t('Info pesan', 'Message info'), run: () => showInfo(m) });
  items.push({ icon: 'eraser', label: t('Hapus untuk saya', 'Delete for me'), run: () => { hide(`${peer}:${m.id}`); render(); } });
  if (mine || (group && admin)) items.push({ icon: 'trash', label: t('Hapus untuk semua', 'Delete for everyone'), danger: true, run: () => { messages = messages.filter((x) => x.id !== m.id); run(group ? 'gdel' : 'del', { uid: peer, id: m.id }); } });
  sheet(t('Pesan', 'Message'), items);
  const bar = el('div', 'sc-reacts');
  const mineNow = info?.reacts?.[m.id]?.mine;
  bar.append(...REACTIONS.map((emoji) => btn(emoji === mineNow ? 'on' : '', emoji, () => { closeSheet(); react(m, emoji); })));
  sheetBox.firstChild.querySelector('h4').replaceWith(bar);
}

// ---------- kotak masuk ----------
const when = (at) => {
  const m = Math.floor((Date.now() - at) / 60000);
  return m < 1 ? t('baru', 'now') : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + t('j', 'h') : new Date(at).toLocaleDateString(en() ? 'en-GB' : 'id-ID', { day: 'numeric', month: 'short' });
};
const circle = (cls, path) => {
  const c = el('span', 'sc-circle ' + cls);
  c.innerHTML = `<svg viewBox="0 0 24 24">${path}</svg>`;
  return c;
};
const line = (icon, title, sub, onTap, count) => {
  const r = el('div', 'sc-row tap');
  const text = el('div', 'sc-row-text');
  text.append(typeof title === 'string' ? el('b', null, title) : title, el('small', null, sub));
  r.append(icon, text);
  if (count) r.append(el('span', 'sc-count', count > 99 ? '99+' : count));
  r.onclick = onTap;
  return r;
};

// kartu chat pemilik badge punya warna sendiri
function tierCard(row, user) {
  const tier = window.stecyTier?.(user);
  if (tier) row.classList.add('tier', 'tier-' + tier);
  return row;
}

let listBox, search, filter = 'all';
function buildList() {
  head.replaceChildren(el('h2', null, t('Kotak Masuk', 'Inbox')));
  const box = el('label', 'sc-searchbox');
  search = el('input', 'sc-search');
  search.placeholder = t('Cari chat atau username', 'Search chats or usernames');
  search.value = query;
  box.append(icon('search'), search);
  let wait;
  search.oninput = () => {
    query = search.value;
    clearTimeout(wait);
    if (query.trim().length < 2) results = [];
    fillList();
    wait = setTimeout(async () => {
      if (query.trim().length < 2) return;
      try { results = (await api('search', { q: query })).users; } catch (e) { note = errorText(e); }
      fillList();
    }, 450);
  };
  const chips = el('div', 'sc-chips');
  chips.append(...[['all', t('Semua', 'All')], ['unread', t('Belum dibaca', 'Unread')], ['group', t('Grup', 'Groups')]].map(([key, label]) => {
    const chip = btn('sc-chip' + (filter === key ? ' on' : ''), label, () => { filter = key; chips.querySelectorAll('.sc-chip').forEach((n) => n.classList.toggle('on', n === chip)); fillList(); });
    return chip;
  }));
  listBox = el('div', 'sc-list');
  body.replaceChildren(box, chips, listBox);
  foot.replaceChildren();
  foot.hidden = true;
}
function fillList() {
  const out = [];
  const q = query.trim().toLowerCase();
  const match = (name) => !q || String(name).toLowerCase().includes(q);
  if (note) out.push(el('p', 'sc-note', note));
  const followers = window.stecyFollowers || [];
  if (!q && filter !== 'group' && (filter === 'all' || notifUnread)) {
    out.push(line(circle('pink', '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/>'), t('Notifikasi', 'Notifications'),
      notifUnread ? t(`${notifUnread} notifikasi baru`, `${notifUnread} new notifications`) : followers.length ? t(`@${followers[0].name} mengikuti Anda`, `@${followers[0].name} follows you`) : t('Balasan, status item, pengikut', 'Replies, item status, followers'),
      () => go('notif'), notifUnread));
  }
  if (!q && filter === 'all' && window.Notification && Notification.permission !== 'granted') {
    out.push(line(circle('dark', '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>'), t('Aktifkan notifikasi HP', 'Turn on phone alerts'), t('Pesan baru muncul walau web ditutup', 'Get messages even when the site is closed'), enablePush));
  }
  const lastLine = (last, prefix) => prefix + pretty(last.text);
  const g = data.group;
  if (g && match(groupName()) && (filter !== 'unread' || g.unread)) {
    const preview = g.last ? lastLine(g.last, (g.last.sender === data.me ? t('Kamu', 'You') : g.last.name) + ': ') : t('Ngobrol bareng semua pengguna', 'Chat with everyone');
    const r = line(avatar({ username: 'S', avatar: GROUP_AVATAR }), groupName(), preview, () => openChat('group'), g.unread);
    r.querySelector('b').replaceWith(named(groupName()));
    if (g.last) r.querySelector('.sc-row-text').append(el('i', null, when(g.last.at)));
    if (g.unread) r.classList.add('new');
    out.push(r);
  }
  const ok = [...data.friends].sort((x, y) => (y.last?.at || 0) - (x.last?.at || 0));
  for (const f of ok) {
    if (filter === 'group' || !match(f.username) || (filter === 'unread' && !f.unread)) continue;
    const preview = f.last ? lastLine(f.last, f.last.sender === data.me ? t('Kamu: ', 'You: ') : '') : ago(f.seen);
    const r = line(avatar(f), nameTag(f), preview, () => openChat(f.uid), f.unread);
    tierCard(r, f);
    if (f.last) r.querySelector('.sc-row-text').append(el('i', null, when(f.last.at)));
    if (ago(f.seen) === 'online') r.classList.add('on');
    if (f.unread) r.classList.add('new');
    out.push(r);
  }
  const found = q ? results.filter((u) => !ok.some((f) => f.uid === u.uid)) : [];
  if (found.length) out.push(el('h3', null, t('Pengguna lain', 'Other users')));
  for (const u of found) out.push(tierCard(line(avatar(u), nameTag(u), t('Ketuk untuk lihat profil & follow', 'Tap to view profile & follow'), profileOf(u.uid)), u));
  const waiting = filter === 'all' && !q ? data.followback || [] : [];
  if (waiting.length) out.push(el('h3', null, t('Mengikuti kamu', 'Follows you')));
  for (const u of waiting) {
    const r = row(u, t('Follow balik supaya bisa chat', 'Follow back to chat'), btn('sc-mini dark', t('Follback', 'Follow back'), followBack(u.uid)));
    r.classList.add('tap');
    r.onclick = profileOf(u.uid);
    out.push(r);
  }
  if (!ok.length && !waiting.length && !q && filter === 'all') {
    const empty = el('div', 'sc-empty');
    empty.append(el('b', null, t('Belum ada teman chat', 'No chat friends yet')), el('span', null, t('Saling follow dengan pengguna lain untuk mulai chat.', 'Follow each other to start chatting.')),
      btn('sc-mini dark', t('Cari teman', 'Find friends'), () => search.focus()));
    out.push(empty);
  }
  if (!out.length) out.push(el('p', 'sc-note', t('Tidak ada yang cocok.', 'Nothing found.')));
  // sebelum data pertama datang: kerangka berkilau, bukan layar kosong
  if (data.full === undefined && !q && !note) {
    const wait = el('div', 'sk-rows');
    wait.innerHTML = '<div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div><div class="sk-row"><i class="sh sk-dot"></i><span><i class="sh"></i><i class="sh"></i></span></div>';
    listBox.replaceChildren(wait);
    return;
  }
  listBox.replaceChildren(...out);
}

// ---------- daftar notifikasi ----------
function buildNotifs() {
  head.replaceChildren(iconBtn('sc-back', 'back', t('Kembali', 'Back'), back), el('h2', null, t('Notifikasi', 'Notifications')));
  const followers = el('div', 'sc-followers');
  for (const f of (window.stecyFollowers || []).slice(0, 10)) {
    followers.append(line(avatar({ username: f.name, avatar: f.avatar }), '@' + f.name, t('mulai mengikuti Anda', 'started following you'), () => { closeChat(); window.openPublicProfile(f.uid); }));
  }
  const list = el('div');
  list.id = 'sc-notif-list';
  list.addEventListener('click', (e) => { if (e.target.closest('.notif-card')) setTimeout(closeChat, 0); });
  body.replaceChildren(followers, list);
  foot.replaceChildren();
  foot.hidden = true;
  window.renderNotificationsUI?.();
  setTimeout(() => window.markAllNotificationsRead?.(true), 700);
}

// ---------- percakapan ----------
let thread, status, timerText, input, shownPeer, shownCount = -1;
const TTLS = [[1, '1 jam', '1 h'], [24, '24 jam', '24 h'], [72, '3 hari', '3 d'], [168, '7 hari', '7 d']];
let ttlChip = null, modeChip = null;
const ttlOptions = () => TTLS.map(([v, id, eng]) => [v, t(id, eng)]);
const run = async (op, body) => {
  try { await api(op, body); note = ''; } catch (e) { note = errorText(e); }
  shownCount = -1;
  await sync();
};
let coolUntil = 0, typedAt = 0, sentAt = 0;
function composer(op, max) {
  input = el('textarea', 'sc-input');
  input.rows = 1;
  input.maxLength = max;
  input.placeholder = t('Tulis pesan…', 'Type a message…');
  const field = input;
  const send = iconBtn('sc-send', 'send', t('Kirim', 'Send'), async () => {
    const text = field.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    send.classList.add('wait');
    field.value = '';
    field.style.height = '';
    // grup: tombol berputar selama jeda 3 detik (admin tidak kena jeda)
    if (op === 'gsend' && !data.group?.admin) coolUntil = Date.now() + 3200;
    const quoted = replyTo;
    replyTo = null; showReply();
    try { await api(op, { uid: peer, text, reply: quoted?.id }); note = ''; typedAt = 0; sentAt = Date.now(); await sync(); schedule(); }
    catch (e) { field.value = text; replyTo = quoted; showReply(); note = errorText(e); coolUntil = 0; render(); }
    setTimeout(() => { send.disabled = false; send.classList.remove('wait'); }, Math.max(0, coolUntil - Date.now()));
  });
  if (coolUntil > Date.now()) {
    send.disabled = true;
    send.classList.add('wait');
    setTimeout(() => { send.disabled = false; send.classList.remove('wait'); }, coolUntil - Date.now());
  }
  field.oninput = () => {
    if (field.value.trim() && Date.now() - typedAt > 4000) { typedAt = Date.now(); api('typing', { uid: peer }).catch(() => {}); }
  };
  send.onpointerdown = (e) => e.preventDefault(); // keyboard tetap terbuka
  field.addEventListener('input', () => { field.style.height = 'auto'; field.style.height = Math.min(90, field.scrollHeight + 4) + 'px'; });
  field.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer:fine)').matches) { e.preventDefault(); send.click(); } };
  typingBox = el('div', 'sc-typing');
  typingBox.hidden = true;
  replyBar = el('div', 'sc-reply');
  const tray = el('div', 'sc-stickers');
  tray.hidden = true;
  const tabs = el('div', 'sc-sticker-tabs'), grid = el('div', 'sc-sticker-grid');
  const tile = ([token, src]) => {
    const b = btn('', null, async () => {
      if (tray.dataset.busy) return;
      tray.dataset.busy = '1';
      tray.hidden = true;
      useSticker(token);
      const quoted = replyTo;
      replyTo = null; showReply();
      try { await api(op, { uid: peer, text: token, reply: quoted?.id }); note = ''; await sync(); }
      catch (e) { replyTo = quoted; showReply(); note = errorText(e); render(); }
      delete tray.dataset.busy;
    });
    const img = el('img'); img.src = src; img.alt = t('Stiker', 'Sticker'); img.loading = 'lazy';
    b.append(img);
    return b;
  };
  let tab = recentStickers().length ? 'recent' : 'all';
  const fill = () => {
    const list = tab === 'recent' ? recentStickers().map((k) => [k, STICKERS[k]]) : Object.entries(STICKERS);
    grid.replaceChildren(...(list.length ? list.map(tile) : [el('p', null, t('Belum ada stiker yang dipakai.', 'No stickers used yet.'))]));
    tabs.replaceChildren(...[['recent', t('Terakhir', 'Recent')], ['all', t(`Semua (${Object.keys(STICKERS).length})`, `All (${Object.keys(STICKERS).length})`)]]
      .map(([key, label]) => btn(tab === key ? 'on' : '', label, () => { tab = key; fill(); })));
    grid.scrollTop = 0;
  };
  fill();
  tray.append(tabs, grid);
  const stick = iconBtn('sc-stick', 'sticker', t('Stiker', 'Stickers'), () => { tray.hidden = !tray.hidden; if (!tray.hidden) fill(); });
  foot.replaceChildren(typingBox, replyBar, tray, stick, field, send);
  foot.hidden = false;
  showReply();
}
let typingBox = null;
function showTyping() {
  const names = info?.typing || [];
  if (!typingBox) return;
  typingBox.hidden = !names.length;
  if (!names.length) return;
  const text = names.length > 2 ? t(`${names.length} orang sedang mengetik`, `${names.length} people are typing`)
    : t(`${names.join(' dan ')} sedang mengetik`, `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} typing`);
  if (typingBox.dataset.text === text) return;
  typingBox.dataset.text = text;
  const dots = el('span', 'sc-dots');
  dots.append(el('i'), el('i'), el('i'));
  typingBox.replaceChildren(el('span', null, text), dots);
}
let shownRole = '';
function buildGroup() {
  const g = data.group || { mode: 'all', ttl: 24 };
  shownRole = g.mode + g.admin;
  const title = el('div', 'sc-title');
  status = el('small');
  title.append(named(groupName()), status);
  head.replaceChildren(iconBtn('sc-back', 'back', t('Kembali', 'Back'), back), avatar({ username: 'S', avatar: GROUP_AVATAR }), title);
  timerText = el('p', 'sc-timer');
  thread = el('div', 'sc-thread');
  const tools = el('div', 'sc-admin');
  ttlChip = modeChip = null;
  if (g.admin) {
    modeChip = picker('people', t('Siapa yang bisa chat', 'Who can chat'), [['all', t('Semua bisa chat', 'Everyone can chat')], ['admin', t('Hanya admin', 'Admins only')]], g.mode, (mode) => run('gset', { mode }));
    ttlChip = picker('clock', t('Reset chat otomatis', 'Auto reset chat'), ttlOptions(), g.ttl, (hours) => run('gset', { hours: Number(hours) }));
    tools.append(modeChip, ttlChip, iconBtn('sc-mini', 'trash', t('Hapus semua', 'Delete all'), () => ask(t('Hapus semua chat grup?', 'Delete all group messages?'), t('Hapus semua', 'Delete all'), () => run('gclear', {}))));
  }
  body.replaceChildren(tools, timerText, thread);
  if (g.mode === 'all' || g.admin) composer('gsend', 300);
  else { typingBox = null; foot.replaceChildren(el('p', 'sc-locked', t('Hanya admin yang bisa mengirim pesan', 'Only admins can send messages'))); foot.hidden = false; }
  shownCount = -1;
}
function buildThread() {
  const f = data.friends.find((x) => x.uid === peer) || { uid: peer, username: '…' };
  const title = el('div', 'sc-title');
  status = el('small');
  title.append(nameTag(f), status);
  title.onclick = profileOf(f.uid);
  ttlChip = picker('clock', t('Reset chat otomatis', 'Auto reset chat'), ttlOptions(), info?.ttl || 24, (hours) => run('ttl', { uid: peer, hours: Number(hours) }));
  const del = iconBtn('sc-mini', 'trash', t('Hapus chat', 'Delete chat'), () => ask(t('Hapus semua chat ini?', 'Delete all messages?'), t('Hapus', 'Delete'), () => { messages = []; run('clear', { uid: peer }); }));
  head.replaceChildren(iconBtn('sc-back', 'back', t('Kembali', 'Back'), back), avatar(f), title, ttlChip, del);
  timerText = el('p', 'sc-timer');
  thread = el('div', 'sc-thread');
  body.replaceChildren(timerText, thread);
  composer('send', 500);
  shownCount = -1;
}
function fillThread() {
  const group = peer === 'group';
  const f = data.friends.find((x) => x.uid === peer);
  if (f) status.textContent = ago(f.seen);
  if (group) status.textContent = data.group?.mode === 'admin' ? t('Hanya admin yang bisa chat', 'Admins only') : t('Semua pengguna', 'Everyone');
  timerText.textContent = note || (info?.resetAt ? t(`Semua chat direset dalam ${left(info.resetAt)}`, `All messages reset in ${left(info.resetAt)}`) : t('Belum ada pesan. Hitung mundur mulai dari pesan pertama.', 'No messages yet. The countdown starts with the first one.'));
  const read = info?.peerRead || 0;
  if (ttlChip && info?.ttl) ttlChip.set(info.ttl);
  if (input) input.maxLength = data.max || 500;
  if (modeChip && data.group) modeChip.set(data.group.mode);
  showTyping();
  const delivered = info?.peerDelivered || 0;
  const gone = hidden();
  const key = gone.size + ':' + peer + ':' + messages.length + ':' + read + ':' + delivered + ':' + (messages.at(-1)?.id || 0) + ':' + JSON.stringify(info?.reacts || {});
  if (key === shownCount) return;
  shownCount = key;
  const bottom = body.scrollHeight - body.scrollTop - body.clientHeight < 90;
  let lastDay = '';
  thread.replaceChildren(...messages.filter((m) => !gone.has(`${peer}:${m.id}`)).flatMap((m) => {
    const label = day(m.at);
    const sep = label === lastDay ? [] : [el('p', 'sc-day', label)];
    lastDay = label;
    return [...sep, draw(m)];
  }));
  function draw(m) {
    const mine = m.sender === data.me;
    const sticker = STICKERS[m.text];
    const bubble = el('div', 'sc-bubble' + (mine ? ' mine' : '') + (sticker ? ' sticker' : ''));
    const meta = el('small', null, clock(m.at));
    if (mine) meta.append(icon(group || m.id <= delivered || m.id <= read ? 'read' : 'check', 'sc-tick' + (m.id <= read ? ' seen' : '')));
    let quote = null;
    if (m.quote) {
      try {
        const q = JSON.parse(m.quote);
        quote = el('div', 'sc-quote');
        quote.append(el('b', null, q.n), el('span', null, pretty(q.t)));
        quote.onclick = (e) => { e.stopPropagation(); const target = thread.querySelector(`[data-id="${Number(m.reply_to)}"]`); target?.scrollIntoView({ block: 'center', behavior: 'smooth' }); target?.classList.add('flash'); setTimeout(() => target?.classList.remove('flash'), 1200); };
      } catch {}
    }
    bubble.dataset.id = m.id;
    const who = group ? info?.people?.[m.sender] || { username: 'User' } : data.friends.find((x) => x.uid === peer) || { username: 'User' };
    const name = mine ? t('Kamu', 'You') : who.username;
    let content = el('span', null, m.text);
    if (sticker) {
      content = el('img', 'sc-sticker');
      content.src = sticker;
      content.alt = t('Stiker', 'Sticker');
      content.onload = () => { if (bottom) body.scrollTop = body.scrollHeight; };
    }
    if (group && !mine) {
      const label = el('b', 'sc-who', who.username);
      if (who.admin) label.append(el('em', null, 'Admin'));
      else if (who.tier) { label.append(el('em', 'sc-tier', TIER_NAMES[who.tier])); label.classList.add('tier' + who.tier); bubble.classList.add('tier' + who.tier); }
      label.append(badges(who));
      label.onclick = (e) => { e.stopPropagation(); profileOf(m.sender)(); };
      bubble.append(label);
    }
    bubble.append(...(quote ? [quote] : []), content, meta);
    const reacted = info?.reacts?.[m.id];
    const column = el('div', 'sc-col');
    column.append(bubble);
    if (reacted) {
      const chips = el('div', 'sc-reacted');
      chips.append(...Object.entries(reacted.n).map(([emoji, n]) => btn(emoji === reacted.mine ? 'on' : '', n > 1 ? `${emoji} ${n}` : emoji, () => react(m, emoji))));
      column.append(chips);
    }
    const row = el('div', 'sc-msg' + (mine ? ' mine' : ''));
    const before = messages[messages.indexOf(m) - 1];
    if (before && before.sender !== m.sender) row.classList.add('turn');
    if (group && !mine) {
      const face = avatar(who);
      face.onclick = (e) => { e.stopPropagation(); profileOf(m.sender)(); };
      row.append(face);
    }
    row.append(column);
    gestures(row, m, name, mine);
    return row;
  }
  if (bottom || messages.at(-1)?.sender === data.me) body.scrollTop = body.scrollHeight;
}

function badge() {
  const n = notifUnread + data.friends.reduce((sum, f) => sum + f.unread, 0);
  const button = navBtn();
  if (!button) return;
  if (n) button.dataset.badge = n > 99 ? '99+' : n;
  else delete button.dataset.badge;
}
function render(rebuild) {
  badge();
  if (!isOpen) return;
  const now = peer || view;
  panel.classList.toggle('thread', Boolean(peer));
  document.body.classList.toggle('sc-thread-open', Boolean(peer));
  const changed = rebuild || shownPeer !== now;
  shownPeer = now;
  if (peer) {
    if (peer === 'group') { if (changed || shownRole !== data.group?.mode + data.group?.admin) buildGroup(); }
    else if (changed) buildThread();
    fillThread();
    fit();
  } else if (view === 'notif') {
    fit();
    if (changed) buildNotifs();
  } else {
    fit();
    if (changed) buildList();
    fillList();
  }
}
const go = (next) => { view = next; history.pushState({ sc: next }, ''); render(true); body.scrollTop = 0; };
const back = () => history.back();

async function sync() {
  if (!auth.currentUser) return;
  if (busy) { again = true; return; }
  busy = true;
  const asked = isOpen ? peer : null;
  try {
    const lite = !!asked && data.full === asked && ++liteRuns % 10 !== 0;
    const res = await api('sync', asked ? { uid: asked, after: messages.at(-1)?.id || 0, seen: seenGroup(), lite } : { seen: seenGroup() });
    if (res.lite) {
      res.friends = (data.friends || []).map((f) => res.friends.find((x) => x.uid === f.uid) || f);
      res.waiting = data.waiting;
      res.followback = data.followback;
    }
    data = { ...res, full: asked };
    const stamp = `${res.open?.messages?.length || 0}:${(res.open?.typing || []).length}:${res.open?.peerRead || 0}`;
    if ((res.open?.messages?.length && res.open.messages.at(-1).id !== messages.at(-1)?.id) || res.open?.typing?.length || stamp !== lastStamp) liveAt = Date.now();
    lastStamp = stamp;
    if (asked && asked === peer) {
      if (!res.open) peer = null;
      else {
        // timer habis atau chat dihapus: kosongkan yang lama
        if (info?.resetAt && info.resetAt !== res.open.resetAt && Date.now() >= info.resetAt) messages = [];
        if (info?.resetAt && !res.open.resetAt) messages = [];
        if (res.open.ids) { const alive = new Set(res.open.ids); messages = messages.filter((m) => alive.has(m.id)); }
        info = { ...res.open, people: { ...info?.people, ...res.open.people } };
        const have = new Set(messages.map((m) => m.id));
        messages = messages.concat(res.open.messages.filter((m) => !have.has(m.id)));
        if (asked === 'group' && messages.length) {
          try { localStorage.setItem('sc_group_seen', messages.at(-1).id); } catch {}
          data.group.unread = 0;
        }
      }
    }
    render();
  } catch {}
  busy = false;
  if (again) { again = false; await sync(); }
}
let liteRuns = 0, liveAt = Date.now(), lastStamp = '';
// berhenti mengecek kalau layar dibiarkan lebih dari 5 menit (hemat kuota)
let touched = Date.now();
for (const type of ['pointerdown', 'keydown', 'scroll']) addEventListener(type, () => { touched = Date.now(); }, { passive: true, capture: true });
function schedule() {
  clearTimeout(timer);
  const quiet = Date.now() - Math.max(liveAt, sentAt);
  // obrolan sepi: pengecekan diperlambat supaya kuota server tidak habis
  const wait = isOpen ? (peer ? (quiet < 45000 ? 3000 : quiet < 180000 ? 6000 : 10000) : 20000) : 120000;
  timer = setTimeout(async () => { if (!document.hidden && Date.now() - touched < 300000) await sync(); schedule(); }, wait);
}
function fit() {
  const vv = window.visualViewport;
  panel.style.height = '';
  if (!vv || !isOpen || !peer) { panel.style.top = panel.style.bottom = ''; return; }
  const bottom = body.scrollHeight - body.scrollTop - body.clientHeight < 90;
  // bagian layar yang ketutup keyboard (0 kalau browser sudah mengecilkan halamannya sendiri)
  const cover = Math.max(0, window.innerHeight - vv.height - vv.offsetTop), z = window.uiZoom || 1;
  panel.style.top = vv.offsetTop > 1 ? vv.offsetTop / z + 'px' : '';
  panel.style.bottom = cover > 1 ? cover / z + 'px' : '';
  if (bottom || document.activeElement === input) body.scrollTop = body.scrollHeight;
}
window.addEventListener('resize', fit);
document.addEventListener('focusin', (e) => { if (panel.contains(e.target)) [120, 350, 700].forEach((ms) => setTimeout(fit, ms)); });
document.addEventListener('focusout', (e) => { if (panel.contains(e.target)) setTimeout(fit, 250); });
window.visualViewport?.addEventListener('resize', fit);
window.visualViewport?.addEventListener('scroll', fit);
function markNav() {
  const nav = document.getElementById('main-bottom-nav'), slider = document.getElementById('bottom-nav-slider');
  if (!nav || navMemo) return;
  navMemo = { active: nav.querySelector('.nav-item.active'), transform: slider?.style.transform, opacity: slider?.style.opacity };
  nav.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('active', n === navBtn()));
  if (slider) { slider.style.transform = 'translateX(200%)'; slider.style.opacity = '1'; }
}
function restoreNav() {
  const slider = document.getElementById('bottom-nav-slider');
  if (!navMemo) return;
  navBtn()?.classList.remove('active');
  navMemo.active?.classList.add('active');
  if (slider) { slider.style.transform = navMemo.transform; slider.style.opacity = navMemo.opacity; }
  navMemo = null;
}
async function openChat(uid = null) {
  if (!auth?.currentUser) return window.requireLoginAndSwitch?.('screen-profile');
  if (!isOpen) history.pushState({ sc: 'list' }, '');
  if (uid && uid !== peer) history.pushState({ sc: uid }, '');
  peer = uid;
  view = 'list';
  messages = [];
  info = null;
  note = '';
  replyTo = null;
  isOpen = true;
  panel.hidden = false;
  document.body.classList.add('sc-open');
  markNav();
  render(true);
  await sync();
  if (peer) body.scrollTop = body.scrollHeight;
  schedule();
}
function closeChat() {
  if (!isOpen) return;
  closeSheet();
  isOpen = false;
  peer = null;
  view = 'list';
  searching = false;
  panel.hidden = true;
  body.replaceChildren();
  shownPeer = undefined;
  document.body.classList.remove('sc-open', 'sc-thread-open');
  restoreNav();
  schedule();
}
window.openFriendChat = () => openChat();
// pesan dari panel admin ke pengunggah
window.stecyAdminChat = (uid, text) => api('send', { uid, text });
window.addEventListener('popstate', (e) => {
  if (!isOpen) return;
  e.stopImmediatePropagation();
  closeSheet();
  if (peer || view !== 'list') { replyTo = null; note = ''; peer = null; view = 'list'; messages = []; info = null; render(true); sync(); schedule(); }
  else closeChat();
}, true);
// pindah menu lain menutup kotak masuk
document.addEventListener('click', (e) => {
  const item = e.target.closest?.('#main-bottom-nav .nav-item');
  if (item && item.id !== 'nav-btn-inbox') closeChat();
}, true);
window.addEventListener('stecy:notifs', (e) => { notifUnread = e.detail.unread; badge(); if (isOpen && !peer && view === 'list') fillList(); });

// ---------- notifikasi ----------
async function enablePush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) throw new Error('UNSUPPORTED');
    if ((await Notification.requestPermission()) !== 'granted') { note = t('Izin notifikasi ditolak. Aktifkan lewat pengaturan situs di browser.', 'Notifications are blocked. Allow them in the browser site settings.'); return fillList(); }
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const { key } = await (await fetch('/api/chat/key')).json();
    const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw }));
    await api('subscribe', { sub: sub.toJSON() });
    note = t('Notifikasi chat aktif di HP ini.', 'Chat notifications are on for this device.');
  } catch (e) {
    note = e.message === 'UNSUPPORTED'
      ? t('Browser ini tidak mendukung notifikasi. Buka situs di Chrome.', 'This browser has no notification support. Open the site in Chrome.')
      : t('Gagal mengaktifkan notifikasi. Coba di Chrome.', 'Could not enable notifications. Try Chrome.');
  }
  fillList();
}
async function dropPush() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    await sub?.unsubscribe();
  } catch {}
}

const deepLink = new URLSearchParams(location.search).get('chat');
let linked = false, lastUid = null;
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'open-chat') openChat(e.data.uid || null); });
// sisa riwayat chat AI yang sudah dihapus
try { Object.keys(localStorage).filter((k) => k.startsWith('sc_ai_')).forEach((k) => localStorage.removeItem(k)); } catch {}
setTimeout(() => {
  auth = getAuth();
  auth.onIdTokenChanged((user) => {
    const uid = user?.uid || null;
    if (lastUid && uid !== lastUid) { data = { friends: [] }; notifUnread = 0; closeChat(); badge(); if (!uid) dropPush(); }
    if (uid === lastUid) return;
    lastUid = uid;
    if (!uid) return;
    sync().then(() => { if (deepLink && !linked) { linked = true; openChat(deepLink); } });
    schedule();
  });
}, 0);
document.addEventListener('visibilitychange', () => { if (!document.hidden && auth?.currentUser) sync(); });
