-- Roon listens wait in a review queue ('pending') until accepted into the diary.
-- Rejected listens are deleted. Existing listens were already in the diary, so they stay accepted.
ALTER TABLE listens ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('pending', 'accepted'));
CREATE INDEX IF NOT EXISTS listens_status ON listens(status);
