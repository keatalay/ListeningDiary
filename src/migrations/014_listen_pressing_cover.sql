-- The cover of the pressing picked for a listen (Discogs), shown for that
-- listen instead of the album's cover. NULL = not looked up yet, '' = the
-- pressing has no image on Discogs.
ALTER TABLE listens ADD COLUMN pressing_artwork_url TEXT;
