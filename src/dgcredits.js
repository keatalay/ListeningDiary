'use strict';
// Personnel from Discogs, which often lists the full band on jazz records
// where MusicBrainz has little. Credits come from the pressing picked for a
// listen, else the album's main release on Discogs; they're saved as the
// album's 'discogs' credits (src/people.js) and the lookups cached in
// discogs_cache (migration 007).
const dg = require('./discogs');
const { saveDiscogsCredits, discogsOnlyCredits } = require('./people');

const VERSION = 2; // bump to re-file credits after changing how releases are read (2: album info)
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

// "7:42" -> 462000
function durationMs(d) {
  const parts = String(d || '').split(':').map(Number);
  if (!d || parts.some(n => !Number.isFinite(n))) return null;
  return parts.reduce((a, n) => a * 60 + n, 0) * 1000 || null;
}
const joinArtists = list => dg.cleanArtist((list || []).map((a, i, all) =>
  dg.cleanArtist(a.anv || a.name) + (i < all.length - 1 ? (a.join && a.join !== ',' ? ` ${a.join} ` : a.join === ',' ? ', ' : ', ') : '')).join(''));

// A Discogs release as an album summary in the same shape as MusicBrainz's
// (src/mbinfo.js summarizeRelease), for albums MusicBrainz doesn't have.
// Album-wide credits aren't in it: they're the album's filed Discogs credits.
function releaseInfo(r, master) {
  const tracks = [];
  const flat = list => { for (const t of list || []) { if (t.type_ === 'index') flat(t.sub_tracks); else if (t.type_ !== 'heading') tracks.push(t); } };
  flat(r.tracklist);
  const fmt = (r.formats || []).map(f => [f.name, ...(f.descriptions || [])].join(', '));
  const image = (r.images || []).find(i => i.type === 'primary') || (r.images || [])[0];
  // Discogs writes unknown parts of a date as "00": "1966-12-00" -> "1966-12".
  const day = d => d && d !== '0' ? String(d).replace(/(-00)+$/, '') : null;
  return {
    v: 2, source: 'discogs', release_id: r.id,
    title: r.title, artist: joinArtists(r.artists) || null,
    type: fmt[0] || null,
    first_release_date: master && master.year ? String(master.year) : (day(r.released) || (r.year ? String(r.year) : null)),
    release_date: day(r.released),
    country: r.country || null,
    labels: (r.labels || []).map(l => ({ name: dg.cleanArtist(l.name), catalog_number: l.catno && l.catno !== 'none' ? l.catno : null })),
    genres: [...new Set([...(r.styles || []), ...(r.genres || [])].map(g => g.toLowerCase()))].slice(0, 6),
    media: [{ position: 1, format: (r.formats || [])[0] ? r.formats[0].name : null, title: null, tracks: tracks.map(t => ({
      number: t.position || '', title: t.title, length_ms: durationMs(t.duration),
      artist: t.artists && t.artists.length ? joinArtists(t.artists) : null,
      credits: (t.extraartists || []).filter(a => a.id).map(a => ({ key: 'discogs-' + a.id, name: dg.cleanArtist(a.anv || a.name),
        kind: readRole(splitRoles(a.role)[0] || '').kind, roles: splitRoles(a.role).map(x => readRole(x).role) })),
    })) }],
    credits: [], artists: [],
    cover_url: image ? image.uri || image.uri150 || null : null,
    discogs_url: r.uri || `https://www.discogs.com/release/${r.id}`,
  };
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
  let releaseId = chosenRelease(db, a.id), masterInfo = null;
  if (!releaseId) {
    let master = a.discogs_master_id;
    if (master == null) {
      const hit = await dg.findMaster(a.artist, a.title, opts);
      master = hit && hit.discogs_master_id ? hit.discogs_master_id : 0;
      db.prepare('UPDATE albums SET discogs_master_id = ? WHERE id = ?').run(master, a.id);
    }
    if (master) {
      masterInfo = await cached(db, 'master:' + master, async () => {
        const body = await dg.request(`/masters/${Number(master)}`, opts);
        return body ? { main_release: body.main_release || null, year: body.year || null } : null;
      });
      releaseId = masterInfo && masterInfo.main_release;
    }
    // No master on Discogs: perhaps a single release.
    if (!releaseId) {
      let single = a.discogs_release_id;
      if (single == null) {
        const hit = await dg.findRelease(a.artist, a.title, opts);
        single = hit && hit.discogs_release_id ? hit.discogs_release_id : 0;
        db.prepare('UPDATE albums SET discogs_release_id = ? WHERE id = ?').run(single, a.id);
      }
      releaseId = single || null;
    }
  }
  if (!releaseId) { saveDiscogsCredits(db, a.id, [], 'none'); return null; }
  const rel = await cached(db, `release:${releaseId}:v${VERSION}`, async () => {
    const body = await dg.request(`/releases/${Number(releaseId)}`, opts);
    return body ? { release_id: body.id, url: body.uri || `https://www.discogs.com/release/${body.id}`, rows: releaseCredits(body), info: releaseInfo(body, masterInfo) } : null;
  });
  if (!rel) { saveDiscogsCredits(db, a.id, [], 'none'); return null; }
  saveDiscogsCredits(db, a.id, rel.rows, `${releaseId}:${VERSION}`);
  // Genres and year from Discogs when MusicBrainz has none.
  if (rel.info.genres.length) {
    db.prepare("UPDATE albums SET genres = ? WHERE id = ? AND genres_manual = 0 AND (genres IS NULL OR genres = '[]')").run(JSON.stringify(rel.info.genres), a.id);
  }
  const year = parseInt(rel.info.first_release_date, 10);
  if (year) db.prepare('UPDATE albums SET year = COALESCE(year, ?) WHERE id = ?').run(year, a.id);
  return { release_id: rel.release_id, url: rel.url };
}

// Everything the album and Now Playing pages show from Discogs: the release,
// the personnel MusicBrainz lacks, and the release as an album summary (used
// when MusicBrainz has no entry). Looks the album up first if it needs it.
async function albumDiscogs(db, albumId, opts = {}) {
  let release = filedRelease(db, albumId), error = null;
  if (needsDiscogs(db, albumId)) {
    try { release = await discogsCredits(db, albumId, opts); }
    catch (e) { error = e.message; }
  }
  let info = null;
  if (release) {
    const c = db.prepare('SELECT data FROM discogs_cache WHERE key = ?').get(`release:${release.release_id}:v${VERSION}`);
    info = c && c.data ? JSON.parse(c.data).info || null : null;
  }
  return { configured: !!dg.appCredentials(), release, credits: release ? discogsOnlyCredits(db, albumId) : [], info, error };
}

// The source of an album's filed Discogs credits, from the cache only.
function filedRelease(db, albumId) {
  const a = db.prepare('SELECT discogs_credits_from AS f FROM albums WHERE id = ?').get(albumId);
  const id = a && a.f && a.f !== 'none' ? Number(a.f.split(':')[0]) : null;
  return id ? { release_id: id, url: `https://www.discogs.com/release/${id}` } : null;
}

module.exports = { albumDiscogs, releaseInfo, durationMs, discogsCredits, needsDiscogs, filedRelease, releaseCredits, readRole, splitRoles, VERSION };
