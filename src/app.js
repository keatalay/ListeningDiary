'use strict';
// Starts the whole app (database, Roon tracking, web server). Used by the
// command line entry (src/index.js) and the Mac menu bar app (electron/main.js).
const path = require('path');
const { openDb } = require('./db');
const { ListenTracker } = require('./tracker');
const { createServer } = require('./server');

function startApp({ dataDir, port, roonCore, roonDisabled = false, advertise = process.env.ADVERTISE !== '0', log = console.log } = {}) {
  dataDir = dataDir || process.env.DATA_DIR || null;
  const dbPath = process.env.DB_PATH || (dataDir ? path.join(dataDir, 'listeningdiary.db') : undefined);
  const db = openDb(dbPath);
  const settings = require('./settings');
  const prefs = settings.getSettings(db);
  // Listen-counting thresholds come from the Settings page (or env defaults).
  const tracker = new ListenTracker(db, { log, ...settings.trackerOpts(prefs) });
  if (roonCore !== undefined) process.env.ROON_CORE = roonCore || '';
  const roon = roonDisabled ? null : require('./roon').startRoon(tracker, {
    configDir: process.env.ROON_CONFIG_DIR || dataDir || undefined, log,
  });
  port = Number(port || process.env.PORT || 8080);

  return new Promise((resolve, reject) => {
    const ctx = { db, tracker, roon };
    const server = createServer(ctx).listen(port);
    server.once('error', reject);
    server.once('listening', () => {
      log(`[web] Fermata on http://localhost:${port}`);
      // Announce on the network so the app on other Macs can find this diary.
      let ad = null, stopped = false;
      // Look albums up on MusicBrainz in the background (Settings page, or
      // PREFETCH=0 for the starting value). Turned on and off while running.
      ctx.setPrefetch = on => {
        if (on && !ctx.prefetch && !stopped) ctx.prefetch = require('./prefetch').startPrefetcher({ db, tracker, log });
        else if (!on && ctx.prefetch) { ctx.prefetch.stop(); ctx.prefetch = null; }
      };
      ctx.setPrefetch(prefs.prefetch);
      // File credits for albums already looked up (e.g. after updating), so
      // people link across albums without waiting for any lookups.
      const bf = setTimeout(() => {
        try { const n = require('./mbinfo').backfillCredits(db); if (n) log(`[credits] filed credits for ${n} albums`); }
        catch (e) { log('[credits] backfill failed', e.message); }
      }, 1000);
      if (bf.unref) bf.unref();
      if (advertise) {
        try { ad = require('./discovery').advertise({ port, version: require('../package.json').version, log }); }
        catch (e) { log('[discovery] could not announce', e.message); }
      }
      resolve({
        db, tracker, roon, server, port,
        stop() {
          if (stopped) return;
          stopped = true;
          // Record any listen that's already long enough before exiting.
          try { tracker.flush(new Date()); } catch (e) { log('[app] flush failed', e); }
          if (ad) ad.stop().catch(() => {});
          if (ctx.prefetch) ctx.prefetch.stop();
          server.close();
          db.close();
        },
      });
    });
  });
}

module.exports = { startApp };
