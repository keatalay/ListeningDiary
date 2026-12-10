'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum } = require('../src/db');
const { albumInfo, summarizeRelease, pickRelease, cleanTitle } = require('../src/mbinfo');
// A real MusicBrainz release lookup (CC0 data) with recording-level credits.
const release = require('./fixtures/mb-release-nevermind.json');
const rg = { id: 'rg-1', title: 'Nevermind', 'primary-type': 'Album', 'first-release-date': '1991-09-24',
  'artist-credit': [{ name: 'Nirvana', joinphrase: '' }], genres: [{ name: 'grunge', count: 20 }, { name: 'alternative rock', count: 9 }],
  releases: [{ id: 'bootleg', status: 'Bootleg', date: '1990' }, { id: 'reissue', status: 'Official', date: '2011-09-26' }, { id: release.id, status: 'Official', date: '1991-09-24' }] };

test('summarizes a release: tracks, labels, genres and credits', () => {
  const info = summarizeRelease(rg, release);
  assert.equal(info.title, 'Nevermind');
  assert.equal(info.artist, 'Nirvana');
  assert.equal(info.first_release_date, '1991-09-24');
  assert.equal(info.genres[0], 'grunge');
  assert.ok(info.labels.length >= 1);
  assert.equal(info.media[0].tracks.length, 2); // fixture is trimmed to two tracks
  assert.equal(info.media[0].tracks[0].title, 'Smells Like Teen Spirit');
  const kurt = info.credits.find(c => c.name === 'Kurt Cobain' && c.kind === 'performer');
  assert.ok(kurt && kurt.roles.some(r => r.startsWith('guitar')), JSON.stringify(info.credits.slice(0, 8)));
  assert.ok(info.credits.some(c => c.roles.some(r => r.startsWith('assistant engineer'))));
  const t1 = info.media[0].tracks[0];
  assert.ok(t1.credits.some(c => c.name === 'Dave Grohl' || c.name === 'David Grohl'));
});

test('prefers the earliest official release', () => {
  assert.equal(pickRelease(rg.releases).id, release.id);
});

test('cleans edition suffixes from titles', () => {
  assert.equal(cleanTitle('Abbey Road (Remastered 2009)'), 'Abbey Road');
  assert.equal(cleanTitle('Blue Train [Deluxe Edition]'), 'Blue Train');
});

test('looks up once, caches, and remembers the release group on the album', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Nevermind (Remastered)', artist: 'Nirvana' });
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const body = url.includes('release-group?') ? { 'release-groups': [{ id: 'rg-1', score: 100 }] }
      : url.includes('release-group/rg-1') ? rg : url.includes('release/' + release.id) ? release : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  };
  const a = await albumInfo(db, { id, artist: 'Nirvana', title: 'Nevermind (Remastered)' }, { fetchImpl });
  assert.equal(a.release_group_id, 'rg-1');
  assert.equal(urls.length, 3);
  assert.match(urls[0], /releasegroup%3A%22Nevermind%22/);
  const again = await albumInfo(db, { id, artist: 'Nirvana', title: 'Nevermind (Remastered)' }, { fetchImpl });
  assert.equal(again.title, 'Nevermind');
  assert.equal(urls.length, 3, 'served from cache');
  assert.equal(db.prepare('SELECT musicbrainz_release_group_id AS m, year FROM albums WHERE id = ?').get(id).m, 'rg-1');
  // Genres are kept on the album for the diary's filter, and backfilled from the cache.
  const genres = JSON.parse(db.prepare('SELECT genres FROM albums WHERE id = ?').get(id).genres);
  assert.deepEqual(genres, ['grunge', 'alternative rock']);
  db.prepare('UPDATE albums SET genres = NULL WHERE id = ?').run(id);
  await albumInfo(db, { id, artist: 'Nirvana', title: 'Nevermind (Remastered)' }, { cacheOnly: true });
  assert.deepEqual(JSON.parse(db.prepare('SELECT genres FROM albums WHERE id = ?').get(id).genres), genres);
});

test('a low-confidence search result is not used', async () => {
  const db = openDb(':memory:');
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ 'release-groups': [{ id: 'x', score: 60 }] }) });
  assert.equal(await albumInfo(db, { artist: 'Nobody', title: 'Nothing' }, { fetchImpl }), null);
});

test('busy (503) and dropped requests are retried', async () => {
  const { mbGet } = require('../src/musicbrainz');
  let n = 0;
  const fetchImpl = async () => {
    n++;
    if (n === 1) throw new TypeError('fetch failed');
    if (n === 2) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ fine: true }) };
  };
  assert.deepEqual(await mbGet('release/x', { fetchImpl, retryDelayMs: 1 }), { fine: true });
  assert.equal(n, 3);
  n = 10;
  await assert.rejects(mbGet('release/y', { fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({}) }), retryDelayMs: 1 }), /400/);
});
