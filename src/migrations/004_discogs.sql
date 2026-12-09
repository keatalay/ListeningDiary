-- Discogs: the album's master release, the exact pressing of a listen, and a
-- small key/value table for app settings such as the Discogs sign-in.
ALTER TABLE albums ADD COLUMN discogs_master_id INTEGER;
ALTER TABLE listens ADD COLUMN discogs_release_id INTEGER;
ALTER TABLE listens ADD COLUMN edition TEXT;  -- e.g. "Vinyl, LP, Reissue · Blue Note BLP 1577 · US · 1958"
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
