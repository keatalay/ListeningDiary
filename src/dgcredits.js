'use strict';
// Personnel from Discogs, which often lists the full band on jazz records
// where MusicBrainz has little. Credits come from the pressing picked for a
// listen, else the album's main release on Discogs; they're saved as the
// album's 'discogs' credits (src/people.js) and the lookups cached in
// discogs_cache (migration 007).
const dg = require('./discogs');
const { saveDiscogsCredits } = require('./people');

const VERSION = 1; // bump to re-file credits after changing how releases are read
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
const VARIOUS = 194; // Discogs' "Various"

const WRITING = /writ|compos|lyric|music by|words by|songwriter|arrang|libretto/i;
const PRODUCTION = /produc|engineer|mix|master|record|lacquer|cut by|design|photo|liner|notes|artwork|art by|art direction|layout|illustrat|typograph|supervis|coordinat|edit|transfer|management|a&r|technician|executive|sleeve|cover|label|copyright|phonographic|distributed|licensed|manufactured|marketed/i;

// "Bass [Acoustic], Liner Notes" -> ["Bass [Acoustic]", "Liner Notes"]
function splitRoles(s) {
  const out = []; let cur = '', depth = 0;
  for (const ch of String(s || '')) {
    if (ch === '[') depth++;
    if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && !depth) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// "Bass [Acoustic]" -> { role: "bass (acoustic)", kind: "performer" }
function readRole(r) {
  const m = /^(.*?)\s*\[(.*)\]\s*$/.exec(r);
  const base = (m ? m[1] : r).trim(), detail = m ? m[2].trim() : '';
  const kind = WRITING.test(base) ? 'writing' : PRODUCTION.test(base) ? 'production' : 'performer';
  const role = (base + (detail ? ` (${detail})` : '')).toLowerCase().replace(/-by$/, ' by');
  return { role, kind };
}

// A Discogs release as credit rows: [{discogs_id, name, credited_as, kind, roles, ambiguous}]
function releaseCredits(r) {
  const by = new Map();
  const add = (a, kind, role) => {
    if (!a || !a.id || a.id === VARIOUS || !a.name) return;
    const k = a.id + '\u0001' + kind;
    if (!by.has(k)) {
      by.set(k, { discogs_id: a.id, name: dg.cleanArtist(a.name), credited_as: a.anv ? dg.cleanArtist(a.anv) : null,
        kind, roles: [], ambiguous: /\(\d+\)\s*$/.test(a.name) });
    }
    const e = by.get(k);
    if (role && !e.roles.includes(role)) e.roles.push(role);
  };
  for (const a of r.artists || []) add(a, 'artist', null);
  const extra = [...(r.extraartists || []), ...(r.tracklist || []).flatMap(t => t.extraartists || [])];
  for (const a of extra) for (const raw of splitRoles(a.role)) { const { role, kind } = readRole(raw); add(a, kind, role); }
  return [...by.values()];
}

function cacheGet(db, key) {
  const row = db.prepare('SELECT data, fetched_at FROM discogs_cache WHERE key = ?').get(key);
  if (!row) return undefined;
  if (row.data) return JSON.parse(row.data);
  return Date.now() - Date.parse(row.fetched_at) < MISS_TTL_MS ? null : undefined;
}
function cachePut(db, key, data) {
  db.prepare(`INSERT INTO discogs_cache (key, data) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(key, data == null ? null : JSON.stringify(data));
}
async function cached(db, key, fetchFn) {
  const hit = cacheGet(db, key);
  if (hit !== undefined) return hit;
  const v = await fetchFn();
  cachePut(db, key, v);
  return v;
}

// The pressing chosen on the album's latest listen, if any.
function chosenRelease(db, albumId) {
  const r = db.prepare(`SELECT discogs_release_id FROM listens WHERE album_id = ? AND discogs_release_id IS NOT NULL
    ORDER BY listened_at DESC, id DESC LIMIT 1`).get(albumId);
  return r ? r.discogs_release_id : null;
}

// Whether an album's Discogs credits need (re)filing: never looked at, or a
// different pressing has been picked since.
function needsDiscogs(db, albumId) {
  if (!dg.appCredentials()) return false;
  const a = db.prepare('SELECT discogs_credits_from AS f FROM albums WHERE id = ?').get(albumId);
  if (!a) return false;
  if (!a.f) return true;
  const chosen = chosenRelease(db, albumId);
  if (chosen && a.f !== `${chosen}:${VERSION}`) return true;
  return a.f !== 'none' && !a.f.endsWith(':' + VERSION);
}

// Look the album up on Discogs (through the cache) and file its credits.
// Returns { release_id, url } or null when Discogs has nothing for it.
async function discogsCredits(db, albumId, opts = {}) {
  const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
  if (!a) return null;
  let releaseId = chosenRelease(db, a.id);
  if (!releaseId) {
    let master = a.discogs_master_id;
    if (master == null) {
      const hit = await dg.findMaster(a.artist, a.title, opts);
      master = hit && hit.discogs_master_id ? hit.discogs_master_id : 0;
      db.prepare('UPDATE albums SET discogs_master_id = ? WHERE id = ?').run(master, a.id);
    }
    if (master) {
      const m = await cached(db, 'master:' + master, async () => {
        const body = await dg.request(`/masters/${Number(master)}`, opts);
        return body ? { main_release: body.main_release || null } : null;
      });
      releaseId = m && m.main_release;
    }
  }
  if (!releaseId) { saveDiscogsCredits(db, a.id, [], 'none'); return null; }
  const rel = await cached(db, `release:${releaseId}:v${VERSION}`, async () => {
    const body = await dg.request(`/releases/${Number(releaseId)}`, opts);
    return body ? { release_id: body.id, url: body.uri || `https://www.discogs.com/release/${body.id}`, rows: releaseCredits(body) } : null;
  });
  if (!rel) { saveDiscogsCredits(db, a.id, [], 'none'); return null; }
  saveDiscogsCredits(db, a.id, rel.rows, `${releaseId}:${VERSION}`);
  return { release_id: rel.release_id, url: rel.url };
}

// The source of an album's filed Discogs credits, from the cache only.
function filedRelease(db, albumId) {
  const a = db.prepare('SELECT discogs_credits_from AS f FROM albums WHERE id = ?').get(albumId);
  const id = a && a.f && a.f !== 'none' ? Number(a.f.split(':')[0]) : null;
  return id ? { release_id: id, url: `https://www.discogs.com/release/${id}` } : null;
}

module.exports = { discogsCredits, needsDiscogs, filedRelease, releaseCredits, readRole, splitRoles, VERSION };
