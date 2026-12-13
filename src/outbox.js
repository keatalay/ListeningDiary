'use strict';
// Offline mode for connected Macs: when the diary Mac can't be reached (a
// laptop away from home, the Mac mini asleep), Add a Listen keeps working.
// Listens wait in a JSON outbox on this Mac (no database here) and are sent
// to the diary Mac as soon as it's reachable again.
//
// Three parts, all used by electron/main.js in connected-Mac mode:
// - createOutbox(file): the queue itself.
// - createOfflineServer(...): a small server on 127.0.0.1 that serves the
//   normal Add a Listen page, saving into the outbox, and searching a copy of
//   the diary's albums (refreshed while connected) plus Discogs/MusicBrainz.
// - syncOutbox(...) and refreshCache(...): talk to the diary Mac.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { FORMATS, parseListenedAt } = require('./routes/manual');

const FORMAT_IDS = new Set(FORMATS.map(f => f.id));
const httpError = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => { if (v == null) return null; const s = String(v).trim(); return s ? s.slice(0, max) : null; };

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
// Write to a temporary file first, so a crash never leaves half a file.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// ---- The queue ---------------------------------------------------------------
// Each entry: { id, created_at, listen: <body for POST /api/manual-listens>,
//   album: { title, artist, year, artwork_url } for showing it, error }.
function createOutbox(file, { onChange = () => {} } = {}) {
  const all = () => readJson(file, []);
  const save = list => { writeJson(file, list); onChange(list); };
  return {
    file,
    list: all,
    count: () => all().length,
    add(listen, album) {
      const entry = { id: 'ob-' + crypto.randomUUID(), created_at: new Date().toISOString(), listen, album, error: null };
      save([...all(), entry]);
      return entry;
    },
    remove(id) {
      const list = all();
      const left = list.filter(e => e.id !== id);
      if (left.length !== list.length) save(left);
      return left.length !== list.length;
    },
    update(id, changes) {
      const list = all();
      const e = list.find(x => x.id === id);
      if (!e) return null;
      Object.assign(e, changes);
      save(list);
      return e;
    },
  };
}

// Checks a listen the way the diary will, so mistakes show now, not at sync.
function readListen(body, now = new Date()) {
  const format = String(body.format || '');
  if (!FORMAT_IDS.has(format)) throw httpError(400, `format must be one of: ${[...FORMAT_IDS].join(', ')}`);
  const a = body.album || {};
  if (!a.id && !(text(a.title, 500) && text(a.artist, 500))) throw httpError(400, 'album needs a title and an artist');
  const listen = {
    album: a,
    // Always a date (or date and time): "today" means the day it was added, not the day it syncs.
    listened_at: parseListenedAt(body.listened_at, now),
    format,
    service: text(body.service, 200),
    notes: text(body.notes, 2000),
  };
  if (body.discogs_release_id) { listen.discogs_release_id = parseInt(body.discogs_release_id, 10) || null; listen.edition = text(body.edition, 300); }
  return listen;
}

// ---- The offline Add a Listen ----------------------------------------------
// opts: { outbox, cacheFile, publicDir, state: () => ({ diary, reachable, diaryUrl }),
//   search: { discogs, musicbrainz } (for tests), log }
function createOfflineServer({ outbox, cacheFile, publicDir = path.join(__dirname, '..', 'public'), state = () => ({}), search = {}, now = () => new Date(), log = () => {} }) {
  const app = express();
  app.use(express.json());
  const cache = () => readJson(cacheFile, { albums: [], genres: [] });

  // The live updates stream: 'changed' when the outbox changes (e.g. synced).
  const clients = new Set();
  const changed = () => { for (const res of clients) res.write(`event: changed\ndata: ${JSON.stringify({ queued: outbox.count() })}\n\n`); };
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  });

  // The same shape as the diary's /api/status, plus what common.js needs to
  // show the offline banner.
  app.get('/api/status', (req, res) => {
    const s = state();
    res.json({ pending_review: 0, roon: null, now_playing: [], in_progress: [],
      offline: { diary: s.diary || 'the diary Mac', device: 'this Mac', reachable: !!s.reachable, diary_url: s.reachable ? s.diaryUrl : null, queued: outbox.count() } });
  });
  app.get('/api/formats', (req, res) => res.json(FORMATS));
  app.get('/api/genres', (req, res) => res.json(cache().genres || []));
  app.get('/api/settings', (req, res) => res.json({ settings: {} }));
  // Version picking and Discogs links need the diary Mac's Discogs account.
  app.get('/api/discogs/status', (req, res) => res.json({ configured: false, account: null, offline: true }));
  app.get('/api/albums/:id', (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next(); // /api/albums/search
    const a = (cache().albums || []).find(x => String(x.id) === req.params.id);
    if (!a) return res.status(404).json({ error: 'no such album' });
    res.json({ album: a, listens: [], stats: {} });
  });

  const normalize = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  app.get('/api/albums/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ results: [], musicbrainz_error: null });
    const words = normalize(q).split(' ').filter(Boolean);
    const local = (cache().albums || [])
      .filter(a => { const k = normalize(a.artist + ' ' + a.title); return words.every(w => k.includes(w)); })
      .slice(0, 10)
      .map(a => ({ ...a, listen_count: a.plays || 0, origin: 'library' }));
    // The internet may still work when the diary Mac doesn't (away from home).
    let remote = [], error = null, source = null;
    const discogs = search.discogs !== undefined ? search.discogs : (require('./discogs').appCredentials() ? qq => require('./discogs').search(qq) : null);
    const mb = search.musicbrainz || (qq => require('./musicbrainz').searchReleaseGroups(qq));
    if (discogs) { try { remote = await discogs(q); source = 'discogs'; } catch (e) { error = e.message; } }
    if (!source) { try { remote = await mb(q); source = 'musicbrainz'; error = null; } catch (e) { error = e.message; } }
    const seen = new Set(local.map(a => normalize(a.artist) + '|' + normalize(a.title)));
    const online = remote.filter(r => !seen.has(normalize(r.artist) + '|' + normalize(r.title))).map(r => ({ ...r, origin: source }));
    res.json({ results: [...local, ...online], musicbrainz_error: error, source });
  });

  const row = e => ({
    id: e.id, queued: true, error: e.error, album_id: e.listen.album.id || null,
    album_title: e.album.title, album_artist: e.album.artist, artwork_url: e.album.artwork_url || null,
    listened_at: e.listen.listened_at, format: e.listen.format, service: e.listen.service, notes: e.listen.notes,
  });
  app.post('/api/manual-listens', (req, res, next) => {
    try {
      const listen = readListen(req.body || {}, now());
      const a = listen.album;
      // For showing it here; a library album (sent by id) comes from the copy of the diary's albums.
      const known = a.id ? (cache().albums || []).find(x => x.id === a.id) : null;
      if (a.id && !known) throw httpError(400, 'album not found');
      const album = known ? { id: known.id, title: known.title, artist: known.artist, year: known.year, artwork_url: known.artwork_url }
        : { title: text(a.title, 500), artist: text(a.artist, 500), year: a.year || null, artwork_url: text(a.artwork_url, 1000) };
      const e = outbox.add(listen, album);
      log(`[outbox] saved ${album.artist} – ${album.title} for later`);
      res.status(201).json(row(e));
    } catch (err) { next(err); }
  });
  app.get('/api/manual-listens/recent', (req, res) => res.json(outbox.list().slice().reverse().map(row)));
  app.delete('/api/manual-listens/:id', (req, res) => res.status(outbox.remove(req.params.id) ? 204 : 404).end());

  app.use('/api', (req, res) => res.status(503).json({ error: `Not available while ${state().diary || 'the diary Mac'} can't be reached.` }));
  app.use('/api', (err, req, res, next) => res.status(err.status || 500).json({ error: err.status ? err.message : 'internal error' })); // eslint-disable-line no-unused-vars
  app.get('/add', (req, res) => res.sendFile(path.join(publicDir, 'add.html')));
  app.use(express.static(publicDir));
  // Every other page needs the diary: Add a Listen is the one that works offline.
  app.use((req, res) => res.redirect(302, '/add'));

  return {
    app, changed,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        const server = app.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
        server.on('error', reject);
      });
    },
  };
}

// ---- Talking to the diary Mac --------------------------------------------------

// Sends everything in the outbox, oldest first. Stops at the first sign the
// diary Mac isn't reachable (or this Mac isn't paired), to try again later.
// Returns { sent, failed, stopped }.
async function syncOutbox(outbox, { baseUrl, headers = {}, fetchImpl = fetch, log = () => {} }) {
  let sent = 0, failed = 0, stopped = null;
  for (const e of outbox.list()) {
    if (e.error) { failed++; continue; } // shown on the page; the user can delete it and add it again
    const post = body => fetchImpl(`${baseUrl}/api/manual-listens`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    let r;
    try {
      r = await post({ ...e.listen, client_id: e.id });
      // The album was removed from the diary meanwhile: add it again by name.
      if (r.status === 400 && e.listen.album.id && e.album.title) {
        const err = await r.clone().json().catch(() => ({}));
        if (/album not found/.test(err.error || '')) {
          r = await post({ ...e.listen, album: { title: e.album.title, artist: e.album.artist, year: e.album.year }, client_id: e.id });
        }
      }
    } catch (err) { stopped = 'unreachable'; log('[outbox] sync stopped:', err.message); break; }
    if (r.ok) { outbox.remove(e.id); sent++; continue; }
    if (r.status === 401) { stopped = 'unpaired'; break; }
    if (r.status >= 500) { stopped = 'server'; break; }
    const body = await r.json().catch(() => ({}));
    outbox.update(e.id, { error: body.error || `HTTP ${r.status}` });
    log(`[outbox] ${e.album.artist} – ${e.album.title} was refused: ${body.error || r.status}`);
    failed++;
  }
  return { sent, failed, stopped };
}

// Keeps a copy of the diary's albums and genres, so search finds them offline.
async function refreshCache(cacheFile, { baseUrl, headers = {}, fetchImpl = fetch, max = 5000 }) {
  const get = async u => {
    const r = await fetchImpl(baseUrl + u, { headers, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
    return r.json();
  };
  const albums = [];
  for (let offset = 0; offset < max; offset += 500) {
    const page = await get(`/api/albums?sort=recent&limit=500&offset=${offset}`);
    albums.push(...page.map(a => ({ id: a.id, title: a.title, artist: a.artist, year: a.year, plays: a.plays,
      // Roon artwork comes through the diary Mac, so it can't show offline.
      artwork_url: a.artwork_url && !a.artwork_url.startsWith('/') ? a.artwork_url : null })));
    if (page.length < 500) break;
  }
  const genres = await get('/api/genres').catch(() => []);
  writeJson(cacheFile, { updated_at: new Date().toISOString(), albums, genres });
  return albums.length;
}

module.exports = { createOutbox, createOfflineServer, syncOutbox, refreshCache, readListen };
