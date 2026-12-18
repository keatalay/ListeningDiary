'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, listListens } = require('../src/db');
const { ListenTracker, pickAlbumArtist } = require('../src/tracker');

// Simulates a Roon zone feed: play(tracks) advances a fake clock.
function sim(opts = {}) {
  const db = openDb(':memory:');
  const tracker = new ListenTracker(db, { minTracks: 3, minTrackSeconds: 30, minAlbumMinutes: 15, sessionGapMinutes: 30, ...opts });
  let t = new Date('2026-12-09T18:00:00Z');
  const zone = (state, track) => ({
    zone_id: 'z1', display_name: 'Living Room', state,
    now_playing: track && { length: track.length, image_key: track.img || 'img-' + track.album,
      three_line: { line1: track.title, line2: track.artist, line3: track.album } },
  });
  const advance = s => { t = new Date(t.getTime() + s * 1000); };
  return {
    db, tracker,
    play(track, seconds) {
      tracker.update([zone('playing', track)], t);
      // Roon sends seek updates every second; sample every 10s.
      for (let s = 10; s <= seconds; s += 10) { advance(10); tracker.update([zone('playing', track)], t); }
    },
    pause(track, seconds) { tracker.update([zone('paused', track)], t); advance(seconds); tracker.tick(t); },
    stop(seconds) { tracker.update([zone('stopped', null)], t); advance(seconds); tracker.tick(t); },
    listens: () => listListens(db, { status: 'pending' }),
    trackPlays: () => db.prepare('SELECT * FROM track_plays ORDER BY id').all(),
  };
}

const album = (name, artist, n, len = 240) =>
  Array.from({ length: n }, (_, i) => ({ title: `${name} ${i + 1}`, artist, album: name, length: len }));

test('full album played through counts as one listen', () => {
  const s = sim();
  for (const tr of album('Kind of Blue', 'Miles Davis', 5)) s.play(tr, 240);
  s.stop(31 * 60);
  const l = s.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].album_title, 'Kind of Blue');
  assert.equal(l[0].album_artist, 'Miles Davis');
  assert.equal(l[0].tracks_played, 5);
  assert.equal(l[0].zone_name, 'Living Room');
  assert.equal(l[0].listened_at, '2026-12-09T18:00:00.000Z');
  assert.equal(l[0].source, 'roon');
  assert.equal(s.trackPlays().length, 5);
  assert.ok(s.trackPlays().every(p => p.listen_id === l[0].id));
});

test('shuffled tracks from different albums do not count', () => {
  const s = sim();
  for (let i = 0; i < 8; i++) s.play({ title: 'T' + i, artist: 'A' + i, album: 'Album ' + i, length: 200 }, 200);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0);
  assert.equal(s.trackPlays().length, 8);
});

test('two albums back to back give two listens', () => {
  const s = sim();
  for (const tr of album('Blue Train', 'John Coltrane', 4)) s.play(tr, 240);
  for (const tr of album('Moanin', 'Art Blakey', 4)) s.play(tr, 240);
  s.stop(31 * 60);
  assert.deepEqual(s.listens().map(l => l.album_title).sort(), ['Blue Train', 'Moanin']);
});

test('skipping through tracks quickly does not count', () => {
  const s = sim();
  for (const tr of album('Skipped', 'Someone', 6)) s.play(tr, 10);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0);
});

test('a short pause keeps the session; time paused is not counted', () => {
  const s = sim();
  const tracks = album('Pausey', 'P', 3, 300);
  s.play(tracks[0], 300);
  s.pause(tracks[1], 10 * 60);
  s.play(tracks[1], 300);
  s.play(tracks[2], 300);
  s.stop(31 * 60);
  const l = s.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 3);
  assert.ok(l[0].played_seconds <= 900, 'paused time excluded');
});

test('a single long track counts by minutes', () => {
  const s = sim();
  s.play({ title: 'Symphony No. 9', artist: 'Beethoven', album: 'Symphony No. 9', length: 4000 }, 1200);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 1);
});

test('a listen is queued for review as soon as it counts, and the session stays open until the gap passes', () => {
  const s = sim();
  const tracks = album('Open', 'O', 5);
  for (const tr of tracks.slice(0, 2)) s.play(tr, 240);
  s.play(tracks[2], 20);
  assert.equal(s.listens().length, 0, 'not yet: two tracks');
  s.play(tracks[2], 20);
  assert.equal(s.listens().length, 1, 'third track passed 30 s: queued');
  const id = s.listens()[0].id;
  assert.equal(s.tracker.current()[0].saved_status, 'pending');
  s.play(tracks[2], 200); s.play(tracks[3], 240); s.play(tracks[4], 240);
  s.stop(5 * 60);
  assert.equal(s.tracker.current().length, 1);
  s.stop(30 * 60);
  const l = s.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].id, id, 'same entry, extended');
  assert.equal(l[0].tracks_played, 5);
  assert.ok(Math.abs(l[0].played_seconds - 1200) <= 20, l[0].played_seconds);
  assert.equal(s.tracker.current().length, 0);
});

test('rejecting a queued listen while the album still plays keeps it out', () => {
  const s = sim();
  const tracks = album('Nope', 'N', 6);
  for (const tr of tracks.slice(0, 4)) s.play(tr, 240);
  const { rejectListens } = require('../src/db');
  assert.equal(rejectListens(s.db, [s.listens()[0].id]), 1);
  for (const tr of tracks.slice(4)) s.play(tr, 240);
  s.stop(31 * 60);
  assert.equal(s.listens().length, 0);
});

test('accepting a queued listen while it plays keeps it accepted as it grows', () => {
  const s = sim();
  const tracks = album('Yes', 'Y', 6);
  for (const tr of tracks.slice(0, 4)) s.play(tr, 240);
  const { acceptListens } = require('../src/db');
  acceptListens(s.db, [s.listens()[0].id]);
  for (const tr of tracks.slice(4)) s.play(tr, 240);
  s.stop(31 * 60);
  const l = listListens(s.db);
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 6);
  assert.equal(s.listens().length, 0);
});

test('flush on shutdown records qualifying sessions', () => {
  const s = sim();
  for (const tr of album('Flushed', 'F', 3)) s.play(tr, 240);
  s.tracker.flush(new Date('2026-12-09T19:00:00Z'));
  assert.equal(s.listens().length, 1);
});

test('compilation artist detection', () => {
  assert.equal(pickAlbumArtist([{ artist: 'A' }, { artist: 'B' }, { artist: 'C' }, { artist: 'D' }]), 'Various Artists');
  assert.equal(pickAlbumArtist([{ artist: 'A / Guest' }, { artist: 'A' }, { artist: 'A / Other' }]), 'A');
});

test('repeat listens of same album reuse the album row', () => {
  const s = sim();
  for (const tr of album('Again', 'R', 3)) s.play(tr, 240);
  s.stop(31 * 60);
  for (const tr of album('Again', 'R', 3)) s.play(tr, 240);
  s.stop(31 * 60);
  const l = s.listens();
  assert.equal(l.length, 2);
  assert.equal(l[0].album_id, l[1].album_id);
});

test('in-progress view reports playing time and whether it will count', () => {
  const s = sim();
  const tracks = album('Live', 'L', 5, 300);
  s.play(tracks[0], 300);
  s.play(tracks[1], 120);
  let [cur] = s.tracker.current(new Date('2026-12-09T18:07:00Z'));
  assert.equal(cur.played_seconds, 420);
  assert.equal(cur.tracks, 2);
  assert.equal(cur.will_count, false);
  s.play(tracks[1], 180); s.play(tracks[2], 300); s.play(tracks[3], 60);
  [cur] = s.tracker.current();
  assert.equal(cur.will_count, true);
});

test('a long album is one listen even when track artwork differs', () => {
  const s = sim();
  album('Long One', 'L', 8, 420).forEach((tr, i) => s.play({ ...tr, img: 'img-' + i }, 420));
  s.stop(31 * 60);
  const l = s.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 8);
});

test('an app restart mid-album continues the same listen', () => {
  const s = sim();
  const tracks = album('Restarted', 'R', 8, 300);
  tracks.slice(0, 4).forEach(tr => s.play(tr, 300));
  s.tracker.flush(new Date('2026-12-09T18:20:00Z')); // app quits; first half is recorded
  assert.equal(s.listens().length, 1);
  tracks.slice(4).forEach(tr => s.play(tr, 300)); // new tracker state, same db
  s.stop(31 * 60);
  const l = s.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 8);
  assert.equal(l[0].played_seconds, 2400);
});

test('playing the album again from the start is a second listen', () => {
  const s = sim();
  const tracks = album('Twice', 'T', 4, 240);
  tracks.forEach(tr => s.play(tr, 240));
  tracks.forEach(tr => s.play(tr, 240));
  s.stop(31 * 60);
  assert.equal(s.listens().length, 2);
});

test('replaying one favourite track mid-album stays one listen', () => {
  const s = sim();
  const tracks = album('Fave', 'F', 5, 240);
  [0, 1, 2, 1, 3, 4].forEach(i => s.play(tracks[i], 240));
  s.stop(31 * 60);
  assert.equal(s.listens().length, 1);
});

test('a track picked up mid-way after an app restart continues the earlier play', () => {
  const db = openDb(':memory:');
  const opts = { albumShape: () => ({ seconds: 1308 + 1038, tracks: 2 }) };
  const T = [{ title: 'Aspect-Prominent', length: 1308 }, { title: 'Tense-Prominent', length: 1038 }];
  const zone = (tr, seek) => ({ zone_id: 'z', display_name: 'MXN10', state: 'playing', now_playing: { length: tr.length, seek_position: seek, image_key: 'k',
    three_line: { line1: tr.title, line2: 'Oren Ambarchi', line3: 'Prophetic Perfect Tense' } } });
  let t = new Date('2026-12-18T16:07:00Z');
  const run = (tk, tr, from, secs) => { for (let s = 0; s <= secs; s += 10) tk.update([zone(tr, from + s)], new Date(t.getTime() + s * 1000)); t = new Date(t.getTime() + secs * 1000); };
  const a = new ListenTracker(db, opts);
  run(a, T[0], 0, 1140);
  a.flush(t); // quit to update: 19 minutes isn't 75% of the album yet
  assert.equal(listListens(db, { status: 'pending' }).length, 0);
  t = new Date(t.getTime() + 30000);
  const b = new ListenTracker(db, opts);
  run(b, T[0], 1170, 130);
  const cur = b.current(t)[0];
  assert.equal(cur.played_seconds, 1270);
  assert.equal(cur.tracks, 1);
  run(b, T[1], 0, 600);
  const l = listListens(db, { status: 'pending' });
  assert.equal(l.length, 1);
  assert.equal(l[0].listened_at, '2026-12-18T16:07:00.000Z');
  assert.equal(b.current(t)[0].saved_listen_id, l[0].id);
});
