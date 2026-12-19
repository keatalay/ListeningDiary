'use strict';
// Manual listen entry: album search (local library first, then MusicBrainz) and
// create/edit/delete of listens that did not come from Roon.
const path = require('path');
const express = require('express');
const { ARTWORK_COLUMNS } = require('../db');

const FORMATS = [
  { id: 'vinyl', label: 'Vinyl' },
  { id: 'cd', label: 'CD' },
  { id: 'cassette', label: 'Cassette' },
  { id: 'streaming', label: 'Streaming (outside Roon)' },
  { id: 'digital_file', label: 'Digital file (outside Roon)' },
  { id: 'radio', label: 'Radio / broadcast' },
  { id: 'live', label: 'Live' },
  { id: 'other', label: 'Other' },
];
const FORMAT_IDS = new Set(FORMATS.map(f => f.id));

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// Accepts 'YYYY-MM-DD' (date only, kept as is) or a full ISO date-time (stored as UTC ISO).
function parseListenedAt(v, now = new Date()) {
  if (v == null || v === '') return now.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(s + 'T00:00:00Z');
    if (isNaN(d) || d.toISOString().slice(0, 10) !== s) throw httpError(400, 'listened_at is not a real date');
    if (s > now.toISOString().slice(0, 10)) throw httpError(400, 'listened_at is in the future');
    return s;
  }
  const d = new Date(s);
  if (isNaN(d)) throw httpError(400, 'listened_at must be YYYY-MM-DD or an ISO date-time');
  if (d.getTime() > now.getTime() + 5 * 60 * 1000) throw httpError(400, 'listened_at is in the future');
  return d.toISOString();
}

function cleanText(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

function createRouter(deps = {}) {
  const getDb = deps.getDb || (req => req.app.locals.db);
  const dbApi = deps.dbApi || (() => require('../db'))();
  const mbSearch = deps.mbSearch || require('../musicbrainz').searchReleaseGroups;
  // Discogs is the online source when this build has a Discogs key (better for
  // pressings); MusicBrainz otherwise, or when Discogs fails.
  const discogs = require('../discogs');
  const dgSearch = deps.dgSearch !== undefined ? deps.dgSearch : (deps.mbSearch ? null : (q => discogs.search(q)));
  const dgEnabled = () => !!dgSearch && (deps.dgSearch !== undefined || !!discogs.appCredentials());
  const router = express.Router();
  router.use(express.json());

  router.get('/add', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'add.html')));

  router.get('/api/formats', (req, res) => res.json(FORMATS));

  router.get('/api/albums/search', async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim();
      if (q.length < 2) return res.json({ results: [], musicbrainz_error: null });
      const db = getDb(req);
      const words = dbApi.normalize(q).split(' ').filter(Boolean);
      // Local albums (Roon-tracked or previously entered): every query word must appear in artist|title.
      const where = words.map(() => 'a.match_key LIKE ?').join(' AND ') || '1=0';
      const local = db.prepare(`
        SELECT a.*, COUNT(l.id) AS listen_count, MAX(l.listened_at) AS last_listened_at
        FROM albums a LEFT JOIN listens l ON l.album_id = a.id AND l.status = 'accepted'
        WHERE ${where} GROUP BY a.id
        ORDER BY listen_count DESC, a.artist, a.title LIMIT 10`).all(...words.map(w => `%${w}%`))
        .map(a => ({ ...a, origin: 'library' }));

      let mb = [], mbError = null, source = null;
      if (req.query.remote !== '0') {
        if (dgEnabled()) {
          try { mb = await dgSearch(q); source = 'discogs'; } catch (e) { mbError = e.message; }
        }
        if (!source) {
          try { mb = await mbSearch(q); source = 'musicbrainz'; mbError = null; } catch (e) { mbError = e.message; }
        }
      }
      const seenMbid = new Set(local.map(a => a.musicbrainz_release_group_id).filter(Boolean));
      const seenMaster = new Set(local.map(a => a.discogs_master_id).filter(Boolean));
      const seenKey = new Set(local.map(a => a.match_key));
      const remote = mb
        .filter(r => !(r.musicbrainz_release_group_id && seenMbid.has(r.musicbrainz_release_group_id)) &&
          !(r.discogs_master_id && seenMaster.has(r.discogs_master_id)) && !seenKey.has(dbApi.matchKey(r.artist, r.title)))
        .map(r => ({ ...r, id: null, origin: r.origin || 'musicbrainz' }));
      res.json({ results: [...local, ...remote], source, musicbrainz_error: mbError });
    } catch (e) { next(e); }
  });

  function readListenBody(body, now) {
    const format = String(body.format || '');
    if (!FORMAT_IDS.has(format)) throw httpError(400, `format must be one of: ${[...FORMAT_IDS].join(', ')}`);
    return {
      listened_at: parseListenedAt(body.listened_at, now),
      format,
      service: cleanText(body.service, 200),
      notes: cleanText(body.notes, 2000),
      // The exact pressing, when picked from Discogs.
      ...(body.discogs_release_id ? { discogs_release_id: parseInt(body.discogs_release_id, 10) || null, edition: cleanText(body.edition, 300) } : {}),
    };
  }

  function resolveAlbum(db, album) {
    if (!album) throw httpError(400, 'album is required');
    if (album.id) {
      const row = db.prepare('SELECT id FROM albums WHERE id = ?').get(album.id);
      if (!row) throw httpError(400, 'album not found');
      return row.id;
    }
    const title = cleanText(album.title, 500), artist = cleanText(album.artist, 500);
    if (!title || !artist) throw httpError(400, 'album needs a title and an artist');
    const year = album.year ? parseInt(album.year, 10) || null : null;
    const id = dbApi.upsertAlbum(db, {
      title, artist, year,
      musicbrainz_release_group_id: cleanText(album.musicbrainz_release_group_id, 64),
      artwork_url: cleanText(album.artwork_url, 1000),
    });
    // Genres typed in with the album ("hard bop, jazz"): kept as given.
    const genres = [...new Set(String(album.genres || '').split(',').map(g => g.trim().toLowerCase().slice(0, 60)).filter(Boolean))].slice(0, 6);
    if (genres.length) {
      try { db.prepare('UPDATE albums SET genres = ?, genres_manual = 1 WHERE id = ?').run(JSON.stringify(genres), id); } catch { /* older schema */ }
    }
    // Identified manually via Discogs: what /api/discogs/lookup found for the pasted link.
    const ident = album.discogs_identified;
    if (ident && parseInt(ident.release_id, 10) > 0) {
      require('../dgcredits').markIdentified(db, id, {
        release_id: parseInt(ident.release_id, 10), master_id: parseInt(ident.master_id, 10) || 0, year,
        genres: Array.isArray(ident.genres) ? ident.genres.map(g => String(g).toLowerCase().slice(0, 60)).slice(0, 6) : [],
      });
      return id;
    }
    const master = parseInt(album.discogs_master_id, 10);
    if (master > 0 && db.prepare) {
      try { db.prepare('UPDATE albums SET discogs_master_id = COALESCE(discogs_master_id, ?) WHERE id = ?').run(master, id); } catch { /* older schema */ }
    }
    return id;
  }

  const selectListen = `SELECT l.*, a.title AS album_title, a.artist AS album_artist, a.year AS album_year, ${ARTWORK_COLUMNS}
    FROM listens l JOIN albums a ON a.id = l.album_id WHERE l.id = ?`;

  router.post('/api/manual-listens', (req, res, next) => {
    try {
      const db = getDb(req);
      // client_id: a listen saved offline on another device and sent now. Sent
      // twice (the reply got lost), it's still added once.
      const clientId = cleanText((req.body || {}).client_id, 64);
      if (clientId) {
        const seen = db.prepare('SELECT id FROM listens WHERE client_id = ?').get(clientId);
        if (seen) return res.status(200).json(db.prepare(selectListen).get(seen.id));
      }
      const fields = readListenBody(req.body || {}, deps.now ? deps.now() : new Date());
      const id = db.transaction(() => {
        const album_id = resolveAlbum(db, req.body.album);
        return dbApi.insertListen(db, { album_id, source: 'manual', ...fields, ...(clientId ? { client_id: clientId } : {}) });
      })();
      res.status(201).json(db.prepare(selectListen).get(id));
    } catch (e) { next(e); }
  });

  function manualListenOr404(db, id) {
    const row = db.prepare('SELECT * FROM listens WHERE id = ?').get(id);
    if (!row) throw httpError(404, 'listen not found');
    if (row.source !== 'manual') throw httpError(403, 'only manual listens can be changed here');
    return row;
  }

  router.patch('/api/manual-listens/:id', (req, res, next) => {
    try {
      const db = getDb(req);
      const cur = manualListenOr404(db, req.params.id);
      const merged = readListenBody({ ...cur, ...req.body }, deps.now ? deps.now() : new Date());
      db.transaction(() => {
        const album_id = req.body.album ? resolveAlbum(db, req.body.album) : cur.album_id;
        db.prepare(`UPDATE listens SET album_id=@album_id, listened_at=@listened_at, format=@format,
          service=@service, notes=@notes WHERE id=@id`).run({ ...merged, album_id, id: cur.id });
      })();
      res.json(db.prepare(selectListen).get(cur.id));
    } catch (e) { next(e); }
  });

  router.delete('/api/manual-listens/:id', (req, res, next) => {
    try {
      const db = getDb(req);
      manualListenOr404(db, req.params.id);
      db.prepare('DELETE FROM listens WHERE id = ?').run(req.params.id);
      res.status(204).end();
    } catch (e) { next(e); }
  });

  router.get('/api/manual-listens/recent', (req, res, next) => {
    try {
      const rows = getDb(req).prepare(`SELECT l.*, a.title AS album_title, a.artist AS album_artist, ${ARTWORK_COLUMNS}
        FROM listens l JOIN albums a ON a.id = l.album_id WHERE l.source = 'manual'
        ORDER BY l.created_at DESC LIMIT 10`).all();
      res.json(rows);
    } catch (e) { next(e); }
  });

  // JSON errors for this router's API routes.
  router.use('/api', (err, req, res, next) => {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'internal error' });
    if (!err.status) console.error(err);
  });

  return router;
}

module.exports = (() => {
  // Default export is a ready router (the server mounts src/routes/*.js), built lazily so tests
  // can require createRouter without the real db module present.
  let r;
  const lazy = (req, res, next) => { r = r || createRouter(); return r(req, res, next); };
  return lazy;
})();
module.exports.createRouter = createRouter;
module.exports.parseListenedAt = parseListenedAt;
module.exports.FORMATS = FORMATS;
