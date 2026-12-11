-- 1 when the user identified the album by pasting a Discogs link: its
-- discogs_release_id (and discogs_master_id) are theirs, used instead of
-- automatic matching, and MusicBrainz isn't looked up for it.
ALTER TABLE albums ADD COLUMN discogs_identified INTEGER NOT NULL DEFAULT 0;
