'use strict';
// Background MusicBrainz prefetch: looks albums up before anyone opens their
// page, so Now Playing and album pages read from the local cache. Albums come
// from what's playing, new listens, and a slow sweep over the whole library.
// Failed lookups (MusicBrainz busy, network down) are retried later with
// growing pauses; nothing here ever blocks a page.
const { albumInfo } = require('./mbinfo');
const dgc = require('./dgcredits');

const BACKOFF_MIN = [1, 5, 30, 120, 360]; // minutes between attempts

function startPrefetcher({ db, tracker, log = () => {}, sweepMinutes = 10, lookup = albumInfo, discogs = { needs: dgc.needsDiscogs, lookup: dgc.discogsCredits }, timers = { setTimeout, clearTimeout, setInterval, clearInterval } } = {}) {
  const queue = new Map(); // key -> { album, attempts, notBefore }
  let running = false, stopped = false, wake = null;

  const keyOf = a => (a.id ? 'id:' + a.id : 'q:' + a.artist + '\u0001' + a.title);
  function add(album, { front = false } = {}) {
    if (!album || !album.title || !album.artist || stopped) return;
    const k = keyOf(album);
    const cur = queue.get(k);
    if (cur) { if (front) cur.notBefore = Math.min(cur.notBefore, Date.now()); }
    else queue.set(k, { album, attempts: 0, notBefore: Date.now(), front });
    kick();
  }
  function fromRow(a) { return { id: a.id, artist: a.artist, title: a.title, mbid: a.musicbrainz_release_group_id }; }
  function albumById(id) { const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(id); return a && fromRow(a); }

  function next() {
    const now = Date.now();
    let best = null;
    for (const [k, e] of queue) {
      if (e.notBefore > now) continue;
      if (!best || (e.front && !best[1].front)) best = [k, e];
      if (e.front) break;
    }
    return best;
  }
  function kick() {
    if (running || stopped) return;
    const n = next();
    if (!n) {
      // Sleep until the earliest retry is due.
      const due = Math.min(...[...queue.values()].map(e => e.notBefore));
      if (Number.isFinite(due)) { timers.clearTimeout(wake); wake = timers.setTimeout(kick, Math.max(1000, due - Date.now())); if (wake.unref) wake.unref(); }
      return;
    }
    const [k, e] = n;
    running = true;
    Promise.resolve()
      .then(async () => {
        // Already cached (e.g. a page looked it up)? Then there's nothing to do.
        // Summaries from an older version count as missing, so they get refreshed.
        if (await lookup(db, e.album, { cacheOnly: true }) === undefined) {
          await lookup(db, e.album, { strict: true });
          log(`[musicbrainz] cached "${e.album.title}"`);
        }
        // Then personnel from Discogs (when this build has a Discogs key).
        if (e.album.id && discogs.needs(db, e.album.id)) {
          await discogs.lookup(db, e.album.id);
          log(`[discogs] credits for "${e.album.title}"`);
        }
      })
      .then(() => queue.delete(k), err => {
        e.attempts++;
        if (e.attempts > BACKOFF_MIN.length) { queue.delete(k); log(`[lookup] giving up on "${e.album.title}" for now: ${err.message}`); return; }
        e.notBefore = Date.now() + BACKOFF_MIN[e.attempts - 1] * 60000;
        e.front = false;
        log(`[lookup] "${e.album.title}" failed (${err.message}); retrying in ${BACKOFF_MIN[e.attempts - 1]} min`);
      })
      .finally(() => { running = false; if (!stopped) timers.setTimeout(kick, 0); });
  }

  // Everything in the library that has no cached lookup yet.
  function sweep() {
    for (const a of db.prepare('SELECT * FROM albums ORDER BY id DESC').all()) {
      const album = fromRow(a);
      Promise.resolve(lookup(db, album, { cacheOnly: true }))
        .then(v => { if (v === undefined || discogs.needs(db, album.id)) add(album); }).catch(() => {});
    }
  }

  const onChange = () => {
    for (const p of tracker.current()) {
      add(p.album_id ? albumById(p.album_id) : { artist: p.album_artist, title: p.album }, { front: true });
    }
  };
  const onListen = ({ id }) => {
    const l = db.prepare('SELECT album_id FROM listens WHERE id = ?').get(id);
    if (l) add(albumById(l.album_id), { front: true });
  };
  if (tracker) { tracker.on('change', onChange); tracker.on('listen', onListen); }
  const first = timers.setTimeout(sweep, 30000); if (first.unref) first.unref();
  const every = timers.setInterval(sweep, sweepMinutes * 60000); if (every.unref) every.unref();

  return {
    add, sweep, queue,
    stop() {
      stopped = true;
      timers.clearTimeout(first); timers.clearInterval(every); timers.clearTimeout(wake);
      if (tracker) { tracker.off('change', onChange); tracker.off('listen', onListen); }
    },
  };
}

module.exports = { startPrefetcher };
