'use strict';
// How long an album is and how many tracks it has, for counting listens by a
// share of the album (src/tracker.js). Roon's transport API only describes the
// track that's playing, so this comes from the album's cached MusicBrainz
// lookup, or its Discogs release when that's what the album was identified by.
// Local only and synchronous: lookups themselves happen elsewhere (the
// prefetcher, album pages, or app.js while something's playing).
const { matchKey } = require('./db');
const { cleanTitle } = require('./mbinfo');

const RELEASE_V = 2; // src/dgcredits.js RELEASE_V

function fromSummary(info) {
  if (!info || !Array.isArray(info.media)) return null;
  const tracks = info.media.flatMap(m => m.tracks || []);
  if (!tracks.length) return null;
  const known = tracks.filter(t => t.length_ms > 0);
  // Missing lengths on a few tracks: count them as the average of the rest.
  const seconds = known.length >= tracks.length / 2
    ? Math.round(known.reduce((a, t) => a + t.length_ms, 0) / 1000 * tracks.length / known.length) : null;
  return { tracks: tracks.length, seconds, source: info.source || 'musicbrainz' };
}

function cached(db, table, key) {
  try {
    const r = db.prepare(`SELECT data FROM ${table} WHERE key = ?`).get(key);
    return r && r.data ? JSON.parse(r.data) : null;
  } catch { return null; }
}

// album: { artist, title, image_key? } as the tracker sees it. Returns
// { tracks, seconds } (seconds may be null) or null when nothing's known yet.
function albumShape(db, { artist, title, image_key }) {
  let row = null;
  try {
    row = db.prepare(`SELECT id, musicbrainz_release_group_id AS mbid, discogs_identified, discogs_release_id, discogs_credits_from
      FROM albums WHERE match_key = ? OR (roon_key IS NOT NULL AND roon_key = ?) LIMIT 1`).get(matchKey(artist, title), image_key || '');
  } catch { /* older schema */ }
  if (row && row.discogs_identified && row.discogs_release_id) {
    const d = cached(db, 'discogs_cache', `release:${row.discogs_release_id}:v${RELEASE_V}`);
    const s = fromSummary(d && d.info);
    if (s) return s;
  }
  const keys = [];
  if (row && row.mbid) keys.push('rg:' + row.mbid);
  keys.push('q:' + matchKey(artist, cleanTitle(title)));
  for (const k of keys) {
    const s = fromSummary(cached(db, 'mb_cache', k));
    if (s) return s;
  }
  // Albums MusicBrainz doesn't know: the Discogs release filed for credits.
  const filed = row && row.discogs_credits_from && !/^none/.test(row.discogs_credits_from) ? Number(String(row.discogs_credits_from).split(':')[0]) : null;
  if (filed) {
    const d = cached(db, 'discogs_cache', `release:${filed}:v${RELEASE_V}`);
    const s = fromSummary(d && d.info);
    if (s) return s;
  }
  return null;
}

module.exports = { albumShape, fromSummary };
