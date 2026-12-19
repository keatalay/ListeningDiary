'use strict';
// Shared database module. Owns the schema; other modules add tables via
// src/migrations/NNN_name.sql files, applied in filename order exactly once.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { tagWhere, TAGS_COLUMN } = require('./tags');

// Display columns for a listen (l) joined with its album (a): the cover of the
// listen's Discogs pressing when it has one (src/pressingart.js), else the
// album's, plus the album's own.
const ARTWORK_COLUMNS = "COALESCE(NULLIF(l.pressing_artwork_url, ''), a.artwork_url) AS artwork_url, a.artwork_url AS album_artwork_url";

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS albums (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  year INTEGER,
  musicbrainz_release_group_id TEXT,
  roon_key TEXT,
  artwork_url TEXT,
  match_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS listens (
  id INTEGER PRIMARY KEY,
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  listened_at TEXT NOT NULL,           -- ISO 8601 UTC, start of the listen
  source TEXT NOT NULL CHECK (source IN ('roon','manual')),
  format TEXT,                         -- roon, vinyl, cd, cassette, streaming, digital_file, other
  notes TEXT,
  ended_at TEXT,                       -- Roon only
  zone_name TEXT,                      -- Roon only
  tracks_played INTEGER,               -- Roon only
  played_seconds INTEGER,              -- Roon only
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS listens_listened_at ON listens(listened_at);
CREATE INDEX IF NOT EXISTS listens_album ON listens(album_id);

-- Raw per-track log from Roon, used to decide what counts as an album listen.
CREATE TABLE IF NOT EXISTS track_plays (
  id INTEGER PRIMARY KEY,
  zone_id TEXT NOT NULL,
  zone_name TEXT,
  track TEXT,
  artist TEXT,
  album TEXT,
  image_key TEXT,
  length_seconds INTEGER,
  played_seconds INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  listen_id INTEGER REFERENCES listens(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS track_plays_started ON track_plays(started_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

// Normalize for matching "The Beatles - Abbey Road (Remastered)" against
// "beatles - abbey road": lowercase, strip accents, leading "the",
// bracketed edition suffixes and punctuation.
function normalize(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s*[\(\[][^\)\]]*(remaster|edition|deluxe|expanded|anniversary|version|mono|stereo|bonus)[^\)\]]*[\)\]]/g, '')
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchKey(artist, title) {
  return normalize(artist) + '\u0001' + normalize(title);
}

function openDb(file) {
  file = file || process.env.DB_PATH || path.join(__dirname, '..', 'data', 'listeningdiary.db');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(BASE_SCHEMA);
  applyMigrations(db);
  return db;
}

function applyMigrations(db) {
  const dir = path.join(__dirname, 'migrations');
  if (!fs.existsSync(dir)) return;
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map(r => r.name));
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(name) VALUES (?)').run(f);
    })();
  }
}

// Find or create an album by normalized (artist, title). Fills in missing
// optional fields on an existing row but never overwrites ones already set.
function upsertAlbum(db, { title, artist, year = null, musicbrainz_release_group_id = null, roon_key = null, artwork_url = null }) {
  if (!title || !artist) throw new Error('album title and artist are required');
  const key = matchKey(artist, title);
  // Match on the strongest identifier first: MusicBrainz id, then Roon key, then names.
  const existing =
    (musicbrainz_release_group_id && db.prepare('SELECT * FROM albums WHERE musicbrainz_release_group_id = ?').get(musicbrainz_release_group_id)) ||
    (roon_key && db.prepare('SELECT * FROM albums WHERE roon_key = ?').get(roon_key)) ||
    db.prepare('SELECT * FROM albums WHERE match_key = ?').get(key);
  if (existing) {
    db.prepare(`UPDATE albums SET
        year = COALESCE(year, ?),
        musicbrainz_release_group_id = COALESCE(musicbrainz_release_group_id, ?),
        roon_key = COALESCE(roon_key, ?),
        artwork_url = COALESCE(artwork_url, ?)
      WHERE id = ?`).run(year, musicbrainz_release_group_id, roon_key, artwork_url, existing.id);
    return existing.id;
  }
  return db.prepare(`INSERT INTO albums (title, artist, year, musicbrainz_release_group_id, roon_key, artwork_url, match_key)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(title, artist, year, musicbrainz_release_group_id, roon_key, artwork_url, key).lastInsertRowid;
}

// listened_at: full ISO timestamp, or date-only 'YYYY-MM-DD' for manual listens
// where the time is unknown. Both sort correctly as text.
function insertListen(db, l) {
  if (!['roon', 'manual'].includes(l.source)) throw new Error('source must be roon or manual');
  if (!/^\d{4}-\d{2}-\d{2}($|T)/.test(String(l.listened_at))) throw new Error('listened_at must be YYYY-MM-DD or ISO 8601');
  // Accept any column that exists on listens, so migrations (e.g. listens.service)
  // work without changing this helper.
  const cols = db.prepare('PRAGMA table_info(listens)').all().map(c => c.name)
    .filter(c => c !== 'id' && c !== 'created_at' && l[c] !== undefined);
  const sql = `INSERT INTO listens (${cols.join(', ')}) VALUES (${cols.map(c => '@' + c).join(', ')})`;
  const row = Object.fromEntries(cols.map(c => [c, l[c]]));
  return db.prepare(sql).run(row).lastInsertRowid;
}

// Diary listing, newest first. Page back with the (before, beforeId) cursor
// taken from the last row of the previous page, or forward (newer) with
// (after, afterId) from the first row. q matches artist/album words; format
// is a listen format id ('roon', 'vinyl', ...).
function listListens(db, { limit = 200, before = null, beforeId = null, after = null, afterId = null, status = 'accepted', q = null, format = null, genre = null, tag = null, albumId = null } = {}) {
  const where = ['l.status = @status'];
  const p = { status, limit };
  if (after) {
    p.after = after;
    if (afterId != null) { p.afterId = Number(afterId); where.push('(l.listened_at > @after OR (l.listened_at = @after AND l.id > @afterId))'); }
    else where.push('l.listened_at > @after');
  }
  if (before) {
    p.before = before;
    if (beforeId != null) { p.beforeId = Number(beforeId); where.push('(l.listened_at < @before OR (l.listened_at = @before AND l.id < @beforeId))'); }
    else where.push('l.listened_at < @before');
  }
  if (format) { p.format = format; where.push('l.format = @format'); }
  where.push(...genreWhere(genre, p));
  where.push(...tagWhere(tag, p));
  if (albumId != null) { p.albumId = Number(albumId); where.push('l.album_id = @albumId'); }
  where.push(...searchWhere(q, p));
  const rows = db.prepare(`SELECT l.*, a.title AS album_title, a.artist AS album_artist, a.year, ${ARTWORK_COLUMNS}, a.genres,
      (SELECT json_group_array(id) FROM (SELECT id FROM listen_photos ph WHERE ph.listen_id = l.id ORDER BY id)) AS photo_ids,
      ${TAGS_COLUMN}
    FROM listens l JOIN albums a ON a.id = l.album_id
    WHERE ${where.join(' AND ')}
    ORDER BY l.listened_at ${after ? 'ASC' : 'DESC'}, l.id ${after ? 'ASC' : 'DESC'} LIMIT @limit`).all(p);
  return after ? rows.reverse() : rows;
}

function genreWhere(genre, p) {
  if (!genre) return [];
  p.genre = String(genre).toLowerCase();
  return ['EXISTS (SELECT 1 FROM json_each(a.genres) WHERE value = @genre)'];
}

// Genres across the diary with how many albums have each, most common first.
function listGenres(db, { status = 'accepted' } = {}) {
  return db.prepare(`SELECT g.value AS genre, COUNT(DISTINCT a.id) AS albums
    FROM albums a, json_each(a.genres) g
    WHERE a.genres IS NOT NULL AND EXISTS (SELECT 1 FROM listens l WHERE l.album_id = a.id AND l.status = @status)
    GROUP BY g.value ORDER BY albums DESC, g.value`).all({ status });
}

// Every word of q must appear in the album's normalized artist or title.
function searchWhere(q, p) {
  const words = normalize(q || '').split(' ').filter(Boolean).slice(0, 8);
  return words.map((w, i) => { p['w' + i] = '%' + w + '%'; return `a.match_key LIKE @w${i}`; });
}

// Month by month listen counts ('YYYY-MM', local time of this machine), for
// jumping around years of history. Same filters as listListens.
function listenMonths(db, { status = 'accepted', q = null, format = null, genre = null, tag = null } = {}) {
  const p = { status };
  const where = ['l.status = @status'];
  if (format) { p.format = format; where.push('l.format = @format'); }
  where.push(...genreWhere(genre, p));
  where.push(...tagWhere(tag, p));
  where.push(...searchWhere(q, p));
  return db.prepare(`SELECT CASE WHEN length(l.listened_at) = 10 THEN substr(l.listened_at, 1, 7)
        ELSE strftime('%Y-%m', l.listened_at, 'localtime') END AS month, COUNT(*) AS count
    FROM listens l JOIN albums a ON a.id = l.album_id
    WHERE ${where.join(' AND ')} GROUP BY month ORDER BY month DESC`).all(p);
}

// Albums with how often and when they were listened to.
function listAlbums(db, { q = null, sort = 'recent', limit = 100, offset = 0 } = {}) {
  const p = { limit, offset };
  const where = ["l.status = 'accepted'", ...searchWhere(q, p)];
  const order = { plays: 'plays DESC, last_listened DESC', artist: 'a.artist COLLATE NOCASE, a.year, a.title COLLATE NOCASE', title: 'a.title COLLATE NOCASE', recent: 'last_listened DESC' }[sort] || 'last_listened DESC';
  return db.prepare(`SELECT a.id, a.title, a.artist, a.year, a.artwork_url, COUNT(*) AS plays,
      MIN(l.listened_at) AS first_listened, MAX(l.listened_at) AS last_listened
    FROM albums a JOIN listens l ON l.album_id = a.id
    WHERE ${where.join(' AND ')} GROUP BY a.id ORDER BY ${order} LIMIT @limit OFFSET @offset`).all(p);
}

// One album with every listen of it (pending ones included, flagged by
// status) and, for Roon listens, the tracks that were heard.
function albumDetail(db, id) {
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(Number(id));
  if (!album) return null;
  const listens = db.prepare('SELECT * FROM listens WHERE album_id = ? ORDER BY listened_at DESC, id DESC').all(album.id);
  const tracks = db.prepare(`SELECT listen_id, track, artist, played_seconds, length_seconds, started_at FROM track_plays
    WHERE listen_id IN (SELECT id FROM listens WHERE album_id = ?) ORDER BY started_at, id`).all(album.id);
  for (const l of listens) l.tracks = tracks.filter(t => t.listen_id === l.id).map(({ listen_id, ...t }) => t);
  const accepted = listens.filter(l => l.status === 'accepted');
  const stats = {
    plays: accepted.length,
    first_listened: accepted.length ? accepted[accepted.length - 1].listened_at : null,
    last_listened: accepted.length ? accepted[0].listened_at : null,
    played_seconds: accepted.reduce((a, l) => a + (l.played_seconds || 0), 0),
  };
  return { album, listens, stats };
}

// ---- Review queue: Roon listens are 'pending' until accepted ----------------

function countPending(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM listens WHERE status = 'pending'").get().n;
}

// Accept pending listens (ids array, or all when ids is null). Returns how many changed.
function acceptListens(db, ids = null) {
  if (ids === null) return db.prepare("UPDATE listens SET status = 'accepted' WHERE status = 'pending'").run().changes;
  const stmt = db.prepare("UPDATE listens SET status = 'accepted' WHERE id = ? AND status = 'pending'");
  return db.transaction(() => ids.reduce((n, id) => n + stmt.run(id).changes, 0))();
}

// Reject pending listens: delete them, and any album left with no listens at all.
function rejectListens(db, ids = null) {
  return db.transaction(() => {
    const rows = ids === null
      ? db.prepare("SELECT id, album_id FROM listens WHERE status = 'pending'").all()
      : ids.map(id => db.prepare("SELECT id, album_id FROM listens WHERE id = ? AND status = 'pending'").get(id)).filter(Boolean);
    const del = db.prepare('DELETE FROM listens WHERE id = ?');
    for (const r of rows) del.run(r.id);
    const orphan = db.prepare('DELETE FROM albums WHERE id = ? AND NOT EXISTS (SELECT 1 FROM listens WHERE album_id = ?)');
    for (const albumId of new Set(rows.map(r => r.album_id))) orphan.run(albumId, albumId);
    return rows.length;
  })();
}

module.exports = { ARTWORK_COLUMNS, openDb, upsertAlbum, insertListen, listListens, listenMonths, listGenres, listAlbums, albumDetail, countPending, acceptListens, rejectListens, normalize, matchKey };
