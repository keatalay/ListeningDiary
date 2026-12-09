'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { listListens, countPending, acceptListens, rejectListens } = require('./db');

// ctx: { db, tracker, roon } — roon may be null (e.g. in tests or ROON_DISABLED=1)
function createServer(ctx) {
  const app = express();
  app.use(express.json());
  app.locals.ctx = ctx;
  app.locals.db = ctx.db;

  app.get('/review', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'review.html')));

  app.get('/api/listens', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    res.json(listListens(ctx.db, { limit, before: req.query.before || null }));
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

  app.get('/api/status', (req, res) => {
    res.json({
      pending_review: countPending(ctx.db),
      roon: ctx.roon ? { paired: ctx.roon.state.paired, core_name: ctx.roon.state.core_name } : null,
      in_progress: ctx.tracker ? ctx.tracker.current() : [],
      thresholds: ctx.tracker ? ctx.tracker.opts : null,
    });
  });

  // Album art proxied from the Roon Core.
  app.get('/art/:key', async (req, res) => {
    if (!ctx.roon) return res.status(404).end();
    try {
      const img = await ctx.roon.getImage(req.params.key, { scale: 'fit', width: 300, height: 300, format: 'image/jpeg' });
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
