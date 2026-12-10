'use strict';
// Release details and credits from MusicBrainz for the album and Now Playing
// pages: release date, label, genres, track list and who played/produced what.
// Results are cached in the mb_cache table (misses for a week, finds for good).
const { mbGet } = require('./musicbrainz');
const { matchKey } = require('./db');

const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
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
    name: r['target-credit'] || r.artist.name, role: role(r), kind: ROLE_TYPES.has(r.type) ? 'performer' : 'production',
  }));
}

// Group credit lines by person: [{name, roles: [...], kind}]
function mergeCredits(list) {
  const by = new Map();
  for (const c of list) {
    const k = c.name + '\u0001' + c.kind;
    if (!by.has(k)) by.set(k, { name: c.name, kind: c.kind, roles: [] });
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
        .map(r => ({ name: r.artist.name, role: r.type, kind: 'writing' })));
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
      const k = c.name + '\u0001' + c.kind + '\u0001' + r;
      perTrack.set(k, (perTrack.get(k) || 0) + 1);
    }
  }
  const trackCount = media.reduce((a, m) => a + m.tracks.length, 0);
  const credits = mergeCredits([
    ...artistRels(rel.relations),
    ...[...perTrack].map(([k, n]) => { const [name, kind, r] = k.split('\u0001'); return { name, kind, role: n < trackCount && trackCount > 1 ? `${r} (${n} track${n === 1 ? '' : 's'})` : r }; }),
  ]);
  const genres = [...(rg.genres || []), ...(rel.genres || [])].sort((a, b) => (b.count || 0) - (a.count || 0)).map(g => g.name);
  return {
    release_group_id: rg.id,
    release_id: rel.id,
    title: rg.title || rel.title,
    artist: creditName(rg['artist-credit'] || rel['artist-credit']) || null,
    type: [rg['primary-type'], ...(rg['secondary-types'] || [])].filter(Boolean).join(' + ') || null,
    first_release_date: rg['first-release-date'] || rel.date || null,
    release_date: rel.date || null,
    country: rel.country || null,
    labels: (rel['label-info'] || []).filter(li => li.label).map(li => ({ name: li.label.name, catalog_number: li['catalog-number'] || null })),
    genres: [...new Set(genres)].slice(0, 6),
    media,
    credits,
    cover_url: `https://coverartarchive.org/release-group/${rg.id}/front-500`,
    musicbrainz_url: `https://musicbrainz.org/release-group/${rg.id}`,
  };
}

async function fetchInfo({ artist, title, mbid }, opts) {
  const rgid = mbid || await findReleaseGroup(artist, title, opts);
  if (!rgid) return null;
  const rg = await mbGet(`release-group/${rgid}?inc=releases+genres+artist-credits`, opts);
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
  try { db.prepare('UPDATE albums SET genres = ? WHERE id = ? AND genres_manual = 0 AND genres IS NOT ?').run(json, albumId, json); }
  catch { /* older schema */ }
}

// Cached lookup. album: {artist, title, mbid?, id?}. Remembers the release
// group on the album row (when id is given) so later lookups go straight to it.
async function albumInfo(db, album, opts = {}) {
  const key = album.mbid ? 'rg:' + album.mbid : 'q:' + matchKey(album.artist, cleanTitle(album.title));
  const row = db.prepare('SELECT data, fetched_at FROM mb_cache WHERE key = ?').get(key);
  if (row && (row.data || Date.now() - Date.parse(row.fetched_at) < MISS_TTL_MS)) {
    const info = row.data ? JSON.parse(row.data) : null;
    if (album.id) saveGenres(db, album.id, info);
    return info;
  }
  if (opts.cacheOnly) return undefined;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const info = await fetchInfo(album, opts);
    db.prepare(`INSERT INTO mb_cache (key, data) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(key, info ? JSON.stringify(info) : null);
    if (album.id) saveGenres(db, album.id, info);
    if (info && album.id) {
      db.prepare('UPDATE albums SET musicbrainz_release_group_id = COALESCE(musicbrainz_release_group_id, ?), year = COALESCE(year, ?) WHERE id = ?')
        .run(info.release_group_id, info.first_release_date ? parseInt(info.first_release_date, 10) || null : null, album.id);
    }
    return info;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

module.exports = { albumInfo, summarizeRelease, pickRelease, cleanTitle, findReleaseGroup };
