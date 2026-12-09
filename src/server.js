'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { listListens, listenMonths, listAlbums, albumDetail, countPending, acceptListens, rejectListens } = require('./db');
const { albumInfo } = require('./mbinfo');

const PAGES = path.join(__dirname, '..', 'public');

// ctx: { db, tracker, roon } — roon may be null (e.g. in tests or ROON_DISABLED=1)
function createServer(ctx) {
  const app = express();
  app.use(express.json());
  app.locals.ctx = ctx;
  app.locals.db = ctx.db;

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
    if (req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400) changed(); });
    next();
  });

  for (const [route, file] of [['/review', 'review.html'], ['/now-playing', 'now-playing.html'], ['/albums', 'albums.html'], ['/album/:id', 'album.html']]) {
    app.get(route, (req, res) => res.sendFile(path.join(PAGES, file)));
  }

  const listFilters = q => ({
    before: q.before || null, beforeId: q.before_id != null && q.before_id !== '' ? Number(q.before_id) : null,
    after: q.after || null, afterId: q.after_id != null && q.after_id !== '' ? Number(q.after_id) : null,
    q: q.q || null, format: q.format || null,
  });
  app.get('/api/listens', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    res.json(listListens(ctx.db, { limit, ...listFilters(req.query) }));
  });
  app.get('/api/listens/months', (req, res) => {
    res.json(listenMonths(ctx.db, { q: req.query.q || null, format: req.query.format || null }));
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
    res.json(d);
  });
  // MusicBrainz details and credits (looked up once, then cached).
  app.get('/api/albums/:id/info', async (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    const a = ctx.db.prepare('SELECT * FROM albums WHERE id = ?').get(Number(req.params.id));
    if (!a) return res.status(404).json({ error: 'no such album' });
    try {
      res.json({ info: await albumInfo(ctx.db, { id: a.id, artist: a.artist, title: a.title, mbid: a.musicbrainz_release_group_id }) });
    } catch (e) { res.status(502).json({ error: `MusicBrainz lookup failed: ${e.message}` }); }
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

  app.get('/api/info', (req, res) => {
    res.json({ app: 'listeningdiary', version: require('../package.json').version, machine: require('./discovery').machineName() });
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

  // MusicBrainz details for what a zone is playing, by artist and album name.
  app.get('/api/now-playing/info', async (req, res) => {
    const np = (ctx.tracker ? ctx.tracker.current() : []).find(p => p.zone_id === req.query.zone) ||
      (req.query.album ? { album: String(req.query.album), album_artist: String(req.query.artist || '') } : null);
    if (!np) return res.status(404).json({ error: 'nothing playing there' });
    try {
      const a = np.album_id ? ctx.db.prepare('SELECT * FROM albums WHERE id = ?').get(np.album_id) : null;
      const info = await albumInfo(ctx.db, a ? { id: a.id, artist: a.artist, title: a.title, mbid: a.musicbrainz_release_group_id } : { artist: np.album_artist, title: np.album });
      res.json({ info });
    } catch (e) { res.status(502).json({ error: `MusicBrainz lookup failed: ${e.message}` }); }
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

  app.use(express.static(path.join(__dirname, '..', 'public')));
  return app;
}

module.exports = { createServer };
