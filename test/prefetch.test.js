'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { openDb, upsertAlbum } = require('../src/db');
const { startPrefetcher } = require('../src/prefetch');

const tick = () => new Promise(r => setTimeout(r, 20));

test('prefetch caches what is playing and retries failures later', async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Blue', artist: 'Joni Mitchell' });
  const cache = new Map(), calls = [];
  let fail = true;
  const lookup = async (d, album, opts = {}) => {
    if (opts.cacheOnly) return cache.has(album.title) ? cache.get(album.title) : undefined;
    calls.push(album.title);
    if (fail) throw new Error('MusicBrainz 503');
    cache.set(album.title, { ok: true });
    return cache.get(album.title);
  };
  const tracker = new EventEmitter();
  tracker.current = () => [{ album_id: id, album: 'Blue', album_artist: 'Joni Mitchell' }];
  const pf = startPrefetcher({ db, tracker, lookup });
  tracker.emit('change');
  await tick();
  assert.deepEqual(calls, ['Blue']);
  const e = [...pf.queue.values()][0];
  assert.equal(e.attempts, 1);
  assert.ok(e.notBefore - Date.now() > 50000, 'retry waits about a minute');
  // Due again: this time it works and leaves the queue.
  fail = false; e.notBefore = 0; pf.add({ id, artist: 'Joni Mitchell', title: 'Blue' });
  await tick();
  assert.equal(pf.queue.size, 0);
  assert.ok(cache.has('Blue'));
  // Already cached albums aren't fetched again.
  pf.add({ id, artist: 'Joni Mitchell', title: 'Blue' }); await tick();
  assert.equal(calls.length, 2);
  pf.stop();
});

test('sweep queues library albums that have no cached lookup', async () => {
  const db = openDb(':memory:');
  upsertAlbum(db, { title: 'Aja', artist: 'Steely Dan' });
  upsertAlbum(db, { title: 'Gaucho', artist: 'Steely Dan' });
  const fetched = [];
  const lookup = async (d, album, opts = {}) => (opts.cacheOnly ? (album.title === 'Aja' ? {} : undefined) : (fetched.push(album.title), {}));
  const pf = startPrefetcher({ db, tracker: null, lookup });
  pf.sweep();
  await tick(); await tick();
  assert.deepEqual(fetched, ['Gaucho']);
  pf.stop();
});
