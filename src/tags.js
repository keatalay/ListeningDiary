'use strict';
// Tags on listens (migration 013): free text typed on a listen's page. A tag
// is kept once, with the spelling it was first typed with; the same word in
// another case is the same tag.

const MAX_TAGS = 20, MAX_LEN = 40;

// Clean up typed tags: trimmed, inner spaces collapsed, no duplicates (any case).
function cleanTags(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const t of list) {
    const name = String(t == null ? '' : t).replace(/[\s,]+/g, ' ').trim().slice(0, MAX_LEN).trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase()); out.push(name);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

// Replace a listen's tags. New words become tags; tags no listen uses any more go.
function setListenTags(db, listenId, list) {
  const names = cleanTags(list);
  db.transaction(() => {
    db.prepare('DELETE FROM listen_tags WHERE listen_id = ?').run(listenId);
    const find = db.prepare('SELECT id FROM tags WHERE name = ?');
    const make = db.prepare('INSERT INTO tags (name) VALUES (?)');
    const link = db.prepare('INSERT OR IGNORE INTO listen_tags (listen_id, tag_id, position) VALUES (?, ?, ?)');
    names.forEach((n, i) => {
      const r = find.get(n);
      link.run(listenId, r ? r.id : make.run(n).lastInsertRowid, i);
    });
    sweepTags(db);
  })();
  return listenTags(db, listenId);
}

function listenTags(db, listenId) {
  return db.prepare(`SELECT t.name FROM listen_tags lt JOIN tags t ON t.id = lt.tag_id
    WHERE lt.listen_id = ? ORDER BY lt.position, t.name`).all(listenId).map(r => r.name);
}

function sweepTags(db) {
  db.prepare('DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM listen_tags WHERE tag_id = tags.id)').run();
}

// Every tag in use, with how many diary listens have it, most used first.
// Tags only on listens still waiting in "Heard in Roon" are listed too (0), so
// they're offered while typing.
function listTags(db) {
  return db.prepare(`SELECT t.name AS tag, COUNT(l.id) AS listens
    FROM tags t JOIN listen_tags lt ON lt.tag_id = t.id
    LEFT JOIN listens l ON l.id = lt.listen_id AND l.status = 'accepted'
    GROUP BY t.id ORDER BY listens DESC, t.name COLLATE NOCASE`).all();
}

// SQL for "listen l has this tag" (any case).
function tagWhere(tag, p) {
  if (!tag) return [];
  p.tag = String(tag).trim();
  return ['EXISTS (SELECT 1 FROM listen_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.listen_id = l.id AND t.name = @tag)'];
}

// A JSON array of the listen's tags, for SELECT lists over listens l.
const TAGS_COLUMN = `(SELECT json_group_array(name) FROM (SELECT t.name FROM listen_tags lt JOIN tags t ON t.id = lt.tag_id
  WHERE lt.listen_id = l.id ORDER BY lt.position, t.name)) AS tags`;

module.exports = { cleanTags, setListenTags, listenTags, listTags, tagWhere, sweepTags, TAGS_COLUMN, MAX_TAGS, MAX_LEN };
