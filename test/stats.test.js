'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { libraryStats, pickGrain, buckets } = require('../src/stats');
const { createServer } = require('../src/server');

function seed() {
  const db = openDb(':memory:');
  const album = (title, artist, year, genres) => {
    const id = upsertAlbum(db, { title, artist, year });
    if (genres) db.prepare('UPDATE albums SET genres = ? WHERE id = ?').run(JSON.stringify(genres), id);
    return id;
  };
  const chant = album('Chant', 'Donald Byrd', 1961, ['hard bop', 'jazz', 'post-bop']);
  const nevermind = album('Nevermind', 'Nirvana', 1991, ['grunge', 'rock']);
  const bleach = album('Bleach', 'Nirvana', 1989, null);
  const add = (album_id, listened_at, extra = {}) => insertListen(db, { album_id, listened_at, source: 'manual', format: 'vinyl', ...extra });
  add(chant, '2025-06-01');
  add(chant, '2026-01-15');
  add(nevermind, '2026-01-20', { format: 'cd' });
  add(nevermind, '2026-03-02T20:00:00.000Z', { source: 'roon', format: 'roon', played_seconds: 2700 });
  add(bleach, '2026-03-05', { format: 'cassette' });
  add(bleach, '2026-03-06', { format: 'cassette', status: 'pending' }); // not in the diary yet
  return db;
}

test('totals, breakdowns and filters', () => {
  const db = seed();
  const all = libraryStats(db);
  assert.equal(all.totals.listens, 5, 'pending listens are left out');
  assert.equal(all.totals.albums, 3);
  assert.equal(all.totals.artists, 2);
  assert.equal(all.totals.roon_seconds, 2700);
  assert.equal(all.totals.new_albums, 3);
  assert.deepEqual(all.by_format.map(r => [r.format, r.listens]), [['vinyl', 2], ['cassette', 1], ['cd', 1], ['roon', 1]]);
  // Top two genres only: post-bop isn't counted.
  assert.deepEqual(all.by_genre.map(r => [r.genre, r.listens]), [['grunge', 2], ['hard bop', 2], ['jazz', 2], ['rock', 2]]);
  assert.equal(all.no_genre, 1);
  assert.deepEqual(all.by_decade.map(r => [r.decade, r.listens]), [[1960, 2], [1980, 1], [1990, 2]]);
  assert.equal(all.top_artists[0].artist, 'Nirvana');
  assert.equal(all.top_artists[0].albums, 2);
  assert.equal(all.grain, 'month');
  assert.equal(all.over_time.length, 10, 'June 2025 to March 2026, empty months included');
  assert.equal(all.over_time.reduce((a, b) => a + b.listens, 0), 5);
  assert.equal(all.by_hour.reduce((a, b) => a + b.listens, 0), 1, 'only listens with a time');
  assert.equal(all.by_weekday.length, 7);

  const y2026 = libraryStats(db, { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(y2026.totals.listens, 4);
  assert.equal(y2026.totals.new_albums, 2, 'Chant was first heard in 2025');
  assert.equal(y2026.over_time.length, 12);

  assert.equal(libraryStats(db, { format: 'cassette' }).totals.listens, 1);
  assert.equal(libraryStats(db, { genre: 'Jazz' }).totals.listens, 2);
  assert.equal(libraryStats(db, { source: 'roon' }).totals.listens, 1);
  const march = libraryStats(db, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.grain, 'day');
  assert.equal(march.over_time.length, 31);
  assert.equal(libraryStats(db, { from: '2030-01-01' }).totals.listens, 0);
  db.close();
});

test('grain and buckets', () => {
  assert.equal(pickGrain('2026-01-01', '2026-02-15'), 'day');
  assert.equal(pickGrain('2020-01-01', '2026-02-15'), 'month');
  assert.equal(pickGrain('1990-01-01', '2026-02-15'), 'year');
  assert.deepEqual(buckets('month', '2025-11-20', '2026-02-01'), ['2025-11', '2025-12', '2026-01', '2026-02']);
  assert.deepEqual(buckets('day', '2026-02-27', '2026-03-02'), ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  assert.deepEqual(buckets('year', '2024-05-01', '2026-01-01'), ['2024', '2025', '2026']);
});

test('GET /api/stats and the /stats page', async () => {
  const db = seed();
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const s = await fetch(base + '/api/stats?from=2026-01-01&format=vinyl').then(r => r.json());
    assert.equal(s.totals.listens, 1);
    assert.equal(s.filters.from, '2026-01-01');
    const page = await fetch(base + '/stats');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Stats/);
  } finally { server.closeAllConnections(); server.close(); db.close(); }
});
