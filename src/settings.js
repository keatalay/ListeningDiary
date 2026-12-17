'use strict';
// Preferences shown on the Settings page. They live in the diary's database
// (settings table, key 'prefs'), so every Mac and device using this diary
// shares them. Environment variables (MIN_TRACKS, PREFETCH=0, …) still set the
// starting values; anything changed on the Settings page wins over them.
const { DEFAULTS: TRACKER, COUNT_BY } = require('./tracker');

const DEFS = {
  // Album pages: check off tracks heard in Roon in the track list.
  checkHeardTracks: { type: 'bool', default: false },
  // Diary: show how many tracks and how long a Roon listen played on its row.
  diaryPlayDetails: { type: 'bool', default: false },
  // Look albums up on MusicBrainz and Discogs in the background.
  prefetch: { type: 'bool', default: process.env.PREFETCH !== '0' },
  // Listen counting (src/tracker.js). countBy picks the criterion; the
  // percentage modes fall back to minTracks-or-minAlbumMinutes until the
  // album's length is known.
  countBy: { type: 'enum', values: COUNT_BY, default: TRACKER.countBy },
  albumPercent: { type: 'int', min: 1, max: 100, default: TRACKER.albumPercent },
  trackPercent: { type: 'int', min: 1, max: 100, default: TRACKER.trackPercent },
  minTracks: { type: 'int', min: 1, max: 30, default: TRACKER.minTracks },
  minTrackSeconds: { type: 'int', min: 5, max: 600, default: TRACKER.minTrackSeconds },
  minAlbumMinutes: { type: 'int', min: 1, max: 240, default: TRACKER.minAlbumMinutes },
  sessionGapMinutes: { type: 'int', min: 5, max: 240, default: TRACKER.sessionGapMinutes },
  continueHours: { type: 'int', min: 0, max: 48, default: TRACKER.continueHours },
};
const TRACKER_KEYS = ['countBy', 'albumPercent', 'trackPercent', 'minTracks', 'minTrackSeconds', 'minAlbumMinutes', 'sessionGapMinutes', 'continueHours'];

function saved(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'prefs'").get();
  try { return r ? JSON.parse(r.value) || {} : {}; } catch { return {}; }
}

function defaults() { return Object.fromEntries(Object.entries(DEFS).map(([k, d]) => [k, d.default])); }

// Every preference: saved values over the defaults.
function getSettings(db) {
  const out = defaults(), s = saved(db);
  for (const k of Object.keys(DEFS)) if (k in s && valid(k, s[k]) !== undefined) out[k] = valid(k, s[k]);
  return out;
}

function valid(key, v) {
  const d = DEFS[key];
  if (!d) return undefined;
  if (d.type === 'bool') return typeof v === 'boolean' ? v : undefined;
  if (d.type === 'enum') return d.values.includes(v) ? v : undefined;
  const n = Number(v);
  if (v === null || v === '' || !Number.isInteger(n) || n < d.min || n > d.max) return undefined;
  return n;
}

// Save some preferences. null resets one to its default. Throws (with
// .status 400) on an unknown key or a value out of range; nothing is saved then.
function updateSettings(db, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('send an object of settings');
  const s = saved(db);
  for (const [k, v] of Object.entries(patch)) {
    const d = DEFS[k];
    if (!d) throw bad(`unknown setting "${k}"`);
    if (v === null) { delete s[k]; continue; }
    const ok = valid(k, v);
    if (ok === undefined) throw bad(d.type === 'bool' ? `${k} must be true or false`
      : d.type === 'enum' ? `${k} must be one of ${d.values.join(', ')}` : `${k} must be a whole number from ${d.min} to ${d.max}`);
    s[k] = ok;
  }
  db.prepare("INSERT INTO settings (key, value) VALUES ('prefs', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(s));
  return getSettings(db);
}
function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

const trackerOpts = s => Object.fromEntries(TRACKER_KEYS.map(k => [k, s[k]]));

module.exports = { DEFS, TRACKER_KEYS, getSettings, updateSettings, defaults, trackerOpts };
