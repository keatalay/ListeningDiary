-- The album's Discogs release when it has no master release there (0 = none
-- found), so albums MusicBrainz doesn't know can still be shown from Discogs.
ALTER TABLE albums ADD COLUMN discogs_release_id INTEGER;
-- Look again at albums earlier lookups found nothing for (masters only).
UPDATE albums SET discogs_credits_from = NULL WHERE discogs_credits_from = 'none';
