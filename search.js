// Saran pencarian + koreksi salah ketik.
const en = () => { try { return localStorage.getItem('lang') === 'en'; } catch { return false; } };
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const CATEGORIES = ['Mod', 'Texture', 'Map', 'Launcher', 'Plugin Server', 'MCPE and Craftman', 'Server'];

// jarak edit (termasuk huruf tertukar), cukup sampai batas kecil
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev2 = [], prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}
// seberapa cocok kata ketikan dengan sebuah kata (0 = pas di awal)
function score(q, word) {
  if (word.startsWith(q)) return 0;
  if (q.length >= 3 && word.includes(q)) return 1;
  if (q.length < 2) return 9;
  const limit = q.length >= 6 ? 2 : 1;
  const d = Math.min(distance(q, word), distance(q, word.slice(0, q.length)));
  return d <= limit ? 1 + d : 9;
}

export function suggest(query, items) {
  const q = norm(query);
  if (!q) return { matches: [], fix: null };
  const parts = q.split(' ');
  const words = new Map();
  for (const c of CATEGORIES) words.set(c.toLowerCase(), { count: 1000, category: c });
  for (const item of items) for (const w of norm(item.title).split(' ')) {
    if (w.length < 2) continue;
    const entry = words.get(w) || { count: 0 };
    entry.count++;
    words.set(w, entry);
  }
  const matches = items
    .map((item) => {
      const title = norm(item.title), list = title.split(' ');
      const total = title.startsWith(q) ? -1 : parts.reduce((sum, p) => sum + Math.min(...list.map((w) => score(p, w))), 0);
      return { item, total };
    })
    .filter((m) => m.total < 3 * parts.length)
    .sort((a, b) => a.total - b.total || (b.item.downloadCount || 0) - (a.item.downloadCount || 0))
    .slice(0, 5)
    .map((m) => m.item);
  // koreksi hanya kalau ketikan bukan awalan kata yang dikenal
  let changed = false;
  const fixed = parts.map((p) => {
    if (p.length < 3 || [...words.keys()].some((w) => w.startsWith(p))) return p;
    let best = null;
    for (const [w, info] of words) {
      const d = distance(p, w);
      if (d <= (p.length >= 6 ? 2 : 1) && (!best || d < best.d || (d === best.d && info.count > best.count))) best = { w, d, count: info.count };
    }
    if (!best) return p;
    changed = true;
    return best.w;
  });
  const fix = changed ? { text: fixed.join(' '), category: words.get(fixed.join(' '))?.category || null } : null;
  return { matches, fix };
}

if (typeof document !== 'undefined') {
  const input = document.getElementById('search-input');
  const host = input?.closest('.search-container');
  if (host) {
    const box = document.createElement('div');
    box.className = 'search-suggest';
    box.hidden = true;
    host.after(box);
    input.setAttribute('autocomplete', 'off');
    const make = (cls, text, run) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = text;
      b.onpointerdown = (e) => e.preventDefault(); // keyboard tidak menutup duluan
      b.onclick = () => { box.hidden = true; input.blur(); run(); };
      return b;
    };
    const search = (text) => { input.value = text; window.handleSearch(text); };
    let wait;
    const show = () => {
      clearTimeout(wait);
      wait = setTimeout(() => {
        const { matches, fix } = suggest(input.value, window.getCatalog?.() || []);
        const out = [];
        if (fix) out.push(make('suggest-fix', (en() ? 'Did you mean: ' : 'Mungkin yang Anda maksud: ') + fix.text, () => {
          if (fix.category) { search(''); window.setCategoryFilter(fix.category); } else search(fix.text);
        }));
        for (const item of matches) {
          const b = make('suggest-item', item.title, () => {
            if (item.category === 'Server') { search(''); window.setCategoryFilter('Server'); } else window.openDetail(item.id);
          });
          const tag = document.createElement('small');
          tag.textContent = item.category || '';
          b.append(tag);
          out.push(b);
        }
        box.replaceChildren(...out);
        box.hidden = !out.length || document.activeElement !== input;
      }, 120);
    };
    input.addEventListener('input', show);
    input.addEventListener('focus', show);
    // katalog lengkap datang belakangan: segarkan saran
    window.addEventListener('stecy:catalog', () => { if (document.activeElement === input) show(); });
    input.addEventListener('blur', () => { box.hidden = true; });
  }
}
