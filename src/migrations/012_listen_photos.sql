-- Photos added to a listen's notes (src/photos.js). The image files live in
-- the data folder's photos/ directory; these rows say whose they are.
CREATE TABLE IF NOT EXISTS listen_photos (
  id INTEGER PRIMARY KEY,
  listen_id INTEGER NOT NULL REFERENCES listens(id) ON DELETE CASCADE,
  file TEXT NOT NULL UNIQUE,
  thumb TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  bytes INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS listen_photos_listen ON listen_photos(listen_id, id);
