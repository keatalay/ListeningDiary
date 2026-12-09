-- Cached MusicBrainz lookups (release details and credits) for the album and
-- Now Playing pages, so each album is fetched once rather than on every view.
CREATE TABLE IF NOT EXISTS mb_cache (
  key TEXT PRIMARY KEY,
  data TEXT,              -- JSON, or NULL when nothing was found
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Paging the diary by (listened_at, id) and filtering by status.
CREATE INDEX IF NOT EXISTS listens_status_when ON listens(status, listened_at, id);
CREATE INDEX IF NOT EXISTS track_plays_listen ON track_plays(listen_id);
