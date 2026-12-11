'use strict';
// Listen counting against event sequences shaped like what the Roon API
// really sends: "loading" states between tracks, now_playing left in place
// after the queue ends, long pauses, app restarts and zone grouping.
const test = require('node:test');
const assert = require('node:assert');
const { openDb, listListens } = require('../src/db');
const { ListenTracker } = require('../src/tracker');

function roon(opts = {}) {
  const db = openDb(':memory:');
  const tracker = new ListenTracker(db, { minTracks: 3, minTrackSeconds: 30, minAlbumMinutes: 15, sessionGapMinutes: 30, continueHours: 6, ...opts });
  let t = new Date('2026-12-09T18:00:00Z');
  const np = tr => tr && { length: tr.length, seek_position: 0, image_key: 'img-' + tr.album + '-' + tr.title,
    three_line: { line1: tr.title, line2: tr.artist, line3: tr.album } };
  const zone = (state, tr, id = 'z1', name = 'Living Room') => ({ zone_id: id, display_name: name, state, now_playing: np(tr) });
  const advance = s => { t = new Date(t.getTime() + s * 1000); };
  const send = zones => tracker.update(zones, t);
  return {
    db, tracker, send, advance, zone,
    get now() { return t; },
    // A track as Roon delivers it: a brief "loading" state, then playing with
    // seek updates every second (sampled every 10 s here).
    play(tr, seconds, z = {}) {
      send([zone('loading', tr, z.id, z.name)]);
      advance(1);
      for (let s = 0; s < seconds; s += 10) { send([zone('playing', tr, z.id, z.name)]); advance(10); }
    },
    // Queue ran out: Roon reports "stopped" but keeps the last track in now_playing.
    queueEnds(tr, seconds, z = {}) { send([zone('stopped', tr, z.id, z.name)]); idle(seconds); },
    pause(tr, seconds, z = {}) { send([zone('paused', tr, z.id, z.name)]); idle(seconds); },
    restartApp() { tracker.flush(t); },
    listens: () => listListens(db, { status: 'pending' }),
  };
  // Nothing arrives from Roon while idle except our own 60 s tick.
  function idle(seconds) { for (let s = 0; s < seconds; s += 60) { advance(Math.min(60, seconds - s)); tracker.tick(t); } }
}

const album = (name, artist, n, len = 240) =>
  Array.from({ length: n }, (_, i) => ({ title: `${name} ${i + 1}`, artist, album: name, length: len }));

test('Roon: album played to the end of the queue is one listen', () => {
  const r = roon();
  const tracks = album('Blue', 'Joni Mitchell', 10, 240);
  tracks.forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[9], 40 * 60);
  const l = r.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 10);
  assert.ok(Math.abs(l[0].played_seconds - 2400) <= 20, l[0].played_seconds);
  assert.equal(r.tracker.current().length, 0);
});

test('Roon: now_playing briefly missing between tracks does not split the listen', () => {
  const r = roon();
  const tracks = album('Gaps', 'G', 6, 200);
  tracks.forEach(tr => { r.play(tr, 200); r.send([r.zone('loading', null)]); r.advance(2); });
  r.queueEnds(tracks[5], 40 * 60);
  assert.equal(r.listens().length, 1);
  assert.equal(r.listens()[0].tracks_played, 6);
});

test('Roon: a 70 minute album with a 2 hour pause in the middle is one listen', () => {
  const r = roon();
  const tracks = album('Long Player', 'LP', 14, 300);
  tracks.slice(0, 7).forEach(tr => r.play(tr, 300));
  r.play(tracks[7], 120);
  r.pause(tracks[7], 2 * 3600); // dinner
  r.play(tracks[7], 180);
  tracks.slice(8).forEach(tr => r.play(tr, 300));
  r.queueEnds(tracks[13], 40 * 60);
  const l = r.listens();
  assert.equal(l.length, 1, JSON.stringify(l.map(x => [x.listened_at, x.tracks_played])));
  assert.equal(l[0].tracks_played, 14);
  assert.equal(l[0].listened_at, '2026-12-09T18:00:01.000Z'); // first second was "loading"
});

test('Roon: two tracks, a long break, then the rest still adds up to one listen', () => {
  const r = roon();
  const tracks = album('Halves', 'H', 8, 240);
  tracks.slice(0, 2).forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[1], 90 * 60); // first part alone does not count
  assert.equal(r.listens().length, 0);
  tracks.slice(2).forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[7], 40 * 60);
  const l = r.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 8);
  assert.equal(l[0].listened_at, '2026-12-09T18:00:01.000Z'); // first second was "loading"
});

test('Roon: the same album again later from track 1 is a second listen', () => {
  const r = roon();
  const tracks = album('Again', 'A', 5, 240);
  tracks.forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[4], 2 * 3600);
  tracks.forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[4], 40 * 60);
  assert.equal(r.listens().length, 2);
});

test('Roon: album A, album B, then album A again from the start is three listens', () => {
  const r = roon();
  const a = album('Alpha', 'A', 4, 240), b = album('Beta', 'B', 4, 240);
  a.forEach(tr => r.play(tr, 240));
  b.forEach(tr => r.play(tr, 240));
  a.forEach(tr => r.play(tr, 240));
  r.queueEnds(a[3], 40 * 60);
  assert.deepEqual(r.listens().map(l => l.album_title).sort(), ['Alpha', 'Alpha', 'Beta']);
});

test('Roon: app restart during the first track still gives one listen', () => {
  const r = roon();
  const tracks = album('Early', 'E', 6, 240);
  r.play(tracks[0], 100);
  r.restartApp();
  r.play(tracks[0], 140);
  tracks.slice(1).forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[5], 40 * 60);
  const l = r.listens();
  assert.equal(l.length, 1);
  assert.equal(l[0].tracks_played, 6);
});

test('Roon: grouping zones mid-album keeps one listen', () => {
  const r = roon();
  const tracks = album('Grouped', 'G', 8, 240);
  tracks.slice(0, 4).forEach(tr => r.play(tr, 240));
  // Grouping makes a new zone; the old one disappears from the list.
  tracks.slice(4).forEach(tr => r.play(tr, 240, { id: 'z9', name: 'Living Room + Kitchen' }));
  r.queueEnds(tracks[7], 40 * 60, { id: 'z9', name: 'Living Room + Kitchen' });
  const l = r.listens();
  assert.equal(l.length, 1, JSON.stringify(l.map(x => [x.zone_name, x.tracks_played])));
  assert.equal(l[0].tracks_played, 8);
});

test('Roon: two zones playing different albums at once are tracked separately', () => {
  const r = roon();
  const a = album('Upstairs', 'U', 4, 240), b = album('Downstairs', 'D', 4, 240);
  for (let i = 0; i < 4; i++) {
    for (let s = 0; s < 240; s += 10) {
      r.send([r.zone('playing', a[i], 'z1', 'Office'), r.zone('playing', b[i], 'z2', 'Kitchen')]);
      r.advance(10);
    }
  }
  r.send([r.zone('stopped', a[3], 'z1', 'Office'), r.zone('stopped', b[3], 'z2', 'Kitchen')]);
  r.advance(40 * 60); r.tracker.tick(r.now);
  assert.deepEqual(r.listens().map(l => l.zone_name).sort(), ['Kitchen', 'Office']);
});

test('Roon: shuffle across the library never makes a listen', () => {
  const r = roon();
  for (let i = 0; i < 30; i++) r.play({ title: 'T' + i, artist: 'A' + (i % 7), album: 'Album ' + (i % 11), length: 220 }, 220);
  r.queueEnds(null, 40 * 60);
  assert.equal(r.listens().length, 0);
});

test('Roon: "add to diary now" saves an accepted listen that the rest of the album extends', () => {
  const r = roon();
  const tracks = album('Saved', 'S', 6, 240);
  r.play(tracks[0], 240); r.play(tracks[1], 100);
  const id = r.tracker.saveNow('z1', r.now);
  assert.ok(id);
  assert.equal(r.tracker.saveNow('z1', r.now), id, 'saving twice is one listen');
  const { listListens } = require('../src/db');
  let l = listListens(r.db);
  assert.equal(l.length, 1);
  assert.equal(r.tracker.current(r.now)[0].saved_listen_id, id);
  r.play(tracks[1], 140);
  tracks.slice(2).forEach(tr => r.play(tr, 240));
  r.queueEnds(tracks[5], 40 * 60);
  l = listListens(r.db);
  assert.equal(l.length, 1);
  assert.equal(r.listens().length, 0, 'nothing waiting for review');
  assert.equal(l[0].tracks_played, 6);
  assert.ok(Math.abs(l[0].played_seconds - 1440) <= 30, l[0].played_seconds);
});

test('Now Playing position starts over when the next track begins, even before Roon sends its seek', () => {
  const r = roon();
  const [a, b] = album('Seek', 'Artist', 2);
  // Roon's zone update for the next track can arrive with no seek position yet.
  const noSeek = (state, tr) => { const z = r.zone(state, tr); delete z.now_playing.seek_position; return z; };
  r.send([{ ...r.zone('playing', a), now_playing: { ...r.zone('playing', a).now_playing, seek_position: 200 } }]);
  r.advance(20);
  r.send([noSeek('playing', b)]);
  r.advance(5);
  assert.equal(r.tracker.current(r.now)[0].track, b.title);
  assert.equal(r.tracker.current(r.now)[0].track_seek, 5);
});

test('skipping within a track tells the pages, steady playback does not', () => {
  const r = roon();
  const [a] = album('Skip', 'Artist', 1);
  const at = (seek) => { const z = r.zone('playing', a); z.now_playing.seek_position = seek; return z; };
  let changes = 0;
  r.send([at(0)]);
  r.tracker.on('change', () => changes++);
  r.advance(10); r.send([at(10)]);
  r.advance(10); r.send([at(20)]);
  assert.equal(changes, 0);
  r.advance(1); r.send([at(150)]);
  assert.equal(changes, 1);
  assert.equal(r.tracker.current(r.now)[0].track_seek, 150);
});
