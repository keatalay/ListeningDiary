'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum } = require('../src/db');
const { createServer } = require('../src/server');
const { DEFAULTS } = require('../src/tracker');

async function withServer(fn, ctxExtra = {}) {
  const db = openDb(':memory:');
  const ctx = { db, tracker: null, roon: null, ...ctxExtra };
  const server = createServer(ctx).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const call = (p, method = 'GET', body) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json() }));
  try { await fn({ db, call, ctx }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}

test('settings: defaults, saving, validation, reset, live tracker thresholds', () => {
  const tracker = { opts: { ...DEFAULTS } };
  let prefetchOn = null;
  return withServer(async ({ call }) => {
    const r = await call('/api/settings');
    assert.equal(r.body.settings.checkHeardTracks, false, 'track check-off is off by default');
    assert.equal(r.body.settings.minTracks, DEFAULTS.minTracks);
    let p = await call('/api/settings', 'PATCH', { checkHeardTracks: true, minTracks: 4, prefetch: false });
    assert.equal(p.status, 200);
    assert.equal(p.body.settings.checkHeardTracks, true);
    assert.equal(tracker.opts.minTracks, 4, 'applied to the running tracker');
    assert.equal(prefetchOn, false);
    p = await call('/api/settings', 'PATCH', { minTracks: 0 });
    assert.equal(p.status, 400);
    p = await call('/api/settings', 'PATCH', { nope: 1 });
    assert.equal(p.status, 400);
    p = await call('/api/settings', 'PATCH', { checkHeardTracks: 'yes' });
    assert.equal(p.status, 400);
    assert.equal((await call('/api/settings')).body.settings.minTracks, 4, 'a bad patch saves nothing');
    p = await call('/api/settings', 'PATCH', { minTracks: null });
    assert.equal(p.body.settings.minTracks, DEFAULTS.minTracks, 'null restores the default');
    assert.equal(tracker.opts.minTracks, DEFAULTS.minTracks);
  }, { tracker, setPrefetch: on => { prefetchOn = on; } });
});

test('stars: star, unstar, same track by any spelling, gone with the album', () => withServer(async ({ db, call }) => {
  const id = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis' });
  let r = await call(`/api/albums/${id}/stars`, 'POST', { title: 'So What', starred: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map(s => s.key), ['so what']);
  r = await call(`/api/albums/${id}/stars`, 'POST', { title: 'so what!', starred: true });
  assert.equal(r.body.length, 1, 'same track, not a second star');
  await call(`/api/albums/${id}/stars`, 'POST', { title: '天国への階段', starred: true });
  const d = await call('/api/albums/' + id);
  assert.equal(d.body.starred.length, 2, 'album detail carries the stars');
  assert.equal(d.body.starred[1].key, '天国への階段', 'non-Latin titles keep their key');
  r = await call(`/api/albums/${id}/stars`, 'POST', { title: 'So What', starred: false });
  assert.equal(r.body.length, 1);
  assert.equal((await call(`/api/albums/${id}/stars`, 'POST', { title: 'x' })).status, 400);
  assert.equal((await call('/api/albums/9999/stars', 'POST', { title: 'x', starred: true })).status, 404);
  db.prepare('DELETE FROM albums WHERE id = ?').run(id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM track_stars').get().n, 0);
}));
