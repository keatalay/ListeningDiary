'use strict';
// Release details and credits from MusicBrainz for the album and Now Playing
// pages: release date, label, genres, track list and who played/produced what.
// Results are cached in the mb_cache table (misses for a week, finds for good).
const { mbGet } = require('./musicbrainz');
const { matchKey } = require('./db');
const { saveCredits } = require('./people');

const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
// Bumped when summaries gain fields that older cached ones lack. v2: credits
// carry MusicBrainz artist ids, so people can be linked across albums.
const INFO_VERSION = 2;
const inflight = new Map();

// "Abbey Road (Remastered 2009)" -> "Abbey Road"
function cleanTitle(s) {
  return String(s || '')
    .replace(/\s*[\(\[][^\)\]]*(remaster|edition|deluxe|expanded|anniversary|version|mono|stereo|bonus)[^\)\]]*[\)\]]/gi, '')
    .trim();
}
const lucene = s => '"' + String(s).replace(/[\\"]/g, '\\$&') + '"';
const creditName = ac => (ac || []).map(c => c.name + (c.joinphrase || '')).join('');

// Find the release group for an album by name. Only a confident match counts.
async function findReleaseGroup(artist, title, opts) {
  const q = `releasegroup:${lucene(cleanTitle(title))}` + (artist && !/^various artists$/i.test(artist) ? ` AND artist:${lucene(artist)}` : '');
  const body = await mbGet(`release-group?limit=5&query=${encodeURIComponent(q)}`, opts);
  const groups = (body && body['release-groups']) || [];
  const best = groups.find(g => Number(g.score) >= 90);
  return best ? best.id : null;
}

// Prefer the earliest official release, which is usually the original edition.
function pickRelease(releases) {
  const rs = [...(releases || [])];
  const rank = r => [r.status === 'Official' ? 0 : 1, r.date ? r.date.padEnd(10, '9') : '9999'];
  rs.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1].localeCompare(y[1]); });
  return rs[0] || null;
}

const VARIOUS = '89ad4ac3-39f7-470e-963a-56509c546377'; // MusicBrainz "Various Artists"
const ROLE_TYPES = new Set(['instrument', 'vocal', 'performer', 'performing orchestra', 'conductor', 'chorus master', 'concertmaster']);

// A relationship to an artist as a credit line: "guitar", "producer", "lead vocals"...
function role(rel) {
  const attrs = (rel.attributes || []).filter(a => !['additional', 'guest', 'solo', 'co', 'executive', 'assistant'].includes(a));
  if (rel.type === 'vocal') return attrs.length ? attrs.join(', ') : 'vocals';
  if (rel.type === 'instrument') return attrs.length ? attrs.join(', ') : 'instruments';
  const prefix = (rel.attributes || []).filter(a => ['co', 'executive', 'assistant', 'additional'].includes(a));
  return [...prefix, rel.type].join(' ');
}

function artistRels(relations) {
  return (relations || []).filter(r => r['target-type'] === 'artist' && r.artist).map(r => ({
    id: r.artist.id || null, name: r['target-credit'] || r.artist.name, artist_name: r.artist.name,
    role: role(r), kind: ROLE_TYPES.has(r.type) ? 'performer' : 'production',
  }));
}

// Group credit lines by person (their MusicBrainz id, else the name):
// [{id, name, artist_name, roles: [...], kind}]
const personKey = c => (c.id || 'name:' + c.name) + '\u0001' + c.kind;
function mergeCredits(list) {
  const by = new Map();
  for (const c of list) {
    const k = personKey(c);
    if (!by.has(k)) by.set(k, { id: c.id || null, name: c.name, artist_name: c.artist_name || c.name, kind: c.kind, roles: [] });
    const e = by.get(k);
    if (!e.roles.includes(c.role)) e.roles.push(c.role);
  }
  return [...by.values()];
}

function summarizeRelease(rg, rel) {
  const media = (rel.media || []).map(m => ({
    position: m.position, format: m.format || null, title: m.title || null,
    tracks: (m.tracks || []).map(t => {
      const rec = t.recording || {};
      const works = (rec.relations || []).filter(r => r['target-type'] === 'work' && r.work);
      const writers = works.flatMap(w => (w.work.relations || []).filter(r => r['target-type'] === 'artist' && r.artist)
        .map(r => ({ id: r.artist.id || null, name: r.artist.name, artist_name: r.artist.name, role: r.type, kind: 'writing' })));
      return {
        number: t.number || String(t.position), title: t.title, length_ms: t.length || rec.length || null,
        artist: creditName(t['artist-credit']) || null,
        credits: mergeCredits([...artistRels(rec.relations), ...writers]),
      };
    }),
  }));
  // Album-wide credits: release relationships plus everyone credited on the
  // recordings, with how many tracks they appear on.
  const perTrack = new Map();
  for (const m of media) for (const t of m.tracks) for (const c of t.credits) {
    for (const r of c.roles) {
      const k = personKey(c) + '\u0001' + r;
      if (!perTrack.has(k)) perTrack.set(k, { c, r, n: 0 });
      perTrack.get(k).n++;
    }
  }
  const trackCount = media.reduce((a, m) => a + m.tracks.length, 0);
  const credits = mergeCredits([
    ...artistRels(rel.relations),
    ...[...perTrack.values()].map(({ c, r, n }) => ({ ...c, role: n < trackCount && trackCount > 1 ? `${r} (${n} track${n === 1 ? '' : 's'})` : r })),
  ]);
  const genres = [...(rg.genres || []), ...(rel.genres || [])].sort((a, b) => (b.count || 0) - (a.count || 0)).map(g => g.name);
  const ac = rg['artist-credit'] || rel['artist-credit'] || [];
  return {
    v: INFO_VERSION,
    release_group_id: rg.id,
    release_id: rel.id,
    title: rg.title || rel.title,
    artist: creditName(ac) || null,
    // The album's own artists (leaders), with ids, for linking like credits.
    artists: ac.filter(c => c.artist && c.artist.id && c.artist.id !== VARIOUS).map(c => ({ id: c.artist.id, name: c.name || c.artist.name, artist_name: c.artist.name })),
    type: [rg['primary-type'], ...(rg['secondary-types'] || [])].filter(Boolean).join(' + ') || null,
    first_release_date: rg['first-release-date'] || rel.date || null,
    release_date: rel.date || null,
    country: rel.country || null,
    labels: (rel['label-info'] || []).filter(li => li.label).map(li => ({ name: li.label.name, catalog_number: li['catalog-number'] || null })),
    genres: [...new Set(genres)].slice(0, 6),
    media,
    credits,
    // Encyclopedia links on the release group, for the album page's About
    // blurb. null: looked, none linked (undefined in summaries cached before).
    ...wikiLinks(rg.relations),
    cover_url: `https://coverartarchive.org/release-group/${rg.id}/front-500`,
    musicbrainz_url: `https://musicbrainz.org/release-group/${rg.id}`,
  };
}

// The release group's Wikidata item ("Q123") and any direct Wikipedia link.
function wikiLinks(relations) {
  const urls = (relations || []).filter(r => r.url && r.url.resource);
  const wd = urls.find(r => r.type === 'wikidata');
  const wp = urls.find(r => r.type === 'wikipedia');
  const q = wd && /\/(Q\d+)$/.exec(wd.url.resource);
  return { wikidata: q ? q[1] : null, wikipedia_url: wp ? wp.url.resource : null };
}

async function fetchInfo({ artist, title, mbid }, opts) {
  const rgid = mbid || await findReleaseGroup(artist, title, opts);
  if (!rgid) return null;
  const rg = await mbGet(`release-group/${rgid}?inc=releases+genres+artist-credits+url-rels`, opts);
  if (!rg) return null;
  const pick = pickRelease(rg.releases);
  if (!pick) return null;
  const rel = await mbGet(`release/${pick.id}?inc=recordings+artist-credits+labels+genres+artist-rels+recording-level-rels+work-rels+work-level-rels`, opts);
  return rel ? summarizeRelease(rg, rel) : null;
}

// Keep albums.genres (used by the diary's genre filter) in step with the
// lookup. Lookups that found nothing leave it unknown, so a later find counts.
function saveGenres(db, albumId, info) {
  if (!info) return;
  const json = JSON.stringify((info.genres || []).map(g => String(g).toLowerCase()));
  // An empty list only marks the album as looked up; it never replaces genres
  // found elsewhere (Discogs).
  try { db.prepare(`UPDATE albums SET genres = ? WHERE id = ? AND genres_manual = 0 AND genres IS NOT ?${json === '[]' ? ' AND genres IS NULL' : ''}`).run(json, albumId, json); }
  catch { /* older schema */ }
}

// Cached lookup. album: {artist, title, mbid?, id?}. Remembers the release
// group on the album row (when id is given) so later lookups go straight to it.
// A summary cached by an older version is still served, but looked up again
// first (opts.cacheOnly treats it as missing, so the prefetcher refreshes it);
// if MusicBrainz can't be reached the old one stands in, unless opts.strict.
async function albumInfo(db, album, opts = {}) {
  // Identified manually via Discogs: MusicBrainz isn't asked about it.
  if (album.id && identified(db, album.id)) return null;
  const key = album.mbid ? 'rg:' + album.mbid : 'q:' + matchKey(album.artist, cleanTitle(album.title));
  const row = db.prepare('SELECT data, fetched_at FROM mb_cache WHERE key = ?').get(key);
  const cached = row && row.data ? JSON.parse(row.data) : null;
  const old = cached && (cached.v || 1) < INFO_VERSION ? cached : null;
  if (row && !old && (cached || Date.now() - Date.parse(row.fetched_at) < MISS_TTL_MS)) {
    if (album.id) { saveGenres(db, album.id, cached); saveCredits(db, album.id, cached); }
    return cached;
  }
  if (old && album.id) saveGenres(db, album.id, old);
  if (opts.cacheOnly) return undefined;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    let info;
    try { info = await fetchInfo(album, opts); }
    catch (e) { if (old && !opts.strict) return old; throw e; }
    // Gone from MusicBrainz since? Keep what we had rather than forget it.
    if (!info && old) info = { ...old, v: INFO_VERSION };
    db.prepare(`INSERT INTO mb_cache (key, data) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(key, info ? JSON.stringify(info) : null);
    if (album.id) { saveGenres(db, album.id, info); saveCredits(db, album.id, info); }
    if (info && album.id) {
      db.prepare('UPDATE albums SET musicbrainz_release_group_id = COALESCE(musicbrainz_release_group_id, ?), year = COALESCE(year, ?) WHERE id = ?')
        .run(info.release_group_id, info.first_release_date ? parseInt(info.first_release_date, 10) || null : null, album.id);
    }
    return info;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function identified(db, albumId) {
  try { const a = db.prepare('SELECT discogs_identified FROM albums WHERE id = ?').get(albumId); return !!(a && a.discogs_identified); }
  catch { return false; } // older schema
}

// Save credits for every album whose cached lookup hasn't been filed yet.
// Synchronous and local only: albums not looked up yet are left to the prefetcher.
function backfillCredits(db) {
  let n = 0;
  for (const a of db.prepare('SELECT id, artist, title, musicbrainz_release_group_id AS mbid FROM albums WHERE credits_from IS NULL AND discogs_identified = 0').all()) {
    const key = a.mbid ? 'rg:' + a.mbid : 'q:' + matchKey(a.artist, cleanTitle(a.title));
    const row = db.prepare('SELECT data FROM mb_cache WHERE key = ?').get(key);
    if (row && row.data && saveCredits(db, a.id, JSON.parse(row.data))) n++;
  }
  return n;
}

module.exports = { INFO_VERSION, wikiLinks, backfillCredits, albumInfo, summarizeRelease, pickRelease, cleanTitle, findReleaseGroup };
