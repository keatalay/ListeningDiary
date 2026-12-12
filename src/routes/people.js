'use strict';
// People credited across albums (src/people.js): a person's page lists every
// album in the diary they're on. Also the album page's Discogs personnel.
const path = require('path');
const express = require('express');
const { personDetail, topPeople, validKey, findPerson } = require('../people');
const { personAbout } = require('../wikipedia');
const dgc = require('../dgcredits');

const router = express.Router();

router.get('/person/:key', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'person.html')));

router.get('/api/people', (req, res) => {
  res.json(topPeople(req.app.locals.db, { limit: Math.min(Number(req.query.limit) || 50, 500) }));
});

// :key is a MusicBrainz artist id or "discogs-<Discogs artist id>".
router.get('/api/people/:key', (req, res) => {
  if (!validKey(req.params.key)) return res.status(400).json({ error: 'not a MusicBrainz or Discogs artist id' });
  const d = personDetail(req.app.locals.db, req.params.key);
  if (!d) return res.status(404).json({ error: 'nobody by that id in the diary' });
  res.json(d);
});

// The person's Wikipedia introduction, when MusicBrainz or Discogs links one.
router.get('/api/people/:key/about', async (req, res) => {
  if (!validKey(req.params.key)) return res.status(400).json({ error: 'not a MusicBrainz or Discogs artist id' });
  const p = findPerson(req.app.locals.db, req.params.key);
  if (!p) return res.status(404).json({ error: 'nobody by that id in the diary' });
  try { res.json({ about: await personAbout(req.app.locals.db, p) }); }
  catch (e) { res.status(502).json({ error: `Wikipedia lookup failed: ${e.message}` }); }
});

// Personnel Discogs credits on this album that MusicBrainz doesn't, looked
// up on first view (or by the background prefetcher) and then kept.
router.get('/api/albums/:id/discogs-credits', async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  const db = req.app.locals.db, id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM albums WHERE id = ?').get(id)) return res.status(404).json({ error: 'no such album' });
  res.json(await dgc.albumDiscogs(db, id));
});

module.exports = router;
