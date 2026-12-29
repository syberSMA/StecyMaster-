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
const errorText = (e) => ({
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
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const left = (at) => {
  const m = Math.max(1, Math.ceil((at - Date.now()) / 60000));
  return m >= 1440 ? Math.ceil(m / 1440) + t(' hari', ' d') : m >= 60 ? `${Math.floor(m / 60)}${t('j', 'h')} ${m % 60}m` : m + 'm';
};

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
  img.src = u.avatar;
  img.alt = '';
  img.onerror = () => img.replaceWith(el('span', 'sc-avatar', (u.username || '?')[0].toUpperCase()));
  return img;
};
const row = (u, sub, ...actions) => {
  const r = el('div', 'sc-row');
  const text = el('div', 'sc-row-text');
  text.append(el('b', null, u.username), el('small', null, sub));
  r.append(avatar(u), text, ...actions);
  return r;
};
const profileOf = (uid) => () => { closeChat(); window.openPublicProfile(uid); };
const followBack = (uid) => async (e) => {
  e.stopPropagation();
  try { await set(ref(null, `follows/${uid}/${data.me}`), true); note = ''; } catch { note = errorText(new Error('NET')); }
  await sync(); render(true);
};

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
  text.append(el('b', null, title), el('small', null, sub));
  r.append(icon, text);
  if (count) r.append(el('span', 'sc-count', count > 99 ? '99+' : count));
  r.onclick = onTap;
  return r;
};

let listBox, search;
function buildList() {
  const add = btn('sc-mini', t('Cari', 'Search'), () => { searching = !searching; search.hidden = !searching; results = []; query = ''; search.value = ''; fillList(); if (searching) search.focus(); });
  head.replaceChildren(el('h2', null, t('Kotak Masuk', 'Inbox')), add);
  search = el('input', 'sc-search');
  search.placeholder = t('Cari username untuk difollow…', 'Search a username to follow…');
  search.value = query;
  search.hidden = !searching;
  let wait;
  search.oninput = () => {
    query = search.value;
    clearTimeout(wait);
    wait = setTimeout(async () => {
      try { results = (await api('search', { q: query })).users; } catch (e) { note = errorText(e); }
      fillList();
    }, 450);
  };
  listBox = el('div');
  body.replaceChildren(search, listBox);
  foot.replaceChildren();
  foot.hidden = true;
}
function fillList() {
  const out = [];
  if (note) out.push(el('p', 'sc-note', note));
  for (const u of results) out.push(line(avatar(u), u.username, t('Ketuk untuk lihat profil & follow', 'Tap to view profile & follow'), profileOf(u.uid)));
  const followers = window.stecyFollowers || [];
  out.push(line(circle('pink', '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/>'), t('Notifikasi', 'Notifications'),
    notifUnread ? t(`${notifUnread} notifikasi baru`, `${notifUnread} new notifications`) : followers.length ? t(`@${followers[0].name} mengikuti Anda`, `@${followers[0].name} follows you`) : t('Balasan, status item, pengikut', 'Replies, item status, followers'),
    () => go('notif'), notifUnread));
  if (window.Notification && Notification.permission !== 'granted') {
    out.push(line(circle('dark', '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>'), t('Aktifkan notifikasi HP', 'Turn on phone alerts'), t('Pesan baru muncul walau web ditutup', 'Get messages even when the site is closed'), enablePush));
  }
  const g = data.group;
  if (g) {
    const preview = g.last ? (g.last.sender === data.me ? t('Kamu', 'You') : g.last.name) + ': ' + g.last.text : t('Ngobrol bareng semua pengguna', 'Chat with everyone');
    const r = line(avatar({ username: 'S', avatar: GROUP_AVATAR }), groupName(), preview, () => openChat('group'), g.unread);
    if (g.last) r.querySelector('.sc-row-text').append(el('i', null, when(g.last.at)));
    if (g.unread) r.classList.add('new');
    out.push(r);
  }
  const ok = [...data.friends].sort((x, y) => (y.last?.at || 0) - (x.last?.at || 0));
  for (const f of ok) {
    const preview = f.last ? (f.last.sender === data.me ? t('Kamu: ', 'You: ') : '') + f.last.text : ago(f.seen);
    const r = line(avatar(f), f.username, preview, () => openChat(f.uid), f.unread);
    if (f.last) r.querySelector('.sc-row-text').append(el('i', null, when(f.last.at)));
    if (ago(f.seen) === 'online') r.classList.add('on');
    if (f.unread) r.classList.add('new');
    out.push(r);
  }
  const waiting = data.followback || [];
  if (waiting.length) out.push(el('h3', null, t('Mengikuti kamu', 'Follows you')));
  for (const u of waiting) {
    const r = row(u, t('Follow balik supaya bisa chat', 'Follow back to chat'), btn('sc-mini dark', t('Follback', 'Follow back'), followBack(u.uid)));
    r.classList.add('tap');
    r.onclick = profileOf(u.uid);
    out.push(r);
  }
  if (!ok.length && !waiting.length && !results.length) out.push(el('p', 'sc-note', t('Saling follow dengan pengguna lain untuk mulai chat.', 'Follow each other to start chatting.')));
  listBox.replaceChildren(...out);
}

// ---------- daftar notifikasi ----------
function buildNotifs() {
  head.replaceChildren(btn('sc-back', '←', back), el('h2', null, t('Notifikasi', 'Notifications')));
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
const select = (cls, options, value, onChange) => {
  const s = el('select', cls);
  for (const [v, label] of options) { const o = el('option', null, label); o.value = v; s.append(o); }
  s.value = value;
  s.onchange = () => onChange(s.value);
  return s;
};
const run = async (op, body) => {
  try { await api(op, body); note = ''; } catch (e) { note = errorText(e); }
  shownCount = -1;
  await sync();
};
function composer(op, max) {
  input = el('textarea', 'sc-input');
  input.rows = 1;
  input.maxLength = max;
  input.placeholder = t('Tulis pesan…', 'Type a message…');
  const field = input;
  const send = btn('sc-send', '➤', async () => {
    const text = field.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    field.value = '';
    try { await api(op, { uid: peer, text }); note = ''; await sync(); }
    catch (e) { field.value = text; note = errorText(e); render(); }
    send.disabled = false;
    field.focus();
  });
  field.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer:fine)').matches) { e.preventDefault(); send.click(); } };
  foot.replaceChildren(field, send);
  foot.hidden = false;
}
let shownRole = '';
function buildGroup() {
  const g = data.group || { mode: 'all', ttl: 24 };
  shownRole = g.mode + g.admin;
  const title = el('div', 'sc-title');
  status = el('small');
  title.append(el('b', null, groupName()), status);
  head.replaceChildren(btn('sc-back', '←', back), avatar({ username: 'S', avatar: GROUP_AVATAR }), title);
  timerText = el('p', 'sc-timer');
  thread = el('div', 'sc-thread');
  const tools = el('div', 'sc-admin');
  if (g.admin) {
    tools.append(
      select('sc-ttl', [['all', t('Semua bisa chat', 'Everyone can chat')], ['admin', t('Hanya admin', 'Admins only')]], g.mode, (mode) => run('gset', { mode })),
      select('sc-ttl', TTLS.map(([v, id, eng]) => [v, '⏱ ' + t(id, eng)]), g.ttl, (hours) => run('gset', { hours: Number(hours) })),
      btn('sc-mini', '🗑', () => { if (confirm(t('Hapus semua chat grup?', 'Delete all group messages?'))) run('gclear', {}); })
    );
  }
  body.replaceChildren(tools, timerText, thread);
  if (g.mode === 'all' || g.admin) composer('gsend', 300);
  else { foot.replaceChildren(el('p', 'sc-locked', t('Hanya admin yang bisa mengirim pesan', 'Only admins can send messages'))); foot.hidden = false; }
  shownCount = -1;
}
function buildThread() {
  const f = data.friends.find((x) => x.uid === peer) || { uid: peer, username: '…' };
  const title = el('div', 'sc-title');
  status = el('small');
  title.append(el('b', null, f.username), status);
  const ttl = select('sc-ttl', TTLS.map(([v, id, eng]) => [v, '⏱ ' + t(id, eng)]), info?.ttl || 24, (hours) => run('ttl', { uid: peer, hours: Number(hours) }));
  ttl.title = t('Reset chat otomatis', 'Auto reset chat');
  const del = btn('sc-mini', '🗑', () => { if (confirm(t('Hapus semua chat ini?', 'Delete all messages?'))) { messages = []; run('clear', { uid: peer }); } });
  head.replaceChildren(btn('sc-back', '←', back), avatar(f), title, ttl, del);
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
  const key = peer + ':' + messages.length + ':' + read + ':' + (messages.at(-1)?.id || 0);
  if (key === shownCount) return;
  shownCount = key;
  const bottom = body.scrollHeight - body.scrollTop - body.clientHeight < 90;
  thread.replaceChildren(...messages.map((m) => {
    const mine = m.sender === data.me;
    const bubble = el('div', 'sc-bubble' + (mine ? ' mine' : ''));
    if (group) {
      const who = info?.people?.[m.sender] || { username: 'User' };
      if (!mine) {
        const name = el('b', 'sc-who', who.username + (who.admin ? ' • Admin' : ''));
        name.onclick = profileOf(m.sender);
        bubble.append(name);
      }
      if (data.group?.admin) bubble.oncontextmenu = (e) => { e.preventDefault(); if (confirm(t('Hapus pesan ini?', 'Delete this message?'))) run('gdel', { id: m.id }); };
    }
    bubble.append(el('span', null, m.text), el('small', null, clock(m.at) + (mine && !group ? (m.id <= read ? ' ✓✓' : ' ✓') : '')));
    return bubble;
  }));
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
  } else if (view === 'notif') {
    if (changed) buildNotifs();
  } else {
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
    const res = await api('sync', asked ? { uid: asked, after: messages.at(-1)?.id || 0, seen: seenGroup() } : { seen: seenGroup() });
    data = res;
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
// berhenti mengecek kalau layar dibiarkan lebih dari 5 menit (hemat kuota)
let touched = Date.now();
for (const type of ['pointerdown', 'keydown', 'scroll']) addEventListener(type, () => { touched = Date.now(); }, { passive: true, capture: true });
function schedule() {
  clearTimeout(timer);
  const wait = isOpen ? (peer ? 6000 : 20000) : 120000;
  timer = setTimeout(async () => { if (!document.hidden && Date.now() - touched < 300000) await sync(); schedule(); }, wait);
}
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
window.addEventListener('popstate', (e) => {
  if (!isOpen) return;
  e.stopImmediatePropagation();
  if (peer || view !== 'list') { peer = null; view = 'list'; messages = []; info = null; render(true); sync(); schedule(); }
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
