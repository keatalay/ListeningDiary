'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { albumInfo, summarizeRelease, backfillCredits } = require('../src/mbinfo');
const { saveCredits, otherAlbumCounts, infoPeople, personDetail, topPeople } = require('../src/people');
const { createServer } = require('../src/server');
// A real MusicBrainz release lookup (CC0 data) with recording-level credits.
const release = require('./fixtures/mb-release-nevermind.json');
const rg = { id: 'rg-1', title: 'Nevermind', 'artist-credit': [{ name: 'Nirvana', joinphrase: '', artist: { id: '5b11f4ce-a62d-471e-81fc-a69a8278c7da', name: 'Nirvana' } }], releases: [] };

const RON = '9d8ab5bb-9a8e-4e6d-8b0d-4b57a4b1a5a1';
const MILES = '561d854a-6a28-4aa7-8c99-323e6ce46c2a';
// A small hand-made jazz summary in the same shape summarizeRelease produces.
const jazz = (relId, leader, extra = []) => ({
  v: 2, release_id: relId, release_group_id: 'rg-' + relId, title: relId, artist: leader.name,
  artists: [{ id: leader.id, name: leader.name, artist_name: leader.name }],
  media: [], genres: [],
  credits: [
    { id: RON, name: 'Ron Carter', artist_name: 'Ron Carter', kind: 'performer', roles: ['double bass'] },
    ...extra,
  ],
});
const listen = (db, albumId, at = '2026-12-01', status = 'accepted') =>
  insertListen(db, { album_id: albumId, listened_at: at, source: 'manual', format: 'vinyl', status });

test('summaries carry MusicBrainz artist ids for credits and album artists', () => {
  const info = summarizeRelease(rg, release);
  assert.equal(info.v, 2);
  assert.deepEqual(info.artists.map(a => a.name), ['Nirvana']);
  const vig = info.credits.find(c => c.name === 'Butch Vig');
  assert.match(vig.id, /^[0-9a-f-]{36}$/);
  assert.ok(info.credits.every(c => c.id), 'every fixture credit has an id');
  assert.ok(infoPeople(info).length > info.credits.length, 'track credits are included too');
});

test('saves credits once per lookup and links people across albums', () => {
  const db = openDb(':memory:');
  const a = upsertAlbum(db, { title: 'E.S.P.', artist: 'Miles Davis' });
  const b = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
  const c = upsertAlbum(db, { title: 'Pending One', artist: 'Someone' });
  listen(db, a); listen(db, a, '2026-12-02'); listen(db, b); listen(db, c, '2026-12-03', 'pending');
  const miles = { id: MILES, name: 'Miles Davis' };
  assert.equal(saveCredits(db, a, jazz('r-esp', miles)), true);
  assert.equal(saveCredits(db, a, jazz('r-esp', miles)), false, 'unchanged lookup is skipped');
  saveCredits(db, b, jazz('r-sne', { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Wayne Shorter' }));
  saveCredits(db, c, jazz('r-pend', { id: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'Someone' }));

  // From E.S.P., Ron Carter is on one other diary album (the pending one doesn't count).
  assert.deepEqual(otherAlbumCounts(db, [RON, MILES], { excludeAlbumId: a }), { [RON]: 1 });
  assert.deepEqual(otherAlbumCounts(db, [RON]), { [RON]: 2 });

  const d = personDetail(db, RON);
  assert.equal(d.person.name, 'Ron Carter');
  assert.deepEqual(d.albums.map(x => x.title), ['E.S.P.', 'Speak No Evil'], 'most listened first');
  assert.deepEqual(d.albums[0].roles, ['double bass']);
  assert.equal(d.stats.plays, 3);
  assert.equal(personDetail(db, MILES).albums[0].leader, true);
  assert.deepEqual(topPeople(db).map(p => p.name), ['Ron Carter']);

  // A new lookup replaces the album's credits and drops people left on nothing.
  saveCredits(db, c, { ...jazz('r-pend2', { id: 'aaaaaaaa-0000-4000-8000-000000000003', name: 'Other' }), credits: [] });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM people WHERE name = 'Someone'").get().n, 0);
  // Deleting an album removes its credits.
  db.prepare('DELETE FROM albums WHERE id = ?').run(b);
  assert.deepEqual(otherAlbumCounts(db, [RON], { excludeAlbumId: a }), {});
});

test('older cached summaries are refreshed, and stand in when MusicBrainz is down', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Nevermind', artist: 'Nirvana', musicbrainz_release_group_id: 'rg-1' });
  const old = { ...summarizeRelease(rg, release) };
  delete old.v; delete old.artists;
  old.credits = old.credits.map(({ id: _id, ...c }) => c);
  db.prepare("INSERT INTO mb_cache (key, data) VALUES ('rg:rg-1', ?)").run(JSON.stringify(old));
  const album = { id, artist: 'Nirvana', title: 'Nevermind', mbid: 'rg-1' };

  assert.equal(await albumInfo(db, album, { cacheOnly: true }), undefined, 'prefetcher sees it as missing');
  const down = async () => { throw new Error('offline'); };
  const served = await albumInfo(db, album, { fetchImpl: down, retries: 0 });
  assert.equal(served.title, 'Nevermind', 'old summary served when offline');
  await assert.rejects(albumInfo(db, album, { fetchImpl: down, retries: 0, strict: true }));

  const fetchImpl = async url => {
    const body = url.includes('release-group/rg-1') ? { ...rg, releases: [{ id: release.id, status: 'Official', date: '1991' }] } : url.includes('release/' + release.id) ? release : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  };
  const fresh = await albumInfo(db, album, { fetchImpl });
  assert.equal(fresh.v, 2);
  assert.ok(db.prepare('SELECT COUNT(*) n FROM album_credits WHERE album_id = ?').get(id).n > 3);
  assert.ok(await albumInfo(db, album, { cacheOnly: true }), 'now current');
});

test('person API and page', async () => {
  const db = openDb(':memory:');
  const a = upsertAlbum(db, { title: 'E.S.P.', artist: 'Miles Davis' });
  listen(db, a);
  saveCredits(db, a, jazz('r-esp', { id: MILES, name: 'Miles Davis' }));
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const d = await (await fetch(base + '/api/people/' + RON)).json();
    assert.equal(d.albums[0].title, 'E.S.P.');
    assert.equal((await fetch(base + '/api/people/not-an-id')).status, 400);
    assert.equal((await fetch(base + '/api/people/00000000-0000-4000-8000-000000000000')).status, 404);
    // The album page's info says who is on other diary albums.
    const b = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter', musicbrainz_release_group_id: 'rg-sne' });
    listen(db, b);
    db.prepare("INSERT INTO mb_cache (key, data) VALUES ('rg:rg-sne', ?)").run(JSON.stringify(jazz('r-sne', { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Wayne Shorter' })));
    const info = await (await fetch(base + `/api/albums/${b}/info`)).json();
    assert.deepEqual(info.people, { [RON]: 1 });
    const page = await fetch(base + '/person/' + RON);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /\/api\/people\//);
  } finally { server.closeAllConnections(); server.close(); db.close(); }
});

test('backfill files credits from cached lookups without fetching', () => {
  const db = openDb(':memory:');
  const a = upsertAlbum(db, { title: 'E.S.P.', artist: 'Miles Davis', musicbrainz_release_group_id: 'rg-esp' });
  const b = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
  upsertAlbum(db, { title: 'Never looked up', artist: 'X' });
  listen(db, a); listen(db, b);
  db.prepare("INSERT INTO mb_cache (key, data) VALUES ('rg:rg-esp', ?)").run(JSON.stringify(jazz('r-esp', { id: MILES, name: 'Miles Davis' })));
  const { matchKey } = require('../src/db');
  db.prepare('INSERT INTO mb_cache (key, data) VALUES (?, ?)').run('q:' + matchKey('Wayne Shorter', 'Speak No Evil'), JSON.stringify(jazz('r-sne', { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Wayne Shorter' })));
  assert.equal(backfillCredits(db), 2);
  assert.equal(backfillCredits(db), 0, 'nothing left to do');
  assert.equal(personDetail(db, RON).albums.length, 2);
});
