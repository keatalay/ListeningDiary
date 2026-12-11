'use strict';
// People credited across albums (src/people.js): a person's page lists every
// album in the diary they're on.
const path = require('path');
const express = require('express');
const { personDetail, topPeople, MBID } = require('../people');

const router = express.Router();

router.get('/person/:mbid', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'person.html')));

router.get('/api/people', (req, res) => {
  res.json(topPeople(req.app.locals.db, { limit: Math.min(Number(req.query.limit) || 50, 500) }));
});

router.get('/api/people/:mbid', (req, res) => {
  if (!MBID.test(req.params.mbid)) return res.status(400).json({ error: 'not a MusicBrainz artist id' });
  const d = personDetail(req.app.locals.db, req.params.mbid);
  if (!d) return res.status(404).json({ error: 'nobody by that id in the diary' });
  res.json(d);
});

module.exports = router;
