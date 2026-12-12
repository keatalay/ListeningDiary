'use strict';
// "About" blurbs for album and person pages: the introduction of the English
// Wikipedia article. Only articles MusicBrainz links to the release group or
// artist (through Wikidata, or a direct Wikipedia link) are used, or for
// Discogs-only people a Wikipedia link on their Discogs profile; anything
// without a link gets no blurb rather than a guess by name. Wikipedia text is CC BY-SA 4.0,
// so the page shows it with attribution and a link to the article.
// Cached in mb_cache under "wp:" keys: finds for 30 days (an older one still
// stands in when Wikipedia can't be reached), misses for a week.
const { mbGet, UA } = require('./musicbrainz');
const { albumInfo, wikiLinks } = require('./mbinfo');

const LANG = 'en';
const FIND_TTL_MS = 30 * 24 * 3600 * 1000;
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_PARAGRAPHS = 6;
const inflight = new Map();

async function wikiGet(url, { fetchImpl = fetch, timeoutMs = 15000, retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 404) return null;
      if (!res.ok) throw Object.assign(new Error(`Wikipedia ${res.status}`), { retry: res.status === 429 || res.status >= 500 });
      return await res.json();
    } catch (e) {
      const transient = e.retry || e.name === 'TimeoutError' || e.name === 'AbortError' || e instanceof TypeError;
      if (!transient || attempt >= retries) throw e;
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

// The article title on {LANG}.wikipedia.org for a Wikidata item, or null.
async function titleFromWikidata(q, opts) {
  const body = await wikiGet(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(q)}&props=sitelinks&sitefilter=${LANG}wiki&format=json&formatversion=2`, opts);
  const e = body && body.entities && body.entities[q];
  const link = e && e.sitelinks && e.sitelinks[LANG + 'wiki'];
  return link ? link.title : null;
}

// "https://en.wikipedia.org/wiki/Kind_of_Blue" -> "Kind of Blue" (other languages: null).
function titleFromUrl(url) {
  const m = /^https?:\/\/([a-z-]+)\.(?:m\.)?wikipedia\.org\/wiki\/([^?#]+)/.exec(String(url || ''));
  if (!m || m[1] !== LANG) return null;
  try { return decodeURIComponent(m[2]).replace(/_/g, ' '); } catch { return null; }
}

const articleUrl = title => `https://${LANG}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':')}`;

// The article's introduction as plain-text paragraphs: {title, url, paragraphs}.
async function fetchIntro(title, opts) {
  const body = await wikiGet(`https://${LANG}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&formatversion=2&titles=${encodeURIComponent(title)}`, opts);
  const page = body && body.query && (body.query.pages || [])[0];
  if (!page || page.missing || page.invalid) return null;
  const paragraphs = String(page.extract || '').split(/\n+/).map(p => p.trim()).filter(Boolean).slice(0, MAX_PARAGRAPHS);
  if (!paragraphs.length) return null;
  return { title: page.title, url: articleUrl(page.title), paragraphs, source: 'Wikipedia', license: 'CC BY-SA 4.0', license_url: 'https://creativecommons.org/licenses/by-sa/4.0/' };
}

function cached(db, key) {
  const row = db.prepare('SELECT data, fetched_at FROM mb_cache WHERE key = ?').get(key);
  if (!row) return null;
  return { data: row.data ? JSON.parse(row.data) : null, age: Date.now() - Date.parse(row.fetched_at) };
}
function store(db, key, data) {
  db.prepare(`INSERT INTO mb_cache (key, data) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(key, data == null ? null : JSON.stringify(data));
}

// Wikidata/Wikipedia links for a release group. Summaries cached before
// v0.12 don't carry them, so those ask MusicBrainz once more (and remember).
async function links(db, info, opts) {
  if (info.wikidata !== undefined) return { wikidata: info.wikidata, wikipedia_url: info.wikipedia_url || null };
  const key = 'rglinks:' + info.release_group_id;
  const c = cached(db, key);
  if (c && c.data) return c.data;
  const rg = await mbGet(`release-group/${info.release_group_id}?inc=url-rels`, opts);
  const l = wikiLinks(rg && rg.relations);
  store(db, key, l);
  return l;
}

// The About blurb for an album row, or null when there's none to show.
async function albumAbout(db, album, opts = {}) {
  if (album.discogs_identified) return null; // MusicBrainz isn't asked about these
  const info = await albumInfo(db, { id: album.id, artist: album.artist, title: album.title, mbid: album.musicbrainz_release_group_id }, opts);
  if (!info || !info.release_group_id) return null;
  return aboutFromLinks(db, await links(db, info, opts), opts);
}

// The About blurb for a credited person (a people row): the article linked
// from their MusicBrainz artist, else one linked from their Discogs profile.
async function personAbout(db, person, opts = {}) {
  let l = null;
  if (person.mbid) l = await personLinks(db, 'mb:' + person.mbid, async () => {
    const a = await mbGet(`artist/${person.mbid}?inc=url-rels`, opts);
    return wikiLinks(a && a.relations);
  });
  if (!(l && (l.wikidata || titleFromUrl(l.wikipedia_url))) && person.discogs_id) {
    try {
      l = await personLinks(db, 'dg:' + person.discogs_id, async () => {
        const a = await (opts.discogsRequest || require('./discogs').request)(`/artists/${person.discogs_id}`, opts);
        return { wikidata: null, wikipedia_url: ((a && a.urls) || []).find(u => titleFromUrl(u)) || null };
      });
    } catch (e) { if (e.code !== 'NO_DISCOGS') throw e; }
  }
  return l ? aboutFromLinks(db, l, opts) : null;
}

// A person's encyclopedia links, remembered (rechecked after a week when none).
async function personLinks(db, id, lookup) {
  const key = 'personlinks:' + id;
  const c = cached(db, key);
  if (c && c.data && (c.data.wikidata || c.data.wikipedia_url || c.age < MISS_TTL_MS)) return c.data;
  const l = await lookup();
  store(db, key, l);
  return l;
}

// The article for {wikidata, wikipedia_url}, cached.
async function aboutFromLinks(db, l, opts) {
  const ref = l.wikidata || titleFromUrl(l.wikipedia_url);
  if (!ref) return null;
  const key = 'wp:' + LANG + ':' + ref;
  const c = cached(db, key);
  if (c && (c.data ? c.age < FIND_TTL_MS : c.age < MISS_TTL_MS)) return c.data;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    let about;
    try {
      const title = l.wikidata ? await titleFromWikidata(l.wikidata, opts) : ref;
      about = title ? await fetchIntro(title, opts) : null;
    } catch (e) {
      if (c && c.data) return c.data; // keep the older copy
      throw e;
    }
    if (!about && c && c.data) about = c.data; // gone or emptied since? keep what we had
    store(db, key, about);
    return about;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

module.exports = { albumAbout, personAbout, titleFromUrl, articleUrl };
