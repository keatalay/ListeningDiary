'use strict';
// Photos in a listen's notes (src/photos.js).
const express = require('express');
const photos = require('../photos');

const router = express.Router();
const ctxOf = req => req.app.locals.ctx;
const big = express.json({ limit: '25mb' });

router.get('/api/listens/:id/photos', (req, res) => res.json(photos.list(ctxOf(req).db, req.params.id)));

router.post('/api/listens/:id/photos', big, (req, res) => {
  try { res.status(201).json(photos.add(ctxOf(req), req.params.id, req.body || {})); }
  catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not save the photo.' }); if (!e.status) console.error(e); }
});

router.delete('/api/listens/:id/photos/:photo', (req, res) => {
  res.status(photos.remove(ctxOf(req), req.params.id, req.params.photo) ? 204 : 404).end();
});

for (const [route, thumb] of [['/photos/:id', false], ['/photos/:id/thumb', true]]) {
  router.get(route, (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(404).end();
    const f = photos.fileFor(ctxOf(req), req.params.id, thumb);
    if (!f) return res.status(404).end();
    // Each photo's address never changes what it shows.
    res.set({ 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.sendFile(f.path, err => { if (err && !res.headersSent) res.status(404).end(); });
  });
}

module.exports = router;
