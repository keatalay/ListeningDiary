-- Listens added offline (a connected Mac's outbox, later phones) carry the id
-- the device gave them, so sending one twice adds it once.
ALTER TABLE listens ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS listens_client_id ON listens(client_id) WHERE client_id IS NOT NULL;
