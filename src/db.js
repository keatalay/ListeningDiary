'use strict';
// Shared database module. Owns the schema; other modules add tables via
// src/migrations/NNN_name.sql files, applied in filename order exactly once.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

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

function listListens(db, { limit = 200, before = null, status = 'accepted' } = {}) {
  return db.prepare(`SELECT l.*, a.title AS album_title, a.artist AS album_artist, a.year, a.artwork_url
    FROM listens l JOIN albums a ON a.id = l.album_id
    WHERE l.status = ? AND (? IS NULL OR l.listened_at < ?)
    ORDER BY l.listened_at DESC LIMIT ?`).all(status, before, before, limit);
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

module.exports = { openDb, upsertAlbum, insertListen, listListens, countPending, acceptListens, rejectListens, normalize, matchKey };
