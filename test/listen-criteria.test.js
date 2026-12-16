'use strict';
// What counts as a listen (Settings: countBy) and where the album's length comes from.
const test = require('node:test');
const assert = require('node:assert');
const { openDb, listListens, upsertAlbum, matchKey } = require('../src/db');
const { ListenTracker, heardSeconds } = require('../src/tracker');
const { albumShape } = require('../src/albumshape');
const { getSettings, updateSettings } = require('../src/settings');

function sim(opts = {}) {
  const db = openDb(':memory:');
  const tracker = new ListenTracker(db, { minTracks: 3, minTrackSeconds: 30, minAlbumMinutes: 15, sessionGapMinutes: 30, continueHours: 6, ...opts });
  let t = new Date('2026-12-16T18:00:00Z');
  const zone = (state, track) => ({
    zone_id: 'z1', display_name: 'Den', state,
    now_playing: track && { length: track.length, image_key: 'img-' + track.album,
      three_line: { line1: track.title, line2: track.artist, line3: track.album } },
  });
  const advance = s => { t = new Date(t.getTime() + s * 1000); };
  return {
    db, tracker,
    play(track, seconds) {
      tracker.update([zone('playing', track)], t);
      for (let s = 10; s <= seconds; s += 10) { advance(10); tracker.update([zone('playing', track)], t); }
    },
    stop(seconds) { tracker.update([zone('stopped', null)], t); advance(seconds); tracker.tick(t); },
    listens: () => listListens(db, { status: 'pending' }),
  };
}
const album = (name, n, len = 300) => Array.from({ length: n }, (_, i) => ({ title: `${name} ${i + 1}`, artist: 'Band', album: name, length: len }));
// 10 tracks of 5 minutes: 50 minutes.
const shape = { tracks: 10, seconds: 3000 };

test('default is 75% of the album’s length', () => {
  const s = sim({ albumShape: () => shape });
  assert.equal(s.tracker.opts.countBy, 'albumPercent');
  assert.equal(s.tracker.opts.albumPercent, 75);
  for (const tr of album('Long', 7)) s.play(tr, 300); // 35 of 50 min: 70%
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0, '70% is not enough');

  const s2 = sim({ albumShape: () => shape });
  for (const tr of album('Long', 8)) s2.play(tr, 300); // 80%
  assert.equal(s2.listens().length, 1, 'queued as soon as 75% is heard, before the session ends');
  assert.equal(s2.tracker.current()[0].counting.by, 'albumPercent');
  assert.equal(s2.tracker.current()[0].counting.need, 2250);
});

test('repeating one track does not add up to the album', () => {
  const s = sim({ albumShape: () => shape });
  const tr = album('Loop', 1)[0];
  for (let i = 0; i < 10; i++) { s.play(tr, 300); s.play({ ...tr, title: 'x' + i, album: 'Other' }, 1); s.play(tr, 300); }
  s.stop(31 * 60);
  assert.equal(s.listens().filter(l => l.album_title === 'Loop').length, 0);
  assert.equal(heardSeconds([{ track: 'a', played: 300, length: 300 }, { track: 'a', played: 300, length: 300 }, { track: 'b', played: 100 }]), 400);
});

test('share of tracks', () => {
  const s = sim({ countBy: 'trackPercent', trackPercent: 50, albumShape: () => shape });
  for (const tr of album('Half', 4)) s.play(tr, 60);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0, '4 of 10 tracks');
  const s2 = sim({ countBy: 'trackPercent', trackPercent: 50, albumShape: () => shape });
  for (const tr of album('Half', 5)) s2.play(tr, 60);
  s2.stop(31 * 60);
  assert.equal(s2.listens().length, 1, '5 of 10 tracks');
});

test('number of tracks only, and minutes only', () => {
  const s = sim({ countBy: 'tracks', minTracks: 4 });
  s.play({ title: 'Epic', artist: 'B', album: 'One Track', length: 3600 }, 3600);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0, 'an hour of one track is not 4 tracks');
  const s2 = sim({ countBy: 'minutes', minAlbumMinutes: 20 });
  for (const tr of album('Short', 6, 180)) s2.play(tr, 180); // 18 min
  s2.stop(31 * 60);
  assert.equal(s2.listens().length, 0, '6 tracks but under 20 minutes');
  const s3 = sim({ countBy: 'minutes', minAlbumMinutes: 20 });
  s3.play({ title: 'Epic', artist: 'B', album: 'One Track', length: 3600 }, 1300);
  assert.equal(s3.listens().length, 1);
});

test('percentage modes use the tracks-or-minutes rule until the album is known', () => {
  const s = sim({ albumShape: () => null });
  for (const tr of album('Unknown', 3, 120)) s.play(tr, 120);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 1);
  const s2 = sim({ albumShape: () => null });
  s2.play(album('Unknown', 1)[0], 120);
  assert.equal(s2.tracker.current()[0].counting.by, 'fallback');
});

test('restart from track 1 is a new listen only after a full listen’s worth', () => {
  const s = sim({ albumShape: () => shape });
  const tracks = album('Again', 10);
  for (const tr of tracks.slice(0, 4)) s.play(tr, 300); // 40%: not a full listen
  for (const tr of tracks) s.play(tr, 300); // starts over, then plays it all
  s.stop(31 * 60);
  assert.equal(s.listens().length, 1, 'the early start joins the same listen');
  const s2 = sim({ albumShape: () => shape });
  for (const tr of tracks.slice(0, 8)) s2.play(tr, 300); // 80%
  for (const tr of tracks) s2.play(tr, 300);
  s2.stop(31 * 60);
  assert.equal(s2.listens().length, 2);
});

test('album length from the cached MusicBrainz lookup, then Discogs', () => {
  const db = openDb(':memory:');
  assert.equal(albumShape(db, { artist: 'Band', title: 'Thing' }), null);
  const media = [{ tracks: [{ length_ms: 200000 }, { length_ms: 100000 }] }, { tracks: [{ length_ms: null }] }];
  db.prepare('INSERT INTO mb_cache (key, data) VALUES (?, ?)').run('q:' + matchKey('Band', 'Thing'), JSON.stringify({ media }));
  assert.deepEqual(albumShape(db, { artist: 'Band', title: 'Thing (Remastered 2011)' }), { tracks: 3, seconds: 450, source: 'musicbrainz' },
    'cleaned title; a missing length counts as the average');
  const id = upsertAlbum(db, { title: 'Pressed', artist: 'Band' });
  db.prepare('UPDATE albums SET discogs_identified = 1, discogs_release_id = 42 WHERE id = ?').run(id);
  db.prepare('INSERT INTO discogs_cache (key, data) VALUES (?, ?)').run('release:42:v2',
    JSON.stringify({ info: { source: 'discogs', media: [{ tracks: [{ length_ms: 60000 }, { length_ms: 60000 }] }] } }));
  assert.deepEqual(albumShape(db, { artist: 'Band', title: 'Pressed' }), { tracks: 2, seconds: 120, source: 'discogs' });
});

test('settings: countBy choices and percentages', () => {
  const db = openDb(':memory:');
  assert.equal(getSettings(db).countBy, 'albumPercent');
  assert.equal(getSettings(db).albumPercent, 75);
  assert.equal(updateSettings(db, { countBy: 'trackPercent', trackPercent: 60 }).countBy, 'trackPercent');
  assert.throws(() => updateSettings(db, { countBy: 'vibes' }), /one of/);
  assert.throws(() => updateSettings(db, { albumPercent: 101 }), /1 to 100/);
  assert.equal(updateSettings(db, { countBy: null }).countBy, 'albumPercent');
});
