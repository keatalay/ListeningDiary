'use strict';
// Credits across albums: who played on, produced or wrote what, so an album's
// bassist can lead to every other album in the diary they're on. People and
// album_credits (migration 006) are filled from MusicBrainz summaries
// (src/mbinfo.js) whenever an album is looked up or read from the cache.

const KINDS = ['artist', 'performer', 'production', 'writing'];
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Everyone on the album as rows to save: [{mbid, name, credited_as, kind, roles}]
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

// Replace an album's credits with those in a MusicBrainz summary. Cheap to
// call on every lookup: it does nothing when they're already from this one.
function saveCredits(db, albumId, info) {
  if (!info || !albumId || (info.v || 1) < 2 || !info.release_id) return false;
  const from = `${info.release_id}:${info.v}`;
  let cur;
  try { cur = db.prepare('SELECT credits_from FROM albums WHERE id = ?').get(albumId); }
  catch { return false; } // older schema
  if (!cur || cur.credits_from === from) return false;
  const rows = creditRows(info);
  const upsertPerson = db.prepare(`INSERT INTO people (mbid, name) VALUES (?, ?)
    ON CONFLICT(mbid) DO UPDATE SET name = excluded.name RETURNING id`);
  const insert = db.prepare('INSERT INTO album_credits (album_id, person_id, kind, roles, credited_as) VALUES (?, ?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM album_credits WHERE album_id = ?').run(albumId);
    for (const r of rows) {
      const pid = upsertPerson.get(r.mbid, r.name).id;
      insert.run(albumId, pid, r.kind, JSON.stringify(r.roles), r.credited_as !== r.name ? r.credited_as : null);
    }
    db.prepare('UPDATE albums SET credits_from = ? WHERE id = ?').run(from, albumId);
    db.prepare('DELETE FROM people WHERE id NOT IN (SELECT person_id FROM album_credits)').run();
  })();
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

// Every MusicBrainz id credited in a summary (album artists, album and track credits).
function infoPeople(info) {
  if (!info) return [];
  const ids = [...(info.artists || []), ...(info.credits || [])].map(c => c.id);
  for (const m of info.media || []) for (const t of m.tracks || []) for (const c of t.credits || []) ids.push(c.id);
  return ids.filter(Boolean);
}

// A person and the albums in the diary they're credited on, most listened first.
function personDetail(db, mbid, { status = 'accepted' } = {}) {
  const person = db.prepare('SELECT * FROM people WHERE mbid = ?').get(String(mbid));
  if (!person) return null;
  const rows = db.prepare(`SELECT a.id, a.title, a.artist, a.year, a.artwork_url, a.genres, ac.kind, ac.roles, ac.credited_as,
      s.plays, s.last_listened
    FROM album_credits ac JOIN albums a ON a.id = ac.album_id
    JOIN (SELECT album_id, COUNT(*) AS plays, MAX(listened_at) AS last_listened FROM listens WHERE status = @status GROUP BY album_id) s
      ON s.album_id = a.id
    WHERE ac.person_id = @pid`).all({ pid: person.id, status });
  const albums = new Map();
  for (const r of rows) {
    if (!albums.has(r.id)) {
      albums.set(r.id, { id: r.id, title: r.title, artist: r.artist, year: r.year, artwork_url: r.artwork_url, genres: r.genres,
        plays: r.plays, last_listened: r.last_listened, leader: false, roles: [], credited_as: null });
    }
    const a = albums.get(r.id);
    if (r.kind === 'artist') a.leader = true;
    for (const role of JSON.parse(r.roles)) if (!a.roles.includes(role)) a.roles.push(role);
    if (r.credited_as && !a.credited_as) a.credited_as = r.credited_as;
  }
  const list = [...albums.values()].sort((x, y) => y.plays - x.plays || String(y.last_listened).localeCompare(String(x.last_listened)));
  return {
    person: { mbid: person.mbid, name: person.name, musicbrainz_url: `https://musicbrainz.org/artist/${person.mbid}` },
    albums: list,
    stats: { albums: list.length, plays: list.reduce((n, a) => n + a.plays, 0) },
  };
}

// The people on the most diary albums (more than one), for browsing.
function topPeople(db, { limit = 50, status = 'accepted' } = {}) {
  return db.prepare(`SELECT p.mbid, p.name, COUNT(DISTINCT ac.album_id) AS albums,
      GROUP_CONCAT(DISTINCT ac.kind) AS kinds
    FROM people p JOIN album_credits ac ON ac.person_id = p.id
    WHERE EXISTS (SELECT 1 FROM listens l WHERE l.album_id = ac.album_id AND l.status = @status)
    GROUP BY p.id HAVING albums > 1 ORDER BY albums DESC, p.name LIMIT @limit`).all({ limit, status });
}

module.exports = { saveCredits, creditRows, otherAlbumCounts, infoPeople, personDetail, topPeople, MBID };
