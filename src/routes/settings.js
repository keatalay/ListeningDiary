'use strict';
// Settings page and its API (src/settings.js), plus starred tracks on albums.
const path = require('path');
const express = require('express');
const { getSettings, updateSettings, defaults, trackerOpts, DEFS } = require('../settings');
const { starredTracks, setTrackStar } = require('../stars');

const router = express.Router();

router.get('/settings', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'settings.html')));

const limits = () => Object.fromEntries(Object.entries(DEFS).filter(([, d]) => d.type === 'int').map(([k, d]) => [k, { min: d.min, max: d.max }]));

router.get('/api/settings', (req, res) => {
  res.json({ settings: getSettings(req.app.locals.db), defaults: defaults(), limits: limits() });
});

router.patch('/api/settings', (req, res) => {
  const { db, ctx } = req.app.locals;
  let s;
  try { s = updateSettings(db, req.body); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  // Take effect right away: the tracker reads its thresholds on every update.
  if (ctx && ctx.tracker && ctx.tracker.opts) Object.assign(ctx.tracker.opts, trackerOpts(s));
  if (ctx && ctx.setPrefetch) ctx.setPrefetch(s.prefetch);
  res.json({ settings: s, defaults: defaults(), limits: limits() });
});

// ---- Starred tracks --------------------------------------------------------
router.get('/api/albums/:id/stars', (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  res.json(starredTracks(req.app.locals.db, Number(req.params.id)));
});
// { title, starred: true|false }
router.post('/api/albums/:id/stars', (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  const { title, starred } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || typeof starred !== 'boolean') return res.status(400).json({ error: 'send {title, starred: true|false}' });
  const db = req.app.locals.db;
  if (!db.prepare('SELECT 1 FROM albums WHERE id = ?').get(Number(req.params.id))) return res.status(404).json({ error: 'no such album' });
  setTrackStar(db, Number(req.params.id), title, starred);
  res.json(starredTracks(db, Number(req.params.id)));
});

module.exports = router;
