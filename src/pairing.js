'use strict';
// Who may use the diary over the network.
//
// The Mac that keeps the diary (requests from localhost) always may. Any other
// device pairs once: the diary's Mac shows a 6-digit code, the device enters it
// at /pair and gets a long-lived cookie. Paired devices are listed at /devices,
// where they can be removed. PAIRING=off turns all of this off (an open diary,
// as before v0.6.3).
const crypto = require('crypto');
const path = require('path');
const express = require('express');

const COOKIE = 'ld_device';
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const SEEN_EVERY_MS = 60 * 60 * 1000;

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const get = (db, key) => { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? JSON.parse(r.value) : null; };
function put(db, key, value) {
  if (value == null) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

const enabled = () => !/^(off|0|false|no)$/i.test(process.env.PAIRING || '');

// A new code replaces any earlier one. Stored hashed, like device tokens.
function newCode(db, now = Date.now()) {
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const expires = now + CODE_TTL_MS;
  put(db, 'pair_code', { hash: sha(code), expires, tries: 0 });
  return { code, expires: new Date(expires).toISOString() };
}

// Returns a device token for a right code; throws otherwise. A code works once,
// and five wrong tries use it up.
function redeem(db, code, name, now = Date.now()) {
  const c = get(db, 'pair_code');
  const fail = msg => Object.assign(new Error(msg), { status: 400 });
  if (!c || now > c.expires) { put(db, 'pair_code', null); throw fail('That code has expired. Show a new one on the diary’s Mac.'); }
  const given = String(code || '').replace(/\D/g, '');
  const ok = given.length === 6 && crypto.timingSafeEqual(Buffer.from(sha(given), 'hex'), Buffer.from(c.hash, 'hex'));
  if (!ok) {
    c.tries += 1;
    if (c.tries >= MAX_TRIES) { put(db, 'pair_code', null); throw fail('Too many wrong tries. Show a new code on the diary’s Mac.'); }
    put(db, 'pair_code', c);
    throw fail('That code isn’t right.');
  }
  put(db, 'pair_code', null);
  const token = crypto.randomBytes(32).toString('base64url');
  const at = new Date(now).toISOString();
  const devices = get(db, 'paired_devices') || [];
  devices.push({ id: crypto.randomBytes(6).toString('hex'), name: String(name || '').trim().slice(0, 60) || 'Device', hash: sha(token), paired_at: at, last_seen: at });
  put(db, 'paired_devices', devices);
  return token;
}

const listDevices = db => (get(db, 'paired_devices') || []).map(({ hash, ...d }) => d);
function removeDevice(db, id) {
  const devices = get(db, 'paired_devices') || [];
  const left = devices.filter(d => d.id !== id);
  put(db, 'paired_devices', left);
  return left.length !== devices.length;
}
function deviceFor(db, token, now = Date.now()) {
  if (!token) return null;
  const devices = get(db, 'paired_devices') || [];
  const h = sha(token);
  const d = devices.find(x => x.hash === h);
  if (d && now - Date.parse(d.last_seen) > SEEN_EVERY_MS) { d.last_seen = new Date(now).toISOString(); put(db, 'paired_devices', devices); }
  return d || null;
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// From this computer itself. The Host check keeps a web page on another site
// from reaching the diary through a hostname that resolves to 127.0.0.1.
function isLocal(req) {
  // Tailscale Serve (and any other proxy on this Mac) connects from 127.0.0.1
  // on behalf of another device: that device pairs like any other.
  if (require('./tailscale').isProxied(req)) return false;
  const a = req.socket.remoteAddress || '';
  if (!(a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1')) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

// Pages and calls anyone on the network may reach: the pairing page and what it
// needs, the app's identity for discovery, and the Discogs sign-in return (it
// checks its own one-time token, and opens in a browser that may not be paired).
// The home screen icon and web app manifest too: phones fetch them without the
// pairing cookie.
const OPEN = new Set(['/pair', '/api/pair', '/api/info', '/style.css', '/favicon.ico', '/favicon.svg', '/discogs/callback',
  '/manifest.webmanifest', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png',
  // Setting up a phone (src/routes/phone.js): it pairs afterwards, over HTTPS.
  '/phone', '/api/phone', '/fermata.mobileconfig', '/fermata-ca.crt', '/sw.js']);

function guard(req, res, next) {
  if (!enabled() || OPEN.has(req.path)) return next();
  const db = req.app.locals.db;
  if (isLocal(req)) { req.ldDevice = { local: true }; return next(); }
  const d = deviceFor(db, cookieValue(req, COOKIE));
  if (d) { req.ldDevice = d; return next(); }
  if (req.path.startsWith('/api/') || req.path.startsWith('/art/') || req.method !== 'GET') {
    return res.status(401).json({ error: 'This device isn’t paired with the diary yet.', pair: '/pair' });
  }
  res.redirect(302, '/pair?next=' + encodeURIComponent(req.originalUrl));
}

function router() {
  const r = express.Router();
  r.use(express.json());
  const page = f => (req, res) => res.sendFile(path.join(__dirname, '..', 'public', f));
  r.get('/pair', page('pair.html'));
  r.get('/devices', page('devices.html'));

  r.post('/api/pair', (req, res) => {
    const db = req.app.locals.db;
    try {
      const token = redeem(db, req.body && req.body.code, req.body && req.body.name);
      res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', maxAge: 10 * 365 * 24 * 3600 * 1000, path: '/' });
      res.json({ paired: true });
      // Let the diary's own Devices page list it right away.
      if (req.app.locals.notifyChanged) req.app.locals.notifyChanged();
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  // These sit behind guard(): only this Mac and paired devices get here.
  r.get('/api/devices', (req, res) => res.json({
    enabled: enabled(), this_device: req.ldDevice && req.ldDevice.local ? 'local' : (req.ldDevice && req.ldDevice.id) || null,
    devices: listDevices(req.app.locals.db),
  }));
  r.post('/api/devices/code', (req, res) => res.json(newCode(req.app.locals.db)));
  r.delete('/api/devices/:id', (req, res) => {
    if (!removeDevice(req.app.locals.db, req.params.id)) return res.status(404).json({ error: 'no such device' });
    res.status(204).end();
    if (req.app.locals.notifyChanged) req.app.locals.notifyChanged();
  });
  return r;
}

module.exports = { guard, router, newCode, redeem, listDevices, removeDevice, deviceFor, isLocal, cookieValue, enabled, COOKIE };
