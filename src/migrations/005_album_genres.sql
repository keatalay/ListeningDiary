-- Genres of an album from MusicBrainz, most voted first, as a JSON array of
-- names (e.g. ["hard bop","jazz"]). NULL until the album has been looked up.
ALTER TABLE albums ADD COLUMN genres TEXT;
