'use strict';
// Export page: listens for a period as CSV or JSON, and the albums heard in
// that period (the page draws the cover grid PNG from them).
const path = require('path');
const express = require('express');
const ex = require('../export');

const router = express.Router();
const db = req => req.app.locals.db;

router.get('/export', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'export.html')));

router.get('/api/export/listens.csv', (req, res) => {
  const f = ex.parseFilters(req.query);
  res.set('Content-Type', 'text/csv; charset=utf-8')
    .attachment(ex.fileName('listens', f, 'csv'))
    .send(ex.toCsv(ex.exportListens(db(req), f)));
});

router.get('/api/export/listens.json', (req, res) => {
  const f = ex.parseFilters(req.query);
  const body = ex.toJson(db(req), ex.exportListens(db(req), f), { filters: f, version: require('../../package.json').version });
  res.set('Content-Type', 'application/json; charset=utf-8')
    .attachment(ex.fileName('listens', f, 'json'))
    .send(JSON.stringify(body, null, 2) + '\n');
});

// Counts for the page, and the album list for the cover grid.
router.get('/api/export/summary', (req, res) => {
  const f = ex.parseFilters(req.query);
  const albums = ex.exportAlbums(db(req), f, req.query.order);
  res.json({ filters: f, listens: albums.reduce((n, a) => n + a.plays, 0), albums });
});

// An album's cover from this server, so the page can draw it onto a canvas
// and save the result (a canvas with images from other sites can't be saved).
// Roon art comes from the Core; other covers are fetched (Cover Art Archive,
// Discogs). Falls back to the Cover Art Archive by MusicBrainz id.
const UA = `Fermata/${require('../../package.json').version} ( https://github.com/keatalay/ListeningDiary )`;
router.get('/api/export/cover/:id', async (req, res) => {
  const a = db(req).prepare('SELECT id, artwork_url, musicbrainz_release_group_id FROM albums WHERE id = ?').get(Number(req.params.id));
  if (!a) return res.status(404).end();
  const size = Math.min(Math.max(Number(req.query.size) || 300, 64), 1200);
  const caaSize = size > 500 ? 'front-1200' : size > 250 ? 'front-500' : 'front-250';
  const caa = id => `https://coverartarchive.org/release-group/${id}/${caaSize}`;
  const ctx = req.app.locals.ctx || {};
  const send = (type, body) => res.set('Content-Type', type).set('Cache-Control', 'private, max-age=86400').send(body);

  const tries = [];
  const url = a.artwork_url || '';
  if (url.startsWith('/art/')) tries.push({ roon: decodeURIComponent(url.slice(5).split('?')[0]) });
  else if (/^https:\/\//.test(url)) tries.push({ url: url.includes('coverartarchive.org') ? url.replace(/front-\d+$/, caaSize) : url });
  if (a.musicbrainz_release_group_id) tries.push({ url: caa(a.musicbrainz_release_group_id) });

  for (const t of tries) {
    try {
      if (t.roon) {
        if (!ctx.roon) continue;
        const img = await ctx.roon.getImage(t.roon, { scale: 'fit', width: size, height: size, format: 'image/jpeg' });
        return send(img.contentType, img.body);
      }
      const r = await fetch(t.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
      const type = r.headers.get('content-type') || '';
      if (!r.ok || !type.startsWith('image/')) continue;
      return send(type, Buffer.from(await r.arrayBuffer()));
    } catch { /* try the next source */ }
  }
  res.status(404).end();
});

module.exports = router;
