'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen, listListens, countPending } = require('../src/db');
const { createServer } = require('../src/server');

async function withServer(fn) {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  const get = p => fetch(base + p).then(r => r.json());
  try { await fn({ db, post, get }); } finally { server.close(); db.close(); }
}

function roonListen(db, title, artist, at) {
  const album_id = upsertAlbum(db, { title, artist });
  return insertListen(db, { album_id, listened_at: at, source: 'roon', format: 'roon', status: 'pending', zone_name: 'Office' });
}

test('pending Roon listens stay out of the diary until accepted', () => withServer(async ({ db, post, get }) => {
  const a = roonListen(db, 'Blue Train', 'John Coltrane', '2026-12-09T10:00:00.000Z');
  roonListen(db, 'Moanin', 'Art Blakey', '2026-12-09T11:00:00.000Z');
  assert.equal((await get('/api/listens')).length, 0);
  assert.equal((await get('/api/review')).length, 2);
  assert.equal((await get('/api/status')).pending_review, 2);

  const r = await post('/api/review/accept', { ids: [a] });
  assert.deepEqual(r, { accepted: 1, pending: 1 });
  const diary = await get('/api/listens');
  assert.equal(diary.length, 1);
  assert.equal(diary[0].album_title, 'Blue Train');
}));

test('rejecting deletes the listen and an album left with no listens', () => withServer(async ({ db, post, get }) => {
  const id = roonListen(db, 'Kid A', 'Radiohead', '2026-12-09T10:00:00.000Z');
  db.prepare("INSERT INTO track_plays (zone_id, track, album, played_seconds, started_at, listen_id) VALUES ('z','t','Kid A',100,'2026-12-09T10:00:00Z',?)").run(id);
  assert.deepEqual(await post('/api/review/reject', { ids: [id] }), { rejected: 1, pending: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM listens').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM albums').get().n, 0);
  assert.equal(db.prepare('SELECT listen_id FROM track_plays').get().listen_id, null);
}));

test('rejecting keeps an album that has accepted listens', () => withServer(async ({ db, post }) => {
  const album_id = upsertAlbum(db, { title: 'Rumours', artist: 'Fleetwood Mac' });
  insertListen(db, { album_id, listened_at: '2026-12-01', source: 'manual', format: 'vinyl' });
  const id = roonListen(db, 'Rumours', 'Fleetwood Mac', '2026-12-09T10:00:00.000Z');
  await post('/api/review/reject', { ids: [id] });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM albums').get().n, 1);
  assert.equal(listListens(db).length, 1);
}));

test('accept all / reject all, and accepted listens cannot be rejected', () => withServer(async ({ db, post }) => {
  roonListen(db, 'A', 'X', '2026-12-09T10:00:00.000Z');
  roonListen(db, 'B', 'Y', '2026-12-09T11:00:00.000Z');
  assert.equal((await post('/api/review/accept', { all: true })).accepted, 2);
  const accepted = listListens(db)[0].id;
  assert.equal((await post('/api/review/reject', { ids: [accepted] })).rejected, 0);
  roonListen(db, 'C', 'Z', '2026-12-09T12:00:00.000Z');
  assert.equal((await post('/api/review/reject', { all: true })).rejected, 1);
  assert.equal(countPending(db), 0);
  assert.equal(listListens(db).length, 2);
}));

test('manual listens go straight into the diary', () => {
  const db = openDb(':memory:');
  const album_id = upsertAlbum(db, { title: 'Hounds of Love', artist: 'Kate Bush' });
  insertListen(db, { album_id, listened_at: '2026-12-02', source: 'manual', format: 'cd' });
  assert.equal(listListens(db).length, 1);
  assert.equal(countPending(db), 0);
});
