'use strict';
// Credits across albums: who played on, produced or wrote what, so an album's
// bassist can lead to every other album in the diary they're on. People and
// album_credits (migrations 006, 007) are filled from MusicBrainz summaries
// (src/mbinfo.js) and Discogs releases (src/dgcredits.js). A person can be
// known by a MusicBrainz id, a Discogs id or both; the two are joined when
// the same name appears on the same album, or on exactly one other person.
const { normalize } = require('./db');

const KINDS = ['artist', 'performer', 'production', 'writing'];
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DGKEY = /^discogs-(\d+)$/;

// The id a person's page goes by: their MusicBrainz id, else "discogs-<id>".
const personKey = p => p.mbid || (p.discogs_id ? 'discogs-' + p.discogs_id : null);

// Find (or make) the person for a credit from one source. c: {mbid?|discogs_id?, name, ambiguous?}
function resolvePerson(db, albumId, c) {
  const idCol = c.mbid ? 'mbid' : 'discogs_id', otherCol = c.mbid ? 'discogs_id' : 'mbid';
  const id = c.mbid || c.discogs_id;
  const nameKey = normalize(c.name);
  const known = db.prepare(`SELECT id FROM people WHERE ${idCol} = ?`).get(id);
  if (known) { db.prepare('UPDATE people SET name = ? WHERE id = ? AND mbid IS NULL').run(c.name, known.id); return known.id; }
  // Same name credited on this album by the other source (by their own name
  // or as credited here, e.g. Discogs' "Ron Carter" vs a credit "R. Carter").
  let match = db.prepare(`SELECT p.id, p.name_key, ac.credited_as FROM album_credits ac JOIN people p ON p.id = ac.person_id
    WHERE ac.album_id = ? AND p.${idCol} IS NULL AND p.${otherCol} IS NOT NULL`).all(albumId)
    .filter(r => r.name_key === nameKey || (r.credited_as && normalize(r.credited_as) === nameKey));
  match = [...new Set(match.map(r => r.id))].map(id => ({ id }));
  // Otherwise the one person of that name known only to the other source.
  // Names Discogs itself marks as shared ("John Smith (2)") never match this way.
  if (match.length !== 1 && !c.ambiguous) {
    match = db.prepare(`SELECT id FROM people WHERE name_key = ? AND ${idCol} IS NULL AND ${otherCol} IS NOT NULL`).all(nameKey);
    if (match.length === 1 && db.prepare('SELECT COUNT(*) AS n FROM people WHERE name_key = ?').get(nameKey).n !== 1) match = [];
  }
  if (match.length === 1) {
    db.prepare(`UPDATE people SET ${idCol} = ?${c.mbid ? ', name = ?' : ''} WHERE id = ?`).run(...(c.mbid ? [id, c.name, match[0].id] : [id, match[0].id]));
    return match[0].id;
  }
  return db.prepare(`INSERT INTO people (${idCol}, name, name_key) VALUES (?, ?, ?)`).run(id, c.name, nameKey).lastInsertRowid;
}

// Replace one source's credits for an album. rows: [{mbid|discogs_id, name, credited_as, kind, roles, ambiguous?}]
function replaceCredits(db, albumId, source, rows, { column, from }) {
  const insert = db.prepare(`INSERT INTO album_credits (album_id, person_id, source, kind, roles, credited_as) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(album_id, person_id, source, kind) DO UPDATE SET roles = excluded.roles`);
  db.transaction(() => {
    db.prepare('DELETE FROM album_credits WHERE album_id = ? AND source = ?').run(albumId, source);
    const seen = new Map();
    for (const r of rows) {
      const pid = resolvePerson(db, albumId, r);
      const k = pid + '\u0001' + r.kind;
      // Two credits that turned out to be one person: merge their roles.
      const roles = [...new Set([...(seen.get(k) || []), ...r.roles])];
      seen.set(k, roles);
      insert.run(albumId, pid, source, r.kind, JSON.stringify(roles), r.credited_as && r.credited_as !== r.name ? r.credited_as : null);
    }
    db.prepare(`UPDATE albums SET ${column} = ? WHERE id = ?`).run(from, albumId);
    db.prepare('DELETE FROM people WHERE id NOT IN (SELECT person_id FROM album_credits)').run();
  })();
}

// Everyone on a MusicBrainz summary as rows to save.
function creditRows(info) {
  const by = new Map();
  const add = (c, kind, roles) => {
    if (!c.id || !MBID.test(c.id)) return;
    const k = c.id + '\u0001' + kind;
    if (!by.has(k)) by.set(k, { mbid: c.id, name: c.artist_name || c.name, credited_as: c.name, kind, roles: [] });
    const e = by.get(k);
    for (const r of roles) if (!e.roles.includes(r)) e.roles.push(r);
  };
  for (const a of info.artists || []) add(a, 'artist', []);
  for (const c of info.credits || []) if (KINDS.includes(c.kind)) add(c, c.kind, c.roles || []);
  return [...by.values()];
}

// Replace an album's MusicBrainz credits with those in a summary. Cheap to
// call on every lookup: it does nothing when they're already from this one.
function saveCredits(db, albumId, info) {
  if (!info || !albumId || (info.v || 1) < 2 || !info.release_id) return false;
  const from = `${info.release_id}:${info.v}`;
  let cur;
  try { cur = db.prepare('SELECT credits_from FROM albums WHERE id = ?').get(albumId); }
  catch { return false; } // older schema
  if (!cur || cur.credits_from === from) return false;
  replaceCredits(db, albumId, 'musicbrainz', creditRows(info), { column: 'credits_from', from });
  return true;
}

// Replace an album's Discogs credits (rows from src/dgcredits.js). from: '<release id>:<version>' or 'none:<version>'.
function saveDiscogsCredits(db, albumId, rows, from) {
  const cur = db.prepare('SELECT discogs_credits_from FROM albums WHERE id = ?').get(albumId);
  if (!cur || cur.discogs_credits_from === from) return false;
  replaceCredits(db, albumId, 'discogs', rows, { column: 'discogs_credits_from', from });
  return true;
}

// For the people credited on a page (MusicBrainz ids), how many other albums
// in the diary each is on: { mbid: count }, leaving out zeros.
function otherAlbumCounts(db, mbids, { excludeAlbumId = null, status = 'accepted' } = {}) {
  const ids = [...new Set((mbids || []).filter(id => MBID.test(id)))];
  if (!ids.length) return {};
  const out = {};
  const stmt = db.prepare(`SELECT p.mbid, COUNT(DISTINCT ac.album_id) AS n
    FROM people p JOIN album_credits ac ON ac.person_id = p.id
    WHERE p.mbid IN (SELECT value FROM json_each(@ids)) AND ac.album_id IS NOT @exclude
      AND EXISTS (SELECT 1 FROM listens l WHERE l.album_id = ac.album_id AND l.status = @status)
    GROUP BY p.id`);
  for (const r of stmt.all({ ids: JSON.stringify(ids), exclude: excludeAlbumId, status })) out[r.mbid] = r.n;
  return out;
}

// Discogs credits on an album for people MusicBrainz doesn't credit there:
// [{key, name, credited_as, kind, roles, others}]
function discogsOnlyCredits(db, albumId, { status = 'accepted' } = {}) {
  const rows = db.prepare(`SELECT p.id, p.mbid, p.discogs_id, p.name, ac.kind, ac.roles, ac.credited_as,
      (SELECT COUNT(DISTINCT o.album_id) FROM album_credits o WHERE o.person_id = p.id AND o.album_id <> ac.album_id
        AND EXISTS (SELECT 1 FROM listens l WHERE l.album_id = o.album_id AND l.status = @status)) AS others
    FROM album_credits ac JOIN people p ON p.id = ac.person_id
    WHERE ac.album_id = @album AND ac.source = 'discogs'
      AND NOT EXISTS (SELECT 1 FROM album_credits m WHERE m.album_id = ac.album_id AND m.person_id = ac.person_id AND m.source = 'musicbrainz')
    ORDER BY ac.rowid`).all({ album: albumId, status });
  return rows.map(r => ({ key: personKey(r), name: r.name, credited_as: r.credited_as, kind: r.kind, roles: JSON.parse(r.roles), others: r.others }));
}

// Every MusicBrainz id credited in a summary (album artists, album and track credits).
function infoPeople(info) {
  if (!info) return [];
  const ids = [...(info.artists || []), ...(info.credits || [])].map(c => c.id);
  for (const m of info.media || []) for (const t of m.tracks || []) for (const c of t.credits || []) ids.push(c.id);
  return ids.filter(Boolean);
}

function findPerson(db, key) {
  key = String(key);
  if (MBID.test(key)) return db.prepare('SELECT * FROM people WHERE mbid = ?').get(key);
  const m = DGKEY.exec(key);
  return m ? db.prepare('SELECT * FROM people WHERE discogs_id = ?').get(Number(m[1])) : null;
}
const validKey = key => MBID.test(String(key)) || DGKEY.test(String(key));

// A person and the albums in the diary they're credited on, most listened first.
function personDetail(db, key, { status = 'accepted' } = {}) {
  const person = findPerson(db, key);
  if (!person) return null;
  const rows = db.prepare(`SELECT a.id, a.title, a.artist, a.year, a.artwork_url, a.genres, ac.kind, ac.roles, ac.credited_as, ac.source,
      s.plays, s.last_listened
    FROM album_credits ac JOIN albums a ON a.id = ac.album_id
    JOIN (SELECT album_id, COUNT(*) AS plays, MAX(listened_at) AS last_listened FROM listens WHERE status = @status GROUP BY album_id) s
      ON s.album_id = a.id
    WHERE ac.person_id = @pid ORDER BY ac.source DESC`).all({ pid: person.id, status }); // MusicBrainz roles first
  const albums = new Map();
  for (const r of rows) {
    if (!albums.has(r.id)) {
      albums.set(r.id, { id: r.id, title: r.title, artist: r.artist, year: r.year, artwork_url: r.artwork_url, genres: r.genres,
        plays: r.plays, last_listened: r.last_listened, leader: false, roles: [], credited_as: null, sources: [] });
    }
    const a = albums.get(r.id);
    if (r.kind === 'artist') a.leader = true;
    if (!a.sources.includes(r.source)) a.sources.push(r.source);
    const have = new Set(a.roles.map(x => x.toLowerCase()));
    for (const role of JSON.parse(r.roles)) if (!have.has(role.toLowerCase())) { a.roles.push(role); have.add(role.toLowerCase()); }
    if (r.credited_as && !a.credited_as) a.credited_as = r.credited_as;
  }
  const list = [...albums.values()].sort((x, y) => y.plays - x.plays || String(y.last_listened).localeCompare(String(x.last_listened)));
  return {
    person: {
      key: personKey(person), mbid: person.mbid, discogs_id: person.discogs_id, name: person.name,
      musicbrainz_url: person.mbid ? `https://musicbrainz.org/artist/${person.mbid}` : null,
      discogs_url: person.discogs_id ? `https://www.discogs.com/artist/${person.discogs_id}` : null,
    },
    albums: list,
    stats: { albums: list.length, plays: list.reduce((n, a) => n + a.plays, 0) },
  };
}

// The people on the most diary albums (more than one), for browsing.
function topPeople(db, { limit = 50, status = 'accepted' } = {}) {
  return db.prepare(`SELECT p.mbid, p.discogs_id, p.name, COUNT(DISTINCT ac.album_id) AS albums
    FROM people p JOIN album_credits ac ON ac.person_id = p.id
    WHERE EXISTS (SELECT 1 FROM listens l WHERE l.album_id = ac.album_id AND l.status = @status)
    GROUP BY p.id HAVING albums > 1 ORDER BY albums DESC, p.name LIMIT @limit`).all({ limit, status })
    .map(p => ({ key: personKey(p), name: p.name, albums: p.albums }));
}

module.exports = {
  saveCredits, saveDiscogsCredits, replaceCredits, creditRows, otherAlbumCounts, discogsOnlyCredits, infoPeople,
  personDetail, topPeople, validKey, personKey, findPerson, MBID,
};
