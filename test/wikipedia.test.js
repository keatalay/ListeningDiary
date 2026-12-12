'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum } = require('../src/db');
const { albumAbout, titleFromUrl, articleUrl } = require('../src/wikipedia');
const { wikiLinks, summarizeRelease } = require('../src/mbinfo');
const release = require('./fixtures/mb-release-nevermind.json');

// Response shapes match the real APIs (checked against live responses for
// Kind of Blue, 2026-12-12); the article text here is made up.
const RG = 'rg-kob';
const rel = { id: release.id, status: 'Official', date: '1959-08-17' };
const rgBody = (relations) => ({ id: RG, title: 'Kind of Blue', 'primary-type': 'Album', 'first-release-date': '1959-08-17',
  'artist-credit': [{ name: 'Miles Davis', joinphrase: '' }], releases: [rel], relations });
const WIKIDATA_REL = { type: 'wikidata', 'target-type': 'url', direction: 'forward', url: { id: 'u1', resource: 'https://www.wikidata.org/wiki/Q283221' } };
const wikidataBody = { entities: { Q283221: { type: 'item', id: 'Q283221', sitelinks: { enwiki: { site: 'enwiki', title: 'Kind of Blue', badges: [] } } } }, success: 1 };
const extractBody = { batchcomplete: true, query: { pages: [{ pageid: 196161, ns: 0, title: 'Kind of Blue',
  extract: 'First paragraph about the album.\nSecond paragraph about its making.\n\nThird paragraph about its legacy.' }] } };

function fakeNet({ relations = [WIKIDATA_REL], failWiki = false } = {}) {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (url.includes('musicbrainz.org')) {
      if (url.includes('release-group?')) return ok({ 'release-groups': [{ id: RG, score: 100 }] });
      if (url.includes('release-group/' + RG)) return ok(rgBody(relations));
      if (url.includes('release/')) return ok(release);
    }
    if (failWiki) throw Object.assign(new Error('Wikipedia 400'), {});
    if (url.includes('wikidata.org')) return ok(wikidataBody);
    if (url.includes('en.wikipedia.org/w/api.php')) return ok(extractBody);
    return { ok: false, status: 404, json: async () => null };
  };
  return { urls, fetchImpl };
}

const album = (db, id) => db.prepare('SELECT * FROM albums WHERE id = ?').get(id);

test('reads Wikidata and Wikipedia links off a release group', () => {
  assert.deepEqual(wikiLinks([WIKIDATA_REL]), { wikidata: 'Q283221', wikipedia_url: null });
  assert.deepEqual(wikiLinks([{ type: 'wikipedia', url: { resource: 'https://en.wikipedia.org/wiki/Kind_of_Blue' } }]), { wikidata: null, wikipedia_url: 'https://en.wikipedia.org/wiki/Kind_of_Blue' });
  assert.deepEqual(wikiLinks(undefined), { wikidata: null, wikipedia_url: null });
  assert.equal(summarizeRelease(rgBody([WIKIDATA_REL]), release).wikidata, 'Q283221');
  assert.equal(titleFromUrl('https://en.wikipedia.org/wiki/Kind_of_Blue'), 'Kind of Blue');
  assert.equal(titleFromUrl('https://de.wikipedia.org/wiki/Kind_of_Blue'), null);
  assert.equal(articleUrl('AC/DC: Live'), 'https://en.wikipedia.org/wiki/AC/DC:_Live');
});

test('follows MusicBrainz to Wikidata to the article intro, then caches it', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis' });
  const { urls, fetchImpl } = fakeNet();
  const a = await albumAbout(db, album(db, id), { fetchImpl });
  assert.equal(a.title, 'Kind of Blue');
  assert.equal(a.url, 'https://en.wikipedia.org/wiki/Kind_of_Blue');
  assert.deepEqual(a.paragraphs, ['First paragraph about the album.', 'Second paragraph about its making.', 'Third paragraph about its legacy.']);
  assert.equal(a.license, 'CC BY-SA 4.0');
  assert.ok(urls.some(u => u.includes('inc=releases+genres+artist-credits+url-rels')));
  assert.ok(urls.some(u => u.includes('ids=Q283221')));
  const wiki = () => urls.filter(u => !u.includes('musicbrainz.org')).length;
  const n = wiki();
  const again = await albumAbout(db, album(db, id), { fetchImpl });
  assert.deepEqual(again, a);
  assert.equal(wiki(), n, 'served from cache');
});

test('no linked article means no blurb, without searching Wikipedia by title', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis' });
  const { urls, fetchImpl } = fakeNet({ relations: [] });
  assert.equal(await albumAbout(db, album(db, id), { fetchImpl }), null);
  assert.ok(!urls.some(u => u.includes('wikipedia.org') || u.includes('wikidata.org')));
});

test('summaries cached before links were kept ask MusicBrainz for them once', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis', musicbrainz_release_group_id: RG });
  const old = summarizeRelease(rgBody([]), release);
  delete old.wikidata; delete old.wikipedia_url;
  db.prepare('INSERT INTO mb_cache (key, data) VALUES (?, ?)').run('rg:' + RG, JSON.stringify(old));
  const { urls, fetchImpl } = fakeNet();
  const a = await albumAbout(db, album(db, id), { fetchImpl });
  assert.equal(a && a.title, 'Kind of Blue');
  assert.equal(urls.filter(u => u.includes('inc=url-rels')).length, 1);
  db.prepare("DELETE FROM mb_cache WHERE key LIKE 'wp:%'").run();
  await albumAbout(db, album(db, id), { fetchImpl });
  assert.equal(urls.filter(u => u.includes('inc=url-rels')).length, 1, 'links remembered');
});

test('albums identified via Discogs get no blurb', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis' });
  db.prepare('UPDATE albums SET discogs_identified = 1 WHERE id = ?').run(id);
  const { urls, fetchImpl } = fakeNet();
  assert.equal(await albumAbout(db, album(db, id), { fetchImpl }), null);
  assert.equal(urls.length, 0);
});

test('an older copy stands in when Wikipedia is unreachable', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis' });
  const first = await albumAbout(db, album(db, id), { fetchImpl: fakeNet().fetchImpl });
  db.prepare("UPDATE mb_cache SET fetched_at = '2020-01-01T00:00:00.000Z' WHERE key LIKE 'wp:%'").run();
  const again = await albumAbout(db, album(db, id), { fetchImpl: fakeNet({ failWiki: true }).fetchImpl });
  assert.deepEqual(again, first);
});

const { personAbout } = require('../src/wikipedia');
const MILES = '561d854a-6a28-4aa7-8c99-323e6ce46c2a';
const milesExtract = { query: { pages: [{ pageid: 20646, ns: 0, title: 'Miles Davis', extract: 'A paragraph about the trumpeter.' }] } };
function personNet({ mbRelations = [], discogsUrls = [] } = {}) {
  const urls = [];
  const ok = body => ({ ok: true, status: 200, json: async () => body });
  const fetchImpl = async url => {
    urls.push(url);
    if (url.includes('musicbrainz.org/ws/2/artist/')) return ok({ id: MILES, relations: mbRelations });
    if (url.includes('wikidata.org')) return ok({ entities: { Q93341: { id: 'Q93341', sitelinks: { enwiki: { title: 'Miles Davis' } } } } });
    if (url.includes('en.wikipedia.org/w/api.php')) return ok(milesExtract);
    return { ok: false, status: 404, json: async () => null };
  };
  const discogsRequest = async path => { urls.push('discogs:' + path); return { id: 23755, urls: discogsUrls }; };
  return { urls, fetchImpl, discogsRequest };
}

test('a person page follows their MusicBrainz artist to Wikidata and Wikipedia', async () => {
  const db = openDb(':memory:');
  const net = personNet({ mbRelations: [{ type: 'wikidata', url: { resource: 'https://www.wikidata.org/wiki/Q93341' } }] });
  const a = await personAbout(db, { mbid: MILES, discogs_id: 23755, name: 'Miles Davis' }, net);
  assert.equal(a.title, 'Miles Davis');
  assert.deepEqual(a.paragraphs, ['A paragraph about the trumpeter.']);
  assert.ok(!net.urls.some(u => u.startsWith('discogs:')), 'Discogs not needed');
  const n = net.urls.length;
  await personAbout(db, { mbid: MILES, discogs_id: 23755, name: 'Miles Davis' }, net);
  assert.equal(net.urls.length, n, 'links and article cached');
});

test('Discogs-only people use a Wikipedia link from their Discogs profile', async () => {
  const db = openDb(':memory:');
  const net = personNet({ discogsUrls: ['https://www.milesdavis.com', 'https://en.wikipedia.org/wiki/Miles_Davis'] });
  const a = await personAbout(db, { mbid: null, discogs_id: 23755, name: 'Miles Davis' }, net);
  assert.equal(a && a.url, 'https://en.wikipedia.org/wiki/Miles_Davis');
});

test('people with no linked article get no blurb', async () => {
  const db = openDb(':memory:');
  const net = personNet({ discogsUrls: ['https://fr.wikipedia.org/wiki/Miles_Davis'] });
  assert.equal(await personAbout(db, { mbid: MILES, discogs_id: 23755, name: 'Miles Davis' }, net), null);
  assert.ok(!net.urls.some(u => u.includes('wikipedia.org') || u.includes('wikidata.org')));
});
