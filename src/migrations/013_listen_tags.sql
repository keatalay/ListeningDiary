-- Tags on listens: free text the person types on a listen's page, offered
-- again as they type on other listens, shown in the diary and used to filter
-- it. A tag keeps the spelling it was first typed with; matching ignores case.
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS listen_tags (
  listen_id INTEGER NOT NULL REFERENCES listens(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (listen_id, tag_id)
);
CREATE INDEX IF NOT EXISTS listen_tags_tag ON listen_tags(tag_id);
