'use strict';
// Starts the whole app (database, Roon tracking, web server). Used by the
// command line entry (src/index.js) and the Mac menu bar app (electron/main.js).
const path = require('path');
const { openDb } = require('./db');
const { ListenTracker } = require('./tracker');
const { createServer } = require('./server');

function startApp({ dataDir, port, roonCore, roonDisabled = false, log = console.log } = {}) {
  dataDir = dataDir || process.env.DATA_DIR || null;
  const dbPath = process.env.DB_PATH || (dataDir ? path.join(dataDir, 'listeningdiary.db') : undefined);
  const db = openDb(dbPath);
  const tracker = new ListenTracker(db, { log });
  if (roonCore !== undefined) process.env.ROON_CORE = roonCore || '';
  const roon = roonDisabled ? null : require('./roon').startRoon(tracker, {
    configDir: process.env.ROON_CONFIG_DIR || dataDir || undefined, log,
  });
  port = Number(port || process.env.PORT || 8080);

  return new Promise((resolve, reject) => {
    const server = createServer({ db, tracker, roon }).listen(port);
    server.once('error', reject);
    server.once('listening', () => {
      log(`[web] Listening Diary on http://localhost:${port}`);
      let stopped = false;
      resolve({
        db, tracker, roon, server, port,
        stop() {
          if (stopped) return;
          stopped = true;
          // Record any listen that's already long enough before exiting.
          try { tracker.flush(new Date()); } catch (e) { log('[app] flush failed', e); }
          server.close();
          db.close();
        },
      });
    });
  });
}

module.exports = { startApp };
