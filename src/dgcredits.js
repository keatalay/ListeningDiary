'use strict';
// Personnel from Discogs, which often lists the full band on jazz records
// where MusicBrainz has little. Credits come from the pressing picked for a
// listen (or the release the album was identified as), merged with its
// master's main release, which is where Discogs usually keeps the full
// personnel; with no pressing, from the main release alone. They're saved as the
// album's 'discogs' credits (src/people.js) and the lookups cached in
// discogs_cache (migration 007).
const dg = require('./discogs');
const { saveDiscogsCredits, discogsOnlyCredits, replaceCredits } = require('./people');

const VERSION = 4; // bump to re-file credits after changing how they're put together (2: album info, 3: pressing + main release, 4: other pressings when those have none)
const FILL_TRIES = 5; // other pressings read, at most, for personnel the main release lacks
const RELEASE_V = 2; // bump to re-read cached releases after changing what's kept of them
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

// Roles that belong to one pressing and not to the record as a whole.
const PRESSING_ONLY = /master|lacquer|cut by|transfer|press|plated|manufactur|distribut|market|licens|copyright|phonographic|printed|made by|glass|^label|rights society|reissue/i;

// A pressing's credit rows with the main release's added: people and roles
// the pressing doesn't list, leaving out the main release's pressing-specific
// roles (mastering, lacquer cut and the like), which don't apply to it.
function mergeCredits(pressing, main) {
  const out = pressing.map(r => ({ ...r, roles: [...r.roles] }));
  const by = new Map(out.map(r => [r.discogs_id + '\u0001' + r.kind, r]));
  for (const r of main || []) {
    const roles = r.roles.filter(role => !PRESSING_ONLY.test(role));
    if (r.kind !== 'artist' && !roles.length) continue;
    const k = r.discogs_id + '\u0001' + r.kind;
    const e = by.get(k);
    if (e) { for (const role of roles) if (!e.roles.includes(role)) e.roles.push(role); continue; }
    const row = { ...r, roles };
    by.set(k, row); out.push(row);
  }
  return out;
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

const masterOf = (db, master, opts) => cached(db, 'master:' + master, async () => {
  const body = await dg.request(`/masters/${Number(master)}`, opts);
  return body ? { main_release: body.main_release || null, year: body.year || null } : null;
});
// A master's pressings (release ids), oldest first, from the first page.
const versionIdsOf = (db, master, opts) => cached(db, 'versions:' + master, async () => {
  const v = await dg.versions(master, { perPage: 25, fetchImpl: opts.fetchImpl });
  return v ? v.versions.map(x => x.discogs_release_id).filter(Boolean) : null;
});
const releaseOf = (db, releaseId, masterInfo, opts) => cached(db, `release:${releaseId}:v${RELEASE_V}`, async () => {
  const body = await dg.request(`/releases/${Number(releaseId)}`, opts);
  return body ? { release_id: body.id, master_id: body.master_id || null, url: body.uri || `https://www.discogs.com/release/${body.id}`,
    rows: releaseCredits(body), info: releaseInfo(body, masterInfo) } : null;
});

// The front cover of one pressing (a listen's), or null when Discogs has no
// image for it. Shares the release cache with credit lookups.
async function pressingCover(db, releaseId, opts = {}) {
  const r = await releaseOf(db, releaseId, null, opts);
  return (r && r.info && r.info.cover_url) || null;
}

// The album's first release year is its master's, when the release was read without it.
const withMaster = (info, master) => (info && master && master.year ? { ...info, first_release_date: String(master.year) } : info);

// Whether credit rows name who played or wrote, not just the album's artist
// (and its pressing's mastering and the like).
const hasPersonnel = rows => rows.some(r => r.kind === 'performer' || r.kind === 'writing');

// Discogs often keeps a record's personnel on one pressing only (say, the CD)
// while its main release (the first LP) lists just the artist. The first
// other pressing that names who played, or null.
async function creditedVersion(db, master, skip, opts) {
  const ids = ((await versionIdsOf(db, master, opts)) || []).filter(id => !skip.includes(id)).slice(0, FILL_TRIES);
  for (const id of ids) {
    const r = await releaseOf(db, id, null, opts);
    if (r && hasPersonnel(r.rows)) return r;
  }
  return null;
}

// A filed "nothing on Discogs" from an earlier version of the lookup.
const staleNone = f => f === 'none' || (/^none:/.test(f) && f !== 'none:' + VERSION);

// The release the user identified the album as, if they did.
function identifiedRelease(db, albumId) {
  const a = db.prepare('SELECT discogs_identified, discogs_release_id FROM albums WHERE id = ?').get(albumId);
  return a && a.discogs_identified && a.discogs_release_id ? a.discogs_release_id : null;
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
  const chosen = identifiedRelease(db, albumId) || chosenRelease(db, albumId);
  if (chosen && a.f !== `${chosen}:${VERSION}`) return true;
  if (/^none/.test(a.f)) return staleNone(a.f);
  return !a.f.endsWith(':' + VERSION);
}

// Look the album up on Discogs (through the cache) and file its credits.
// Returns { release_id, url } or null when Discogs has nothing for it.
async function discogsCredits(db, albumId, opts = {}) {
  const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
  if (!a) return null;
  // Nothing found last time, by an older lookup: search again from scratch.
  if (a.discogs_credits_from && staleNone(a.discogs_credits_from) && !a.discogs_identified) {
    db.prepare('UPDATE albums SET discogs_master_id = NULLIF(discogs_master_id, 0), discogs_release_id = NULLIF(discogs_release_id, 0) WHERE id = ?').run(a.id);
    a.discogs_master_id = a.discogs_master_id || null; a.discogs_release_id = a.discogs_release_id || null;
  }
  // A release the user identified the album as comes first.
  let releaseId = a.discogs_identified && a.discogs_release_id ? a.discogs_release_id : chosenRelease(db, a.id), masterInfo = null;
  if (a.discogs_identified && a.discogs_master_id) masterInfo = await masterOf(db, a.discogs_master_id, opts);
  if (!releaseId) {
    let master = a.discogs_master_id;
    if (master == null) {
      const hit = await dg.findMaster(a.artist, a.title, opts);
      master = hit && hit.discogs_master_id ? hit.discogs_master_id : 0;
      db.prepare('UPDATE albums SET discogs_master_id = ? WHERE id = ?').run(master, a.id);
    }
    if (master) {
      masterInfo = await masterOf(db, master, opts);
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
  if (!releaseId) { saveDiscogsCredits(db, a.id, [], 'none:' + VERSION); return null; }
  const rel = await releaseOf(db, releaseId, masterInfo, opts);
  if (!rel) { saveDiscogsCredits(db, a.id, [], 'none:' + VERSION); return null; }
  // A pressing often lists little or no personnel; its master's main release
  // usually has the full credits, so those are added.
  let rows = rel.rows, mainId = null;
  const masterId = rel.master_id || (a.discogs_master_id > 0 ? a.discogs_master_id : null);
  if (masterId) {
    const m = masterInfo && masterInfo.main_release ? masterInfo : await masterOf(db, masterId, opts);
    if (m && m.main_release && m.main_release !== rel.release_id) {
      const main = await releaseOf(db, m.main_release, m, opts);
      if (main) { rows = mergeCredits(rel.rows, main.rows); mainId = main.release_id; }
    }
  }
  let fillId = null;
  if (!hasPersonnel(rows) && masterId) {
    const fill = await creditedVersion(db, masterId, [rel.release_id, mainId].filter(Boolean), opts);
    if (fill) { rows = mergeCredits(rows, fill.rows); fillId = fill.release_id; }
  }
  saveDiscogsCredits(db, a.id, rows, `${releaseId}:${VERSION}`);
  // Genres and year from Discogs when MusicBrainz has none.
  if (rel.info.genres.length) {
    db.prepare("UPDATE albums SET genres = ? WHERE id = ? AND genres_manual = 0 AND (genres IS NULL OR genres = '[]')").run(JSON.stringify(rel.info.genres), a.id);
  }
  const year = parseInt(rel.info.first_release_date, 10);
  if (year) db.prepare('UPDATE albums SET year = COALESCE(year, ?) WHERE id = ?').run(year, a.id);
  return { release_id: rel.release_id, url: rel.url, main_release_id: mainId, credits_release_id: fillId };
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
    const c = db.prepare('SELECT data FROM discogs_cache WHERE key = ?').get(`release:${release.release_id}:v${RELEASE_V}`);
    info = c && c.data ? JSON.parse(c.data).info || null : null;
    const a = db.prepare('SELECT discogs_master_id AS m FROM albums WHERE id = ?').get(albumId);
    if (info && a && a.m) info = withMaster(info, cacheGet(db, 'master:' + a.m));
  }
  const identified = !!identifiedRelease(db, albumId);
  return { configured: !!dg.appCredentials(), identified, release, credits: release ? discogsOnlyCredits(db, albumId) : [], info, error };
}

// ---- Identify manually via Discogs -------------------------------------------
// A Discogs link as { type: 'release' | 'master', id }, or null. Takes the
// links Discogs' pages use ("https://www.discogs.com/release/1234567-Artist-Title",
// "/fr/master/59587", "/sell/release/1234567", the older
// "/Artist-Title/release/1234567"), API links, "[r1234567]"/"[m59587]" and a bare
// release number.
function parseLink(s) {
  s = String(s || '').trim();
  let m = /^\[?([rm])(\d+)\]?$/i.exec(s);
  if (m) return { type: m[1].toLowerCase() === 'm' ? 'master' : 'release', id: Number(m[2]) };
  if (/^\d+$/.test(s)) return { type: 'release', id: Number(s) };
  if (!/(^|\/\/|\.)discogs\.com\b/i.test(s)) return null;
  m = /\/(release|master)s?\/(\d+)/i.exec(s);
  return m ? { type: m[1].toLowerCase(), id: Number(m[2]) } : null;
}

// What a pasted link points at, for showing before it's used:
// { release_id, master_id, title, artist, year, cover_url, summary, url, link_type }.
async function lookupLink(db, link, opts = {}) {
  const l = typeof link === 'string' ? parseLink(link) : link;
  if (!l || !l.id) throw Object.assign(new Error('That isn’t a link to a Discogs release or master release.'), { status: 400 });
  let masterInfo = null, releaseId = l.id;
  if (l.type === 'master') {
    masterInfo = await masterOf(db, l.id, opts);
    if (!masterInfo) throw Object.assign(new Error('Discogs has no master release with that number.'), { status: 404 });
    releaseId = masterInfo.main_release;
  }
  let rel = releaseId ? await releaseOf(db, releaseId, masterInfo, opts) : null;
  if (!rel) throw Object.assign(new Error('Discogs has no release with that number.'), { status: 404 });
  const masterId = l.type === 'master' ? l.id : rel.master_id || null;
  // The album's first year comes from its master release.
  if (!masterInfo && masterId) { masterInfo = await masterOf(db, masterId, opts).catch(() => null); rel = { ...rel, info: withMaster(rel.info, masterInfo) }; }
  const i = rel.info;
  return {
    link_type: l.type, release_id: rel.release_id, master_id: masterId,
    title: i.title, artist: i.artist, year: parseInt(i.first_release_date, 10) || null, cover_url: i.cover_url,
    summary: [i.type, i.labels.map(x => [x.name, x.catalog_number].filter(Boolean).join(' ')).join(', '), i.country, i.release_date].filter(Boolean).join(' · '),
    genres: i.genres, url: l.type === 'master' ? `https://www.discogs.com/master/${l.id}` : rel.url,
  };
}

// Identify an album as the Discogs release (or master's main release) a link
// points at. That release then stands in for automatic matching: its info,
// tracks, cover, personnel, genres and year, and MusicBrainz is left out.
async function identifyAlbum(db, albumId, link, opts = {}) {
  const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
  if (!a) throw Object.assign(new Error('no such album'), { status: 404 });
  const hit = await lookupLink(db, link, opts);
  markIdentified(db, a.id, hit);
  await discogsCredits(db, a.id, opts);
  return hit;
}

// Record (synchronously) that an album is the release lookupLink found.
function markIdentified(db, albumId, hit) {
  db.transaction(() => {
    db.prepare(`UPDATE albums SET discogs_identified = 1, discogs_release_id = ?, discogs_master_id = ?,
      discogs_credits_from = NULL, year = COALESCE(?, year) WHERE id = ?`).run(hit.release_id, hit.master_id || 0, hit.year || null, albumId);
    // MusicBrainz's lookup (possibly of the wrong album) no longer counts.
    replaceCredits(db, albumId, 'musicbrainz', [], { column: 'credits_from', from: 'discogs-identified' });
    // Roon's artwork stays; any other cover came from a lookup and gives way.
    if (hit.cover_url) db.prepare("UPDATE albums SET artwork_url = ? WHERE id = ? AND (artwork_url IS NULL OR artwork_url NOT LIKE '/art/%')").run(hit.cover_url, albumId);
    db.prepare('UPDATE albums SET genres = ? WHERE id = ? AND genres_manual = 0').run(hit.genres && hit.genres.length ? JSON.stringify(hit.genres) : null, albumId);
  })();
}

// Back to automatic matching (MusicBrainz first, then Discogs by name).
function forgetIdentification(db, albumId) {
  db.transaction(() => {
    db.prepare(`UPDATE albums SET discogs_identified = 0, discogs_release_id = NULL, discogs_master_id = NULL,
      discogs_credits_from = NULL, credits_from = NULL WHERE id = ?`).run(albumId);
    db.prepare("UPDATE albums SET genres = NULL WHERE id = ? AND genres_manual = 0").run(albumId);
    db.prepare("DELETE FROM album_credits WHERE album_id = ? AND source = 'discogs'").run(albumId);
    db.prepare('DELETE FROM people WHERE id NOT IN (SELECT person_id FROM album_credits)').run();
  })();
}

// The source of an album's filed Discogs credits, from the cache only.
function filedRelease(db, albumId) {
  const a = db.prepare('SELECT discogs_credits_from AS f FROM albums WHERE id = ?').get(albumId);
  const id = a && a.f && !/^none/.test(a.f) ? Number(a.f.split(':')[0]) : null;
  return id ? { release_id: id, url: `https://www.discogs.com/release/${id}` } : null;
}

module.exports = { pressingCover, parseLink, lookupLink, identifyAlbum, markIdentified, forgetIdentification, identifiedRelease, albumDiscogs, releaseInfo, durationMs, discogsCredits, needsDiscogs, filedRelease, releaseCredits, mergeCredits, readRole, splitRoles, VERSION };
