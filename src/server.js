'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ARTWORK_COLUMNS, listListens, listenMonths, listGenres, listAlbums, albumDetail, countPending, acceptListens, rejectListens } = require('./db');
const { listTags, listenTags, setListenTags } = require('./tags');
const { albumInfo } = require('./mbinfo');
const { albumAbout } = require('./wikipedia');
const { otherAlbumCounts, infoPeople } = require('./people');
const { albumDiscogs } = require('./dgcredits');
const { libraryStats } = require('./stats');

const PAGES = path.join(__dirname, '..', 'public');

// ctx: { db, tracker, roon } — roon may be null (e.g. in tests or ROON_DISABLED=1)
function createServer(ctx) {
  const app = express();
  // Photos for a listen's notes come as JSON with the image inside (src/photos.js).
  const json = express.json(), bigJson = express.json({ limit: '25mb' });
  app.use((req, res, next) => (/^\/api\/listens\/\d+\/photos$/.test(req.path) ? bigJson : json)(req, res, next));
  app.locals.ctx = ctx;
  app.locals.db = ctx.db;

  // Other devices on the network must pair first (src/pairing.js).
  const pairing = require('./pairing');
  app.use(pairing.guard);
  app.use('/', pairing.router());

  // ---- Live updates (Server-Sent Events) ---------------------------------
  // 'changed': listens or albums changed (refetch lists); 'nowplaying': what's
  // playing changed (payload is the same as /api/status's now_playing).
  const clients = new Set();
  const send = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };
  let changedTimer = null, npTimer = null;
  const later = (prev, ms, fn) => {
    clearTimeout(prev);
    if (!clients.size) return null;
    const t = setTimeout(() => { try { fn(); } catch { /* db closed while shutting down */ } }, ms);
    t.unref();
    return t;
  };
  const changed = () => { changedTimer = later(changedTimer, 150, () => send('changed', { pending_review: countPending(ctx.db) })); };
  const nowPlaying = () => { npTimer = later(npTimer, 250, () => send('nowplaying', status())); };
  app.locals.notifyChanged = () => changed();
  // Covers of the pressings picked for listens (src/pressingart.js): filled in
  // after changes and once shortly after start.
  const covers = ctx.pressingCovers || require('./pressingart').createPressingCovers({ db: ctx.db, onChange: changed, log: ctx.log || (() => {}) });
  { const t = setTimeout(() => covers.fill(), 5000); if (t.unref) t.unref(); }
  if (ctx.tracker && ctx.tracker.on) {
    ctx.tracker.on('listen', changed);
    ctx.tracker.on('change', nowPlaying);
  }
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  });
  // Any successful change made through the API is broadcast.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET') res.on('finish', () => {
      if (res.statusCode >= 400) return;
      changed();
      // A listen removed (or rejected): its photos go too.
      if (req.method === 'DELETE' || /\/review\/reject/.test(req.path)) { try { require('./photos').sweep(ctx); } catch { /* best effort */ } }
      // A listen added by hand: look its album up in the background soon.
      if (ctx.prefetch) { const t = setTimeout(() => { try { ctx.prefetch.sweep(); } catch { /* shutting down */ } }, 2000); t.unref(); }
      // A listen saved with a pressing, or given another: fetch that pressing's cover.
      covers.fill();
    });
    next();
  });

  for (const [route, file] of [['/review', 'review.html'], ['/now-playing', 'now-playing.html'], ['/albums', 'albums.html'], ['/album/:id', 'album.html'], ['/listen/:id', 'listen.html'], ['/stats', 'stats.html']]) {
    app.get(route, (req, res) => res.sendFile(path.join(PAGES, file)));
  }

  const listFilters = q => ({
    before: q.before || null, beforeId: q.before_id != null && q.before_id !== '' ? Number(q.before_id) : null,
    after: q.after || null, afterId: q.after_id != null && q.after_id !== '' ? Number(q.after_id) : null,
    q: q.q || null, format: q.format || null, genre: q.genre || null, tag: q.tag || null,
  });
  app.get('/api/listens', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    res.json(listListens(ctx.db, { limit, ...listFilters(req.query) }));
  });
  app.get('/api/listens/months', (req, res) => {
    res.json(listenMonths(ctx.db, { q: req.query.q || null, format: req.query.format || null, genre: req.query.genre || null, tag: req.query.tag || null }));
  });
  app.get('/api/genres', (req, res) => res.json(listGenres(ctx.db)));
  // Tags typed on listens, most used first (for the diary filter and autocomplete).
  app.get('/api/tags', (req, res) => res.json(listTags(ctx.db)));

  // ---- Stats ---------------------------------------------------------------
  // ?from=&to= (YYYY-MM-DD, inclusive, local days), format, genre, source, grain.
  app.get('/api/stats', (req, res) => {
    const q = req.query;
    const s = v => (typeof v === 'string' && v ? v : null);
    res.json(libraryStats(ctx.db, { from: s(q.from), to: s(q.to), format: s(q.format), genre: s(q.genre), source: s(q.source), grain: s(q.grain) }));
  });

  // ---- Albums --------------------------------------------------------------
  app.get('/api/albums', (req, res) => {
    res.json(listAlbums(ctx.db, {
      q: req.query.q || null, sort: req.query.sort || 'recent',
      limit: Math.min(Number(req.query.limit) || 100, 500), offset: Math.max(0, Number(req.query.offset) || 0),
    }));
  });
  app.get('/api/albums/:id', (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next(); // e.g. /api/albums/search
    const d = albumDetail(ctx.db, req.params.id);
    if (!d) return res.status(404).json({ error: 'no such album' });
    d.starred = require('./stars').starredTracks(ctx.db, d.album.id);
    res.json(d);
  });
  // MusicBrainz details and credits (looked up once, then cached).
  app.get('/api/albums/:id/info', async (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    const a = ctx.db.prepare('SELECT * FROM albums WHERE id = ?').get(Number(req.params.id));
    if (!a) return res.status(404).json({ error: 'no such album' });
    try {
      const info = await albumInfo(ctx.db, { id: a.id, artist: a.artist, title: a.title, mbid: a.musicbrainz_release_group_id });
      // people: for each credited MusicBrainz artist, how many other diary albums they're on.
      res.json({ info, people: otherAlbumCounts(ctx.db, infoPeople(info), { excludeAlbumId: a.id }) });
    } catch (e) { res.status(502).json({ error: `MusicBrainz lookup failed: ${e.message}` }); }
  });

  // The album's Wikipedia introduction, when MusicBrainz links an article.
  app.get('/api/albums/:id/about', async (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    const a = ctx.db.prepare('SELECT * FROM albums WHERE id = ?').get(Number(req.params.id));
    if (!a) return res.status(404).json({ error: 'no such album' });
    try { res.json({ about: await albumAbout(ctx.db, a) }); }
    catch (e) { res.status(502).json({ error: `Wikipedia lookup failed: ${e.message}` }); }
  });

  // One listen with its album and the tracks heard (Roon).
  app.get('/api/listens/:id', (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next(); // e.g. /api/listens/months
    const l = ctx.db.prepare(`SELECT l.*, a.title AS album_title, a.artist AS album_artist, a.year, ${ARTWORK_COLUMNS}
      FROM listens l JOIN albums a ON a.id = l.album_id WHERE l.id = ?`).get(Number(req.params.id));
    if (!l) return res.status(404).json({ error: 'no such listen' });
    l.tracks = ctx.db.prepare('SELECT track, artist, played_seconds, length_seconds, started_at FROM track_plays WHERE listen_id = ? ORDER BY started_at, id').all(l.id);
    l.tags = listenTags(ctx.db, l.id);
    l.other_listens = ctx.db.prepare("SELECT id, listened_at, format, source FROM listens WHERE album_id = ? AND id != ? AND status = 'accepted' ORDER BY listened_at DESC").all(l.album_id, l.id);
    res.json(l);
  });
  // Edit a listen. Notes and "where / how" work for every listen; format and
  // date only for listens entered by hand (Roon's are measured).
  app.patch('/api/listens/:id', (req, res) => {
    const l = ctx.db.prepare('SELECT * FROM listens WHERE id = ?').get(Number(req.params.id));
    if (!l) return res.status(404).json({ error: 'no such listen' });
    const b = req.body || {};
    const text = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
    const set = {};
    if ('notes' in b) set.notes = text(b.notes, 2000);
    if ('service' in b) set.service = text(b.service, 200);
    if (l.source === 'manual' && 'format' in b) {
      if (!/^(vinyl|cd|cassette|streaming|digital_file|radio|live|other)$/.test(String(b.format))) return res.status(400).json({ error: 'unknown format' });
      set.format = b.format;
    }
    if (l.source === 'manual' && 'listened_at' in b) {
      const v = String(b.listened_at || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) && isNaN(Date.parse(v))) return res.status(400).json({ error: 'listened_at must be YYYY-MM-DD or ISO 8601' });
      set.listened_at = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : new Date(v).toISOString();
    }
    if (l.source === 'manual' && 'discogs_release_id' in b) {
      set.discogs_release_id = b.discogs_release_id ? parseInt(b.discogs_release_id, 10) || null : null;
      set.edition = set.discogs_release_id ? text(b.edition, 300) : null;
      // A different pressing: its own cover is looked up again.
      if (set.discogs_release_id !== l.discogs_release_id) set.pressing_artwork_url = null;
    }
    if ('tags' in b && !Array.isArray(b.tags)) return res.status(400).json({ error: 'tags must be a list' });
    const cols = Object.keys(set);
    if (cols.length) ctx.db.prepare(`UPDATE listens SET ${cols.map(c => c + ' = @' + c).join(', ')} WHERE id = @id`).run({ ...set, id: l.id });
    if ('tags' in b) setListenTags(ctx.db, l.id, b.tags);
    res.json({ ...ctx.db.prepare('SELECT * FROM listens WHERE id = ?').get(l.id), tags: listenTags(ctx.db, l.id) });
  });

  // Remove a listen (e.g. one the tracker shouldn't have counted).
  app.delete('/api/listens/:id', (req, res) => {
    const r = ctx.db.prepare('DELETE FROM listens WHERE id = ?').run(Number(req.params.id));
    res.status(r.changes ? 204 : 404).end();
  });

  // Review queue: Roon listens wait here until accepted (-> diary) or rejected (-> deleted).
  app.get('/api/review', (req, res) => {
    res.json(listListens(ctx.db, { status: 'pending', limit: 1000 }));
  });
  const ids = req => (Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : null);
  app.post('/api/review/accept', (req, res) => {
    const list = ids(req);
    if (!list && !(req.body && req.body.all === true)) return res.status(400).json({ error: 'send {ids: [...]} or {all: true}' });
    res.json({ accepted: acceptListens(ctx.db, list), pending: countPending(ctx.db) });
  });
  app.post('/api/review/reject', (req, res) => {
    const list = ids(req);
    if (!list && !(req.body && req.body.all === true)) return res.status(400).json({ error: 'send {ids: [...]} or {all: true}' });
    res.json({ rejected: rejectListens(ctx.db, list), pending: countPending(ctx.db) });
  });

  app.get('/api/info', async (req, res) => {
    // tailscale_url: connected Macs switch to it when the home network address doesn't answer.
    const t = await require('./routes/tailscale').known(ctx).catch(() => ({}));
    res.json({ app: 'listeningdiary', version: require('../package.json').version, machine: require('./discovery').machineName(), tailscale_url: t.url || null });
  });

  function status() {
    const np = ctx.tracker ? ctx.tracker.current() : [];
    return {
      pending_review: countPending(ctx.db),
      roon: ctx.roon ? { paired: ctx.roon.state.paired, core_name: ctx.roon.state.core_name } : null,
      now_playing: np,
      in_progress: np, // older name, still read by the menu bar app
      thresholds: ctx.tracker ? ctx.tracker.opts : null,
    };
  }
  app.get('/api/status', (req, res) => res.json(status()));

  // "Add to diary now" on the Now Playing page.
  app.post('/api/now-playing/save', (req, res) => {
    const id = ctx.tracker && ctx.tracker.saveNow(String((req.body && req.body.zone) || ''));
    if (!id) return res.status(404).json({ error: 'nothing playing in that zone' });
    res.json({ id });
  });

  // MusicBrainz details for what a zone is playing, by artist and album name.
  app.get('/api/now-playing/info', async (req, res) => {
    const np = (ctx.tracker ? ctx.tracker.current() : []).find(p => p.zone_id === req.query.zone) ||
      (req.query.album ? { album: String(req.query.album), album_artist: String(req.query.artist || '') } : null);
    if (!np) return res.status(404).json({ error: 'nothing playing there' });
    const a = np.album_id ? ctx.db.prepare('SELECT * FROM albums WHERE id = ?').get(np.album_id) : null;
    // Discogs too, for albums in the diary: extra personnel, or everything
    // when MusicBrainz has no entry or can't be reached.
    const discogs = a ? albumDiscogs(ctx.db, a.id).catch(() => null) : Promise.resolve(null);
    let info, mbError = null;
    try { info = await albumInfo(ctx.db, a ? { id: a.id, artist: a.artist, title: a.title, mbid: a.musicbrainz_release_group_id } : { artist: np.album_artist, title: np.album }); }
    catch (e) { mbError = `MusicBrainz lookup failed: ${e.message}`; }
    const dgx = await discogs;
    if (mbError && !(dgx && dgx.info)) return res.status(502).json({ error: mbError });
    res.json({ info: info || null, mb_error: mbError, discogs: dgx, people: otherAlbumCounts(ctx.db, infoPeople(info), { excludeAlbumId: a ? a.id : null }) });
  });

  // Album art proxied from the Roon Core.
  app.get('/art/:key', async (req, res) => {
    if (!ctx.roon) return res.status(404).end();
    try {
      const size = Math.min(Math.max(Number(req.query.size) || 300, 64), 1200);
      const img = await ctx.roon.getImage(req.params.key, { scale: 'fit', width: size, height: size, format: 'image/jpeg' });
      res.set('Content-Type', img.contentType).set('Cache-Control', 'public, max-age=604800').send(img.body);
    } catch { res.status(404).end(); }
  });

  // Feature routers: every src/routes/*.js exports an express.Router (or any
  // middleware). Handlers reach shared state via req.app.locals.db / .ctx.
  const routesDir = path.join(__dirname, 'routes');
  for (const f of fs.readdirSync(routesDir).filter(f => f.endsWith('.js')).sort()) {
    const router = require(path.join(routesDir, f));
    app.use('/', router);
  }

  // The phone's offline mode, stamped with the version so phones pick up updates.
  app.get('/sw.js', (req, res) => {
    const src = fs.readFileSync(path.join(PAGES, 'sw.js'), 'utf8').replace('__VERSION__', require('../package.json').version);
    res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).send(src);
  });
  // Older iPhones ask for this name when adding to the home screen.
  app.get('/apple-touch-icon-precomposed.png', (req, res) => res.sendFile(path.join(PAGES, 'apple-touch-icon.png')));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  return app;
}

module.exports = { createServer };
