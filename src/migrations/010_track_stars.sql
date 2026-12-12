-- Tracks starred on an album page, known by their normalized title (src/stars.js).
CREATE TABLE IF NOT EXISTS track_stars (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  track_key TEXT NOT NULL,
  title TEXT NOT NULL,
  starred_at TEXT NOT NULL,
  PRIMARY KEY (album_id, track_key)
);
