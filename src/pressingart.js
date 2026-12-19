'use strict';
// Covers of the pressings picked for listens. A listen with a Discogs pressing
// shows that pressing's front cover (say, the US LP's sleeve rather than the
// original German one) instead of the album's. Looked up in the background
// after a listen is saved or its pressing changes, and at start for listens
// saved before this existed. Nothing here blocks a page.

function createPressingCovers({ db, lookup = (db, id) => require('./dgcredits').pressingCover(db, id), onChange = () => {}, log = () => {}, retryMinutes = 10 } = {}) {
  let running = false, again = false, pauseUntil = 0;

  async function fill() {
    if (running) { again = true; return; }
    if (Date.now() < pauseUntil) return;
    running = true;
    try {
      do {
        again = false;
        const ids = db.prepare(`SELECT DISTINCT discogs_release_id AS id FROM listens
          WHERE discogs_release_id IS NOT NULL AND pressing_artwork_url IS NULL ORDER BY id DESC`).all().map(r => r.id);
        for (const id of ids) {
          let url;
          try { url = await lookup(db, id); }
          catch (e) {
            if (e.code === 'NO_DISCOGS') return; // this build has no Discogs key
            pauseUntil = Date.now() + retryMinutes * 60000;
            log(`[discogs] pressing cover for release ${id} failed (${e.message}); trying again in ${retryMinutes} min`);
            const t = setTimeout(run, retryMinutes * 60000);
            if (t.unref) t.unref();
            return;
          }
          const r = db.prepare('UPDATE listens SET pressing_artwork_url = ? WHERE discogs_release_id = ? AND pressing_artwork_url IS NULL').run(url || '', id);
          if (r.changes && url) onChange();
        }
      } while (again);
    } finally { running = false; }
  }
  const run = () => fill().catch(e => log('[discogs] pressing covers:', e.message));
  return { fill: run };
}

module.exports = { createPressingCovers };
