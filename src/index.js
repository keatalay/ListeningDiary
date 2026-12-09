'use strict';
const { openDb } = require('./db');
const { ListenTracker } = require('./tracker');
const { createServer } = require('./server');

const db = openDb();
const tracker = new ListenTracker(db, { log: console.log });
const roon = process.env.ROON_DISABLED === '1' ? null : require('./roon').startRoon(tracker);
const port = Number(process.env.PORT || 8080);
createServer({ db, tracker, roon }).listen(port, () => console.log(`[web] Listening Diary on http://localhost:${port}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    // Record any listen that's already long enough before exiting.
    try { tracker.flush(new Date()); } catch (e) { console.error(e); }
    db.close();
    process.exit(0);
  });
}
