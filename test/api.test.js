'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');

async function withServer(fn) {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const get = p => fetch(base + p).then(r => r.json());
  try { await fn({ db, base, get }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}
const add = (db, title, artist, at, extra = {}) =>
  insertListen(db, { album_id: upsertAlbum(db, { title, artist }), listened_at: at, source: 'manual', format: 'vinyl', ...extra });

test('diary pages through listens with a cursor, including same-time ties', () => withServer(async ({ db, get }) => {
  for (let i = 0; i < 5; i++) add(db, 'A' + i, 'X', '2026-12-0' + (i + 1) + 'T10:00:00.000Z');
  add(db, 'Tie', 'Y', '2026-12-03T10:00:00.000Z');
  const p1 = await get('/api/listens?limit=3');
  const last = p1[p1.length - 1];
  const p2 = await get(`/api/listens?limit=3&before=${encodeURIComponent(last.listened_at)}&before_id=${last.id}`);
  const all = [...p1, ...p2].map(l => l.id);
  assert.equal(new Set(all).size, 6);
  const newer = await get(`/api/listens?limit=2&after=${encodeURIComponent(p2[0].listened_at)}&after_id=${p2[0].id}`);
  assert.deepEqual(newer.map(l => l.id), p1.slice(-2).map(l => l.id), 'newer page, newest first');
}));

test('search, format filter and month counts', () => withServer(async ({ db, get }) => {
  add(db, 'Kind of Blue', 'Miles Davis', '2025-03-01');
  add(db, 'Blue Train', 'John Coltrane', '2026-12-01', { format: 'cd' });
  add(db, 'Abbey Road', 'The Beatles', '2026-11-05');
  assert.deepEqual((await get('/api/listens?q=blue')).map(l => l.album_title).sort(), ['Blue Train', 'Kind of Blue']);
  assert.deepEqual((await get('/api/listens?q=miles%20blue')).map(l => l.album_title), ['Kind of Blue']);
  assert.deepEqual((await get('/api/listens?format=cd')).map(l => l.album_title), ['Blue Train']);
  assert.deepEqual(await get('/api/listens/months'), [{ month: '2026-12', count: 1 }, { month: '2026-11', count: 1 }, { month: '2025-03', count: 1 }]);
}));

test('albums list and album details with every listen', () => withServer(async ({ db, get }) => {
  add(db, 'Blue', 'Joni Mitchell', '2026-01-01');
  add(db, 'Blue', 'Joni Mitchell', '2026-06-01T20:00:00.000Z', { format: 'cd', notes: 'loud' });
  add(db, 'Court and Spark', 'Joni Mitchell', '2026-02-01');
  const albums = await get('/api/albums?sort=plays');
  assert.equal(albums[0].title, 'Blue');
  assert.equal(albums[0].plays, 2);
  const d = await get('/api/albums/' + albums[0].id);
  assert.equal(d.album.title, 'Blue');
  assert.equal(d.listens.length, 2);
  assert.equal(d.stats.plays, 2);
  assert.equal(d.stats.first_listened, '2026-01-01');
  assert.equal(d.listens[0].notes, 'loud');
  // The manual-entry search route is not shadowed by /api/albums/:id.
  assert.ok(Array.isArray((await get('/api/albums/search?q=bl')).results));
}));

test('changes are pushed to open pages as server-sent events', () => withServer(async ({ db, base }) => {
  const id = add(db, 'Gone', 'Soon', '2026-12-01');
  const got = await new Promise((resolve, reject) => {
    const req = http.get(base + '/api/events', res => {
      let buf = '';
      res.on('data', c => {
        buf += c;
        if (buf.includes('retry:') && !req.sentDelete) { req.sentDelete = true; fetch(`${base}/api/listens/${id}`, { method: 'DELETE' }); }
        if (buf.includes('event: changed')) { req.destroy(); resolve(buf); }
      });
    });
    req.on('error', e => { if (!req.destroyed) reject(e); });
    setTimeout(() => reject(new Error('no event')), 3000).unref();
  });
  assert.match(got, /event: changed\ndata: \{"pending_review":0\}/);
}));

test('listen detail and editing notes on a Roon listen', () => withServer(async ({ db, base, get }) => {
  const id = insertListen(db, { album_id: upsertAlbum(db, { title: 'Aja', artist: 'Steely Dan' }), listened_at: '2026-12-01T20:00:00.000Z', source: 'roon', format: 'roon', zone_name: 'Office' });
  const l = await get('/api/listens/' + id);
  assert.equal(l.album_title, 'Aja');
  assert.deepEqual(l.tracks, []);
  const patch = body => fetch(`${base}/api/listens/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  const r = await patch({ notes: '  Great on the big speakers ', format: 'vinyl', listened_at: '2020-01-01' });
  assert.equal(r.notes, 'Great on the big speakers');
  assert.equal(r.format, 'roon', 'Roon listens keep their format');
  assert.equal(r.listened_at, '2026-12-01T20:00:00.000Z', 'and their time');
  assert.equal((await patch({ notes: '' })).notes, null);
  assert.ok(Array.isArray(await get('/api/listens/months')));
}));

test('genre filter and genre list', () => withServer(async ({ db, get }) => {
  add(db, 'Chant', 'Donald Byrd', '2026-12-09T10:00:00.000Z');
  add(db, 'Nevermind', 'Nirvana', '2026-12-08T10:00:00.000Z');
  add(db, 'Lost in Geneva', 'Kris Davis', '2026-12-07T10:00:00.000Z');
  const id = t => db.prepare('SELECT id FROM albums WHERE title = ?').get(t).id;
  db.prepare('UPDATE albums SET genres = ? WHERE id = ?').run('["hard bop","jazz"]', id('Chant'));
  db.prepare('UPDATE albums SET genres = ? WHERE id = ?').run('["grunge","rock"]', id('Nevermind'));
  db.prepare('UPDATE albums SET genres = ? WHERE id = ?').run('["jazz"]', id('Lost in Geneva'));
  const jazz = await get('/api/listens?genre=Jazz');
  assert.deepEqual(jazz.map(l => l.album_title), ['Chant', 'Lost in Geneva']);
  assert.equal(jazz[0].genres, '["hard bop","jazz"]');
  assert.deepEqual((await get('/api/listens/months?genre=rock')).map(m => m.count), [1]);
  const gs = await get('/api/genres');
  assert.deepEqual(gs[0], { genre: 'jazz', albums: 2 });
  assert.equal(gs.length, 4);
}));
