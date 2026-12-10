-- Genres of an album from MusicBrainz, most voted first, as a JSON array of
-- names (e.g. ["hard bop","jazz"]). NULL until the album has been looked up.
ALTER TABLE albums ADD COLUMN genres TEXT;
-- 1 when the genres were typed in by hand (Add a Listen); lookups then leave them alone.
ALTER TABLE albums ADD COLUMN genres_manual INTEGER NOT NULL DEFAULT 0;
