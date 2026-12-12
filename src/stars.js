'use strict';
// Starred tracks on an album (migration 010). A track is known by its title,
// normalized, so a star stays put whether the track list comes from
// MusicBrainz or Discogs, or the album is identified as another release.
function trackKey(title) {
  return String(title || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function starredTracks(db, albumId) {
  return db.prepare('SELECT title, track_key AS key, starred_at FROM track_stars WHERE album_id = ? ORDER BY starred_at').all(albumId);
}

function setTrackStar(db, albumId, title, starred) {
  const key = trackKey(title);
  if (!key) return;
  if (starred) {
    db.prepare(`INSERT INTO track_stars (album_id, track_key, title, starred_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(album_id, track_key) DO NOTHING`).run(albumId, key, title.trim(), new Date().toISOString());
  } else {
    db.prepare('DELETE FROM track_stars WHERE album_id = ? AND track_key = ?').run(albumId, key);
  }
}

module.exports = { trackKey, starredTracks, setTrackStar };
