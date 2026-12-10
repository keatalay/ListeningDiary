'use strict';
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const stub = require('../src/db');
const { createRouter, parseListenedAt } = require('../src/routes/manual');

const NOW = new Date('2026-12-09T15:00:00Z');
function app(mbSearch = async () => []) {
  const db = stub.openDb(':memory:');
  const a = express();
  a.locals.db = db;
  a.use(createRouter({ dbApi: stub, mbSearch, now: () => NOW }));
  return new Promise(r => { const s = a.listen(0, () => r({ db, s, url: `http://127.0.0.1:${s.address().port}` })); });
}
const j = (url, method = 'GET', body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: r.status === 204 ? null : await r.json() }));

test('parseListenedAt', () => {
  assert.equal(parseListenedAt('', NOW), '2026-12-09');
  assert.equal(parseListenedAt('2026-12-01', NOW), '2026-12-01');
  assert.equal(parseListenedAt('2026-12-01T20:15:00+01:00', NOW), '2026-12-01T19:15:00.000Z');
  assert.throws(() => parseListenedAt('2026-02-30', NOW), /real date/);
  assert.throws(() => parseListenedAt('2026-12-10', NOW), /future/);
  assert.throws(() => parseListenedAt('yesterday', NOW), /YYYY-MM-DD/);
});

test('manual listen merges with a Roon-tracked album and search dedupes', async () => {
  const mb = async () => [
    { title: 'Kind of Blue', artist: 'Miles Davis', year: 1959, musicbrainz_release_group_id: 'mb-kob', artwork_url: 'x' },
    { title: 'Sketches of Spain', artist: 'Miles Davis', year: 1960, musicbrainz_release_group_id: 'mb-sos' },
  ];
  const { db, s, url } = await app(mb);
  try {
    // Roon tracker already saw this album (with a remaster suffix).
    const roonId = stub.upsertAlbum(db, { title: 'Kind of Blue (Legacy Edition)', artist: 'Miles Davis', roon_key: 'r1' });
    stub.insertListen(db, { album_id: roonId, listened_at: '2026-12-01T10:00:00Z', source: 'roon', format: 'roon' });

    const sr = await j(url + '/api/albums/search?q=miles%20blue');
    assert.equal(sr.status, 200);
    assert.deepEqual(sr.body.results.map(r => [r.origin, r.title]),
      [['library', 'Kind of Blue (Legacy Edition)'], ['musicbrainz', 'Sketches of Spain']]);
    assert.equal(sr.body.results[0].listen_count, 1);

    // Picking the MusicBrainz hit for the same album lands on the Roon album row.
    const p = await j(url + '/api/manual-listens', 'POST', { album: { title: 'Kind of Blue', artist: 'Miles Davis', year: 1959, musicbrainz_release_group_id: 'mb-kob' }, listened_at: '2026-12-08', format: 'vinyl', service: 'shop listening booth' });
    assert.equal(p.status, 201);
    assert.equal(p.body.album_id, roonId);
    assert.equal(p.body.source, 'manual');
    assert.equal(db.prepare('SELECT musicbrainz_release_group_id m FROM albums WHERE id=?').get(roonId).m, 'mb-kob');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM albums').get().n, 1);

    // By id and free-typed album.
    assert.equal((await j(url + '/api/manual-listens', 'POST', { album: { id: roonId }, format: 'cd' })).body.listened_at, '2026-12-09');
    const typed = await j(url + '/api/manual-listens', 'POST', { album: { title: 'Demo Tape', artist: 'Local Band' }, format: 'cassette' });
    assert.equal(typed.status, 201);
    assert.notEqual(typed.body.album_id, roonId);

    // Edit, then delete.
    const e = await j(url + `/api/manual-listens/${typed.body.id}`, 'PATCH', { notes: 'side B is better', format: 'other' });
    assert.equal(e.body.notes, 'side B is better'); assert.equal(e.body.format, 'other');
    assert.equal((await j(url + `/api/manual-listens/${typed.body.id}`, 'DELETE')).status, 204);
    assert.equal((await j(url + '/api/manual-listens/recent')).body.length, 2);
  } finally { s.close(); }
});

test('validation and Roon listens are protected', async () => {
  const { db, s, url } = await app(async () => { throw new Error('MusicBrainz 503'); });
  try {
    const id = stub.upsertAlbum(db, { title: 'Abbey Road', artist: 'The Beatles' });
    const roonListen = stub.insertListen(db, { album_id: id, listened_at: '2026-12-01', source: 'roon', format: 'roon' });
    assert.equal((await j(url + '/api/manual-listens', 'POST', { album: { id }, format: 'eight-track' })).status, 400);
    assert.equal((await j(url + '/api/manual-listens', 'POST', { album: { title: 'X' }, format: 'cd' })).status, 400);
    assert.equal((await j(url + '/api/manual-listens', 'POST', { album: { id: 999 }, format: 'cd' })).status, 400);
    assert.equal((await j(url + '/api/manual-listens', 'POST', { album: { id }, format: 'cd', listened_at: '2027-01-01' })).status, 400);
    assert.equal((await j(url + `/api/manual-listens/${roonListen}`, 'DELETE')).status, 403);
    assert.equal((await j(url + `/api/manual-listens/12345`, 'PATCH', {})).status, 404);
    // MusicBrainz down: still returns library results, with the error flagged.
    const sr = await j(url + '/api/albums/search?q=beatles%20abbey');
    assert.equal(sr.body.results.length, 1); assert.match(sr.body.musicbrainz_error, /503/);
  } finally { s.close(); }
});

test('genres typed in with a new album are kept, and lookups leave them alone', async () => {
  const { openDb } = require('../src/db');
  const { albumInfo } = require('../src/mbinfo');
  const db = openDb(':memory:');
  const express = require('express');
  const app = express(); app.locals.db = db; app.use(require('../src/routes/manual'));
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  try {
    const res = await fetch(`http://localhost:${server.address().port}/api/manual-listens`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ album: { artist: 'Kris Davis', title: 'Lost in Geneva', genres: 'Jazz, Avant-Garde Jazz, jazz' }, listened_at: '2026-12-10', format: 'cd' }) });
    assert.equal(res.status, 201);
    const a = db.prepare('SELECT id, genres, genres_manual FROM albums').get();
    assert.deepEqual(JSON.parse(a.genres), ['jazz', 'avant-garde jazz']);
    assert.equal(a.genres_manual, 1);
    const release = require('./fixtures/mb-release-nevermind.json');
    const rg = { id: 'rg-9', title: 'Lost in Geneva', 'artist-credit': [{ name: 'Kris Davis' }], genres: [{ name: 'free jazz', count: 3 }], releases: [{ id: release.id, status: 'Official' }] };
    const fetchImpl = async url => ({ ok: true, status: 200, json: async () => (url.includes('release-group?') ? { 'release-groups': [{ id: 'rg-9', score: 100 }] } : url.includes('/release/') ? release : rg) });
    const info = await albumInfo(db, { id: a.id, artist: 'Kris Davis', title: 'Lost in Geneva' }, { fetchImpl });
    assert.deepEqual(info && info.genres, ['free jazz'], 'the lookup found genres');
    assert.deepEqual(JSON.parse(db.prepare('SELECT genres FROM albums').get().genres), ['jazz', 'avant-garde jazz']);
  } finally { server.close(); db.close(); }
});
