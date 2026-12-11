-- People credited on albums (players, producers, writers, the album's own
-- artists), keyed by MusicBrainz artist id so the same bassist on two records
-- is one person. Filled from the cached MusicBrainz lookups (src/people.js).
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  mbid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL            -- MusicBrainz's name for the artist
);
-- One row per person, album and kind of credit (artist, performer,
-- production, writing). roles is a JSON array, e.g. ["double bass"].
CREATE TABLE IF NOT EXISTS album_credits (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  roles TEXT NOT NULL,
  credited_as TEXT,             -- the name on this album, when it differs
  PRIMARY KEY (album_id, person_id, kind)
);
CREATE INDEX IF NOT EXISTS album_credits_person ON album_credits(person_id, album_id);
-- Which lookup the album's credits came from ('<release id>:<version>'), so
-- they're only rewritten when that changes. NULL until first saved.
ALTER TABLE albums ADD COLUMN credits_from TEXT;
