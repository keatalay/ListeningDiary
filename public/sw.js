'use strict';
// Offline mode for phones (and any browser using the diary over HTTPS).
//
// Pages and data come from the diary Mac whenever it answers. When it doesn't
// (away from home), Add a Listen still opens from this phone's copy: search
// covers the diary's albums (copied while connected) and MusicBrainz, and
// listens wait in an outbox on the phone until the diary Mac answers again.
// The same idea as src/outbox.js for connected Macs. Only registered on
// HTTPS (common.js): browsers allow service workers on secure pages only.
const VERSION = '__VERSION__';
const SHELL = 'fermata-shell-' + VERSION;
const DATA = 'fermata-data';  // outbox and the copy of the diary's albums; kept across versions
const SHELL_FILES = ['/add', '/common.js', '/style.css', '/favicon.svg', '/manifest.webmanifest', '/apple-touch-icon.png', '/icons/icon-192.png'];
const KEEP_API = ['/api/formats', '/api/genres', '/api/settings'];
const NETWORK_TIMEOUT_MS = 6000;
const ALBUMS_EVERY_MS = 30 * 60 * 1000;

self.addEventListener('install', e => {
  e.waitUntil(fillShell().catch(() => {}).then(() => self.skipWaiting()));
});

// Only real pages and files go in the copy: never a redirect to /pair (an
// unpaired phone), which would leave Add a Listen showing the pairing page
// away from home. Files missing now are filled in once the phone is paired.
const keepable = res => res && res.ok && !res.redirected && res.type === 'basic';
let shellComplete = false;
async function fillShell() {
  const cache = await caches.open(SHELL);
  const got = await Promise.all(SHELL_FILES.map(async u => {
    if (await cache.match(u)) return true;
    const res = await fetch(new Request(u, { credentials: 'same-origin', redirect: 'manual' })).catch(() => null);
    if (!keepable(res)) return false;
    await cache.put(u, res);
    return true;
  }));
  shellComplete = got.every(Boolean);
}
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('fermata-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// ---- Small stores in the Cache API ---------------------------------------------
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function getData(key, fallback) {
  const r = await (await caches.open(DATA)).match(key);
  return r ? r.json() : fallback;
}
async function putData(key, value) { await (await caches.open(DATA)).put(key, json(value)); }
// One change at a time, so two quick saves can't lose one another.
let lock = Promise.resolve();
function withOutbox(fn) {
  const run = lock.then(async () => { const list = await getData('/__outbox', []); const out = await fn(list); await putData('/__outbox', list); return out; });
  lock = run.catch(() => {});
  return run;
}
async function tell(msg) { for (const c of await self.clients.matchAll()) c.postMessage(msg); }

// ---- Network ------------------------------------------------------------------
// Page loads get a time limit, so a phone away from home falls back to the
// saved Add a Listen quickly. (A race rather than an AbortSignal: a page
// navigation's request can't be given new options.) Data calls get none: some,
// like album details from MusicBrainz, are slow even at home, and when the
// diary Mac is out of reach they fail quickly by themselves.
function network(req, timeoutMs = 0) {
  if (!timeoutMs) return fetch(req);
  let t;
  const late = new Promise((_, reject) => { t = setTimeout(() => reject(new TypeError('timed out')), timeoutMs); });
  return Promise.race([fetch(req), late]).finally(() => clearTimeout(t));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname === '/api/events' || url.pathname === '/sw.js') return;
  if (req.method === 'POST' && url.pathname === '/api/manual-listens') return e.respondWith(addListen(req));
  if (req.method === 'DELETE' && /^\/api\/manual-listens\/ob-/.test(url.pathname)) return e.respondWith(removeQueued(url.pathname.split('/').pop()));
  if (req.method !== 'GET') return;
  // Only what Add a Listen needs offline goes through here; everything else
  // (artwork, other files) goes straight to the network as without this worker.
  if (!(req.mode === 'navigate' || url.pathname.startsWith('/api/') || SHELL_FILES.includes(url.pathname))) return;
  const answer = get(req, url);
  e.respondWith(answer.then(r => r.res));
  // Asked for now, while the event is live (Safari refuses it later): once the
  // diary Mac has answered, send what waited and refresh the copies.
  e.waitUntil(answer.then(r => (r.online ? connected() : null)).catch(() => {}));
});

async function get(req, url) {
  let res;
  try { res = await network(req, req.mode === 'navigate' ? NETWORK_TIMEOUT_MS : 0); }
  catch { return { res: await offline(req, url), online: false }; }
  const online = res.ok || res.status === 304;
  try {
    if (keepable(res)) {
      if (SHELL_FILES.includes(url.pathname)) await (await caches.open(SHELL)).put(url.pathname, res.clone());
      if (KEEP_API.includes(url.pathname)) await (await caches.open(DATA)).put(url.pathname, res.clone());
      if (url.pathname === '/api/manual-listens/recent') return { res: await withQueued(res), online };
    }
  } catch { /* storage full or similar: the answer still goes back */ }
  return { res, online };
}

async function offline(req, url) {
  if (req.mode === 'navigate') {
    // Add a Listen is the page that works away from home.
    const add = await caches.match('/add');
    if (!add) return notReady();
    if (url.pathname !== '/add') return Response.redirect(new URL('/add', location.href).href, 302);
    return add;
  }
  const p = url.pathname;
  if (p === '/api/status') {
    const queued = (await getData('/__outbox', [])).length;
    return json({ pending_review: 0, roon: null, now_playing: [], in_progress: [], offline: { diary: 'your diary Mac', device: 'this phone', reachable: false, queued } });
  }
  if (p === '/api/discogs/status') return json({ configured: false, account: null, offline: true });
  if (p === '/api/albums/search') return json(await search(url.searchParams.get('q') || ''));
  if (p === '/api/manual-listens/recent') return json((await getData('/__outbox', [])).slice().reverse().map(row));
  const m = p.match(/^\/api\/albums\/(\d+)$/);
  if (m) {
    const a = (await getData('/__albums', { albums: [] })).albums.find(x => String(x.id) === m[1]);
    return a ? json({ album: a, listens: [], stats: {} }) : json({ error: 'no such album' }, 404);
  }
  const kept = await caches.match(p);
  if (kept) return kept;
  if (p.startsWith('/api/')) return json({ error: 'Not available while the diary Mac can’t be reached.' }, 503);
  return new Response('', { status: 503 });
}

// Nothing saved yet (this home screen app hasn't been opened at home since it
// was added): say so, rather than a browser error.
function notReady() {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Fermata</title><style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;background:#161617;color:#ececec;margin:0;padding:64px 28px}
p{color:#9a9aa0}button{font:inherit;color:#161617;background:#e8805f;border:0;border-radius:10px;padding:10px 18px;margin-top:8px}</style></head>
<body><h1>Can't reach your diary</h1><p>Fermata isn't set up to work away from home on this device yet. Open it once while you're on your home network (and pair it if it asks); after that you can add listens anywhere.</p>
<button onclick="location.reload()">Try Again</button></body></html>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// ---- Search away from home ---------------------------------------------------
const normalize = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
async function search(q) {
  q = q.trim();
  if (q.length < 2) return { results: [], musicbrainz_error: null };
  const words = normalize(q).split(' ').filter(Boolean);
  const local = (await getData('/__albums', { albums: [] })).albums
    .filter(a => { const k = normalize(a.artist + ' ' + a.title); return words.every(w => k.includes(w)); })
    .slice(0, 10).map(a => ({ ...a, listen_count: a.plays || 0, origin: 'library' }));
  let online = [], error = null;
  try {
    const query = `${q} AND (primarytype:album OR primarytype:ep)`;
    const r = await fetch(`https://musicbrainz.org/ws/2/release-group?limit=8&fmt=json&query=${encodeURIComponent(query)}`, { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('MusicBrainz ' + r.status);
    const seen = new Set(local.map(a => normalize(a.artist) + '|' + normalize(a.title)));
    online = ((await r.json())['release-groups'] || []).map(rg => ({
      title: rg.title,
      artist: (rg['artist-credit'] || []).map(c => c.name + (c.joinphrase || '')).join('') || 'Unknown artist',
      year: rg['first-release-date'] ? parseInt(rg['first-release-date'].slice(0, 4), 10) || null : null,
      type: [rg['primary-type'], ...(rg['secondary-types'] || [])].filter(Boolean).join(' + '),
      musicbrainz_release_group_id: rg.id,
      artwork_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
      origin: 'musicbrainz',
    })).filter(r => !seen.has(normalize(r.artist) + '|' + normalize(r.title)));
  } catch (e) { error = e.message || 'offline'; }
  return { results: [...local, ...online], musicbrainz_error: error };
}

// ---- The outbox ----------------------------------------------------------------
const row = e => ({
  id: e.id, queued: true, error: e.error || null, album_id: e.listen.album.id || null,
  album_title: e.album.title, album_artist: e.album.artist, artwork_url: e.album.artwork_url || null,
  listened_at: e.listen.listened_at, format: e.listen.format, service: e.listen.service || null, notes: e.listen.notes || null,
});

async function addListen(req) {
  const body = await req.clone().json().catch(() => null);
  try {
    return await network(req, 15000);
  } catch {
    if (!body || !body.album || !body.format) return json({ error: 'Choose an album and a format.' }, 400);
    const a = body.album;
    let album = { title: a.title || '', artist: a.artist || '', year: a.year || null, artwork_url: a.artwork_url || null };
    if (a.id) {
      const known = (await getData('/__albums', { albums: [] })).albums.find(x => x.id === a.id);
      if (!known) return json({ error: 'album not found' }, 400);
      album = { id: known.id, title: known.title, artist: known.artist, year: known.year, artwork_url: known.artwork_url };
    } else if (!album.title || !album.artist) return json({ error: 'album needs a title and an artist' }, 400);
    // "Today" is the day it was added, not the day it reaches the diary.
    const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    const listen = { ...body, listened_at: body.listened_at || d.toISOString().slice(0, 10) };
    const entry = { id: 'ob-' + crypto.randomUUID(), created_at: new Date().toISOString(), listen, album, error: null };
    await withOutbox(list => { list.push(entry); });
    tell({ type: 'outbox' });
    return json(row(entry), 201);
  }
}

async function removeQueued(id) {
  const found = await withOutbox(list => { const i = list.findIndex(e => e.id === id); if (i >= 0) list.splice(i, 1); return i >= 0; });
  tell({ type: 'outbox' });
  return new Response(null, { status: found ? 204 : 404 });
}

// Online but some listens still wait (or were refused): show them with the rest.
async function withQueued(res) {
  const queued = await getData('/__outbox', []);
  if (!queued.length) return res;
  const rows = await res.clone().json().catch(() => null);
  if (!Array.isArray(rows)) return res;
  return json([...queued.slice().reverse().map(row), ...rows]);
}

// Sends what waited, oldest first; stops when the diary Mac stops answering.
let syncing = null;
function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    let sent = 0;
    for (const e of await getData('/__outbox', [])) {
      if (e.error) continue;
      const post = body => network(new Request('/api/manual-listens', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      let r;
      try {
        r = await post({ ...e.listen, client_id: e.id });
        if (r.status === 400 && e.listen.album.id && e.album.title) {
          const err = await r.clone().json().catch(() => ({}));
          if (/album not found/.test(err.error || '')) r = await post({ ...e.listen, album: { title: e.album.title, artist: e.album.artist, year: e.album.year }, client_id: e.id });
        }
      } catch { break; }
      if (r.ok) { await withOutbox(list => { const i = list.findIndex(x => x.id === e.id); if (i >= 0) list.splice(i, 1); }); sent++; continue; }
      if (r.status === 401 || r.status >= 500) break;
      const err = await r.json().catch(() => ({}));
      await withOutbox(list => { const x = list.find(y => y.id === e.id); if (x) x.error = err.error || 'HTTP ' + r.status; });
    }
    if (sent) tell({ type: 'outbox', sent });
    return sent;
  })().finally(() => { syncing = null; });
  return syncing;
}

// Keeps a copy of the diary's albums for searching away from home.
async function refreshAlbums() {
  const kept = await getData('/__albums', null);
  if (kept && Date.now() - kept.at < ALBUMS_EVERY_MS) return;
  const albums = [];
  for (let offset = 0; offset < 5000; offset += 500) {
    const r = await network(new Request(`/api/albums?sort=recent&limit=500&offset=${offset}`, { credentials: 'same-origin' }));
    if (!r.ok) return;
    const page = await r.json();
    albums.push(...page.map(a => ({ id: a.id, title: a.title, artist: a.artist, year: a.year, plays: a.plays,
      artwork_url: a.artwork_url && !a.artwork_url.startsWith('/') ? a.artwork_url : null })));
    if (page.length < 500) break;
  }
  await putData('/__albums', { at: Date.now(), albums });
}

// At most one round at a time, and not more than every 5 seconds, except
// while the saved copy is incomplete (e.g. just after pairing).
let lastConnected = 0, connecting = null;
function connected() {
  if (connecting) return connecting;
  if (shellComplete && Date.now() - lastConnected < 5000) return Promise.resolve();
  lastConnected = Date.now();
  connecting = (async () => {
    try { await fillShell(); await sync(); await refreshAlbums(); } catch { /* try again next time */ }
  })().finally(() => { connecting = null; });
  return connecting;
}

self.addEventListener('message', e => { if (e.data && e.data.type === 'sync') e.waitUntil(connected()); });
