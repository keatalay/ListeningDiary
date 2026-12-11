-- Credits from Discogs as well as MusicBrainz. A person may now be known by
-- either id or both, and each album's credits are kept per source so one can
-- be refreshed without the other. Credits are derived data: they're rebuilt
-- from the cached lookups at startup (src/mbinfo.js backfillCredits).
DROP TABLE IF EXISTS album_credits;
DROP TABLE IF EXISTS people;
CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,             -- MusicBrainz artist id
  discogs_id INTEGER UNIQUE,    -- Discogs artist id
  name TEXT NOT NULL,
  name_key TEXT NOT NULL        -- normalized name, for matching the two sources
);
CREATE INDEX people_name_key ON people(name_key);
CREATE TABLE album_credits (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  source TEXT NOT NULL,         -- 'musicbrainz' or 'discogs'
  kind TEXT NOT NULL,           -- artist, performer, production, writing
  roles TEXT NOT NULL,          -- JSON array, e.g. ["double bass"]
  credited_as TEXT,
  PRIMARY KEY (album_id, person_id, source, kind)
);
CREATE INDEX album_credits_person ON album_credits(person_id, album_id);
UPDATE albums SET credits_from = NULL;
-- Which Discogs release the album's Discogs credits came from ('<id>:<version>'),
-- or 'none' when Discogs has nothing for it.
ALTER TABLE albums ADD COLUMN discogs_credits_from TEXT;
-- Discogs lookups (releases, masters), like mb_cache.
CREATE TABLE IF NOT EXISTS discogs_cache (
  key TEXT PRIMARY KEY,
  data TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
