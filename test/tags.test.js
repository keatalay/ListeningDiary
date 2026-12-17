'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');
const { cleanTags } = require('../src/tags');

async function withServer(fn) {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const get = p => fetch(base + p).then(r => r.json());
  const patch = (p, body) => fetch(base + p, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try { await fn({ db, get, patch }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}
const add = (db, title, at, extra = {}) =>
  insertListen(db, { album_id: upsertAlbum(db, { title, artist: 'X' }), listened_at: at, source: 'manual', format: 'vinyl', ...extra });

test('cleanTags trims, collapses spaces and drops repeats in any case', () => {
  assert.deepEqual(cleanTags(['  Road   trip ', 'road trip', '', null, 'a,b', 'x'.repeat(60)]), ['Road trip', 'a b', 'x'.repeat(40)]);
  assert.deepEqual(cleanTags('nope'), []);
});

test('tags are saved on a listen, reused across listens, listed and filtered on', () => withServer(async ({ db, get, patch }) => {
  const a = add(db, 'A', '2026-12-01'), b = add(db, 'B', '2026-12-02'), c = add(db, 'C', '2026-11-03');
  let r = await (await patch('/api/listens/' + a, { tags: ['Road trip', 'loud'] })).json();
  assert.deepEqual(r.tags, ['Road trip', 'loud']);
  r = await (await patch('/api/listens/' + b, { tags: ['road TRIP'], notes: 'hi' })).json();
  assert.deepEqual(r.tags, ['Road trip'], 'an existing tag keeps its first spelling');
  assert.equal(r.notes, 'hi');
  assert.deepEqual((await get('/api/listens/' + a)).tags, ['Road trip', 'loud']);
  assert.deepEqual(await get('/api/tags'), [{ tag: 'Road trip', listens: 2 }, { tag: 'loud', listens: 1 }]);

  const diary = await get('/api/listens');
  assert.deepEqual(JSON.parse(diary.find(l => l.id === a).tags), ['Road trip', 'loud']);
  assert.deepEqual(JSON.parse(diary.find(l => l.id === c).tags), []);
  assert.deepEqual((await get('/api/listens?tag=road%20trip')).map(l => l.id).sort(), [a, b].sort());
  assert.deepEqual((await get('/api/listens?tag=loud')).map(l => l.id), [a]);
  assert.deepEqual(await get('/api/listens/months?tag=loud'), [{ month: '2026-12', count: 1 }]);

  // Taking a tag off its last listen removes it from the list.
  await patch('/api/listens/' + a, { tags: ['Road trip'] });
  assert.deepEqual(await get('/api/tags'), [{ tag: 'Road trip', listens: 2 }]);
  // Notes alone leave tags alone.
  await patch('/api/listens/' + a, { notes: 'x' });
  assert.deepEqual((await get('/api/listens/' + a)).tags, ['Road trip']);
  assert.equal((await patch('/api/listens/' + a, { tags: 'nope' })).status, 400);
  // Removing a listen takes its tags with it.
  db.prepare('DELETE FROM listens WHERE id IN (?, ?)').run(a, b);
  assert.deepEqual(await get('/api/tags'), []);
}));

test('diary play details setting defaults to off', () => withServer(async ({ get, patch }) => {
  assert.equal((await get('/api/settings')).settings.diaryPlayDetails, false);
  const r = await (await patch('/api/settings', { diaryPlayDetails: true })).json();
  assert.equal(r.settings.diaryPlayDetails, true);
}));
