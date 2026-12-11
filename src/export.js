'use strict';
// Export listens for a period: CSV (one row per listen, for spreadsheets),
// JSON (everything, as a backup) and the album list behind the cover grid.
//
// Filters match the stats page: from/to are YYYY-MM-DD, inclusive, in the
// local calendar of the Mac that keeps the diary (date-only manual listens
// are taken as they are); plus format, genre and source.

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DAY = "(CASE WHEN length(l.listened_at) = 10 THEN l.listened_at ELSE date(l.listened_at, 'localtime') END)";

function parseFilters(q = {}) {
  const day = v => (DAY.test(String(v || '')) ? String(v) : null);
  const f = { from: day(q.from), to: day(q.to), format: q.format || null, genre: q.genre || null, source: q.source || null };
  if (f.from && f.to && f.from > f.to) [f.from, f.to] = [f.to, f.from];
  if (f.source && !['roon', 'manual'].includes(f.source)) f.source = null;
  return f;
}

function where(f, p) {
  const w = ["l.status = 'accepted'"];
  if (f.from) { p.from = f.from; w.push(`${LOCAL_DAY} >= @from`); }
  if (f.to) { p.to = f.to; w.push(`${LOCAL_DAY} <= @to`); }
  if (f.format) { p.format = f.format; w.push('l.format = @format'); }
  if (f.source) { p.source = f.source; w.push('l.source = @source'); }
  if (f.genre) { p.genre = String(f.genre).toLowerCase(); w.push('EXISTS (SELECT 1 FROM json_each(a.genres) WHERE value = @genre)'); }
  return w.join(' AND ');
}

// Listens in the period, oldest first, with their album.
function exportListens(db, filters) {
  const p = {};
  return db.prepare(`SELECT l.*, ${LOCAL_DAY} AS local_day,
      a.title AS album_title, a.artist AS album_artist, a.year AS album_year, a.genres AS album_genres,
      a.musicbrainz_release_group_id, a.discogs_master_id, a.artwork_url
    FROM listens l JOIN albums a ON a.id = l.album_id
    WHERE ${where(filters, p)} ORDER BY l.listened_at, l.id`).all(p);
}

// Albums heard in the period, one per album. order: 'first' (when first heard
// in the period), 'plays' (most listens first) or 'artist'.
function exportAlbums(db, filters, order = 'first') {
  const p = {};
  const by = { plays: 'plays DESC, first_listened', artist: 'a.artist COLLATE NOCASE, a.year, a.title COLLATE NOCASE' }[order] || 'first_listened, a.id';
  return db.prepare(`SELECT a.id, a.title, a.artist, a.year, a.artwork_url, a.musicbrainz_release_group_id,
      COUNT(*) AS plays, MIN(l.listened_at) AS first_listened, MAX(l.listened_at) AS last_listened
    FROM listens l JOIN albums a ON a.id = l.album_id
    WHERE ${where(filters, p)} GROUP BY a.id ORDER BY ${by}`).all(p);
}

const pad = n => String(n).padStart(2, '0');
// Local time of day for a timestamp ('' for date-only listens).
const localTime = s => (!s || s.length === 10 ? '' : (d => `${pad(d.getHours())}:${pad(d.getMinutes())}`)(new Date(s)));
const genreList = json => { try { return JSON.parse(json || '[]') || []; } catch { return []; } };

const CSV_COLUMNS = [
  ['date', l => l.local_day],
  ['time', l => localTime(l.listened_at)],
  ['artist', l => l.album_artist],
  ['album', l => l.album_title],
  ['year', l => l.album_year],
  ['format', l => l.format || (l.source === 'roon' ? 'roon' : '')],
  ['service', l => l.service],
  ['edition', l => l.edition],
  ['genres', l => genreList(l.album_genres).join('; ')],
  ['notes', l => l.notes],
  ['source', l => l.source],
  ['zone', l => l.zone_name],
  ['tracks_played', l => l.tracks_played],
  ['minutes_played', l => (l.played_seconds ? Math.round(l.played_seconds / 60) : '')],
  ['listened_at', l => l.listened_at],
  ['ended_at', l => l.ended_at],
  ['musicbrainz_release_group_id', l => l.musicbrainz_release_group_id],
  ['discogs_release_id', l => l.discogs_release_id],
  ['discogs_master_id', l => l.discogs_master_id],
  ['listen_id', l => l.id],
  ['album_id', l => l.album_id],
];

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// UTF-8 with a byte order mark so Excel reads accents correctly; CRLF per RFC 4180.
function toCsv(listens) {
  const lines = [CSV_COLUMNS.map(c => c[0]).join(',')];
  for (const l of listens) lines.push(CSV_COLUMNS.map(([, get]) => csvCell(get(l))).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// Everything about each listen and its album, including the tracks heard.
function toJson(db, listens, { filters, version }) {
  const albums = new Map();
  const albumRow = db.prepare('SELECT * FROM albums WHERE id = ?');
  const tracks = db.prepare('SELECT track, artist, length_seconds, played_seconds, started_at, ended_at FROM track_plays WHERE listen_id = ? ORDER BY started_at, id');
  const out = listens.map(l => {
    if (!albums.has(l.album_id)) {
      const { match_key, ...a } = albumRow.get(l.album_id);
      a.genres = genreList(a.genres);
      albums.set(a.id, a);
    }
    const { local_day, album_title, album_artist, album_year, album_genres, musicbrainz_release_group_id, discogs_master_id, artwork_url, ...listen } = l;
    listen.date = local_day;
    listen.tracks = l.source === 'roon' ? tracks.all(l.id) : [];
    return listen;
  });
  return {
    app: 'fermata', version, exported_at: new Date().toISOString(),
    period: { from: filters.from, to: filters.to },
    filters: { format: filters.format, genre: filters.genre, source: filters.source },
    counts: { listens: out.length, albums: albums.size },
    albums: [...albums.values()],
    listens: out,
  };
}

// fermata-listens-2026-01-01-to-2026-12-31.csv
function fileName(kind, f, ext) {
  const today = (d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`)(new Date());
  const span = f.from || f.to ? `${f.from || 'start'}-to-${f.to || today}` : `all-${today}`;
  const extra = [f.format, f.genre, f.source].filter(Boolean).map(s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-')).join('-');
  return `fermata-${kind}-${span}${extra ? '-' + extra : ''}.${ext}`;
}

module.exports = { parseFilters, exportListens, exportAlbums, toCsv, toJson, fileName, csvCell };
