'use strict';
// Discogs: album search, the pressings (versions) of an album, and - once the
// user connects their account - adding releases to their collection/wantlist.
//
// Two kinds of authentication (https://www.discogs.com/developers):
// - The app's consumer key and secret: enough for search, versions and
//   images. They come from DISCOGS_KEY / DISCOGS_SECRET or build/discogs.json
//   (written by CI from GitHub secrets; not in the repository).
// - OAuth 1.0a (PLAINTEXT signatures over HTTPS) for the user's own account,
//   stored in the settings table.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'https://api.discogs.com';
const UA = `Fermata/${require('../package.json').version} +https://github.com/keatalay/ListeningDiary`;

function appCredentials() {
  // Trim: a key pasted with stray spaces makes Discogs answer "Invalid consumer".
  const clean = (key, secret) => {
    key = String(key || '').trim(); secret = String(secret || '').trim();
    return key && secret ? { key, secret } : null;
  };
  const env = clean(process.env.DISCOGS_KEY, process.env.DISCOGS_SECRET);
  if (env) return env;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build', 'discogs.json'), 'utf8'));
    return clean(c.key, c.secret);
  } catch { /* not configured */ }
  return null;
}

// ---- settings (OAuth tokens) ---------------------------------------------------
// (settings table: migration 004)
function getSetting(db, key) { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? JSON.parse(r.value) : null; }
function setSetting(db, key, value) {
  if (value == null) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

// The user's Discogs sign-in. In the Mac app it is encrypted with the macOS
// Keychain (Electron safeStorage, set up in electron/main.js); elsewhere it is
// stored as is. Older plain records are re-saved encrypted on first read.
let cipher = null;
function setCipher(c) { cipher = c && c.available() ? c : null; }
function saveToken(db, tok) {
  if (!tok) return setSetting(db, 'discogs_oauth', null);
  setSetting(db, 'discogs_oauth', cipher ? { enc: cipher.encrypt(JSON.stringify(tok)) } : tok);
}
function loadToken(db) {
  const v = getSetting(db, 'discogs_oauth');
  if (!v) return null;
  if (v.enc) {
    if (!cipher) return null;
    try { return JSON.parse(cipher.decrypt(v.enc)); } catch { return null; }
  }
  if (cipher) saveToken(db, v);
  return v;
}

// ---- requests ------------------------------------------------------------------
let queue = Promise.resolve();
let remaining = 60, resetAt = 0;

function oauthHeader(app, extra, tokenSecret = '') {
  const p = {
    oauth_consumer_key: app.key,
    oauth_nonce: crypto.randomBytes(12).toString('hex'),
    oauth_signature: `${encodeURIComponent(app.secret)}&${encodeURIComponent(tokenSecret)}`,
    oauth_signature_method: 'PLAINTEXT',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...extra,
  };
  return 'OAuth ' + Object.entries(p).map(([k, v]) => `${k}="${encodeURIComponent(v)}"`).join(', ');
}

// opts: { db (for user auth), user: true to sign as the connected user, method, body, fetchImpl, form: true for form-encoded replies }
function request(pathAndQuery, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const app = opts.app || appCredentials();
  if (!app) return Promise.reject(Object.assign(new Error('Discogs is not set up in this build'), { code: 'NO_DISCOGS' }));
  const run = queue.then(async () => {
    for (let attempt = 0; ; attempt++) {
      // Stay under Discogs' per-minute limit using the headers it sends back.
      if (remaining <= 2 && Date.now() < resetAt) await new Promise(r => setTimeout(r, resetAt - Date.now()));
      let auth;
      if (opts.oauth) auth = oauthHeader(app, opts.oauth.params, opts.oauth.tokenSecret);
      else if (opts.user) {
        const tok = loadToken(opts.db);
        if (!tok) throw Object.assign(new Error('Discogs account not connected'), { code: 'NOT_CONNECTED', status: 401 });
        auth = oauthHeader(app, { oauth_token: tok.token }, tok.secret);
      } else auth = `Discogs key=${app.key}, secret=${app.secret}`;
      const headers = { 'User-Agent': UA, Authorization: auth, Accept: 'application/json' };
      if (opts.body) headers['Content-Type'] = 'application/json';
      if (opts.oauth) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      let res;
      try {
        res = await fetchImpl(pathAndQuery.startsWith('http') ? pathAndQuery : API + pathAndQuery, {
          method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: AbortSignal.timeout(15000) });
      } catch (e) {
        if (attempt < 2) { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue; }
        throw e;
      }
      const h = res.headers && res.headers.get ? res.headers.get('x-discogs-ratelimit-remaining') : null;
      const left = h == null || h === '' ? NaN : Number(h);
      if (Number.isFinite(left)) { remaining = left; resetAt = Date.now() + 60000; }
      if (res.status === 429 && attempt < 2) { remaining = 0; resetAt = Date.now() + 20000; continue; }
      if (res.status === 404) return null;
      if (res.status === 204) return {};
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        try { msg = JSON.parse(text).message || text; } catch { /* plain text */ }
        throw Object.assign(new Error(`Discogs ${res.status}: ${String(msg).slice(0, 200)}`), { status: res.status });
      }
      if (opts.form) return Object.fromEntries(new URLSearchParams(text));
      return text ? JSON.parse(text) : {};
    }
  });
  queue = run.catch(() => {});
  return run;
}

// ---- shaping -------------------------------------------------------------------
// Discogs disambiguates artists as "Nirvana (2)" and marks name variations with "*".
const cleanArtist = s => String(s || '').replace(/\s*\(\d+\)$/, '').replace(/\*$/, '').trim();
function splitTitle(t) {
  const i = String(t).indexOf(' - ');
  return i < 0 ? { artist: '', title: t } : { artist: cleanArtist(t.slice(0, i)), title: t.slice(i + 3).trim() };
}

function searchResult(r) {
  const { artist, title } = splitTitle(r.title);
  return {
    title, artist,
    year: r.year ? parseInt(r.year, 10) || null : null,
    type: r.type === 'master' ? 'Album' : (r.format || []).slice(0, 3).join(', '),
    discogs_master_id: r.type === 'master' ? r.id : (r.master_id || null),
    discogs_release_id: r.type === 'release' ? r.id : null,
    artwork_url: r.cover_image && !/spacer\.gif$/.test(r.cover_image) ? r.cover_image : (r.thumb || null),
    discogs_url: 'https://www.discogs.com' + (r.uri || `/${r.type}/${r.id}`),
    origin: 'discogs',
  };
}

// One line describing a pressing: "Vinyl, LP, Album, Reissue · Blue Note BLP 1577 · US · 1958"
function versionSummary(v) {
  const fmt = [...(v.major_formats || []), ...String(v.format || '').split(',').map(s => s.trim()).filter(Boolean)];
  const released = v.released && v.released !== '0' ? v.released : null; // Discogs uses "0" for unknown
  return [[...new Set(fmt)].join(', '), [v.label, v.catno && v.catno !== 'none' ? v.catno : null].filter(Boolean).join(' '), v.country, released]
    .filter(Boolean).join(' · ');
}
function versionResult(v) {
  return {
    discogs_release_id: v.id, title: v.title, label: v.label || null, catno: v.catno || null, country: v.country || null,
    released: v.released || null, formats: v.major_formats || [], format_details: v.format || null,
    thumb: v.thumb || null, summary: versionSummary(v), discogs_url: `https://www.discogs.com/release/${v.id}`,
    have: v.stats && v.stats.community ? v.stats.community.in_collection : null,
    // Only filled in when the request is made as the connected user.
    in_collection: !!(v.stats && v.stats.user && v.stats.user.in_collection),
    in_wantlist: !!(v.stats && v.stats.user && v.stats.user.in_wantlist),
  };
}

// Discogs' format names for our listen formats (to filter pressings).
const FORMAT_FILTER = { vinyl: 'Vinyl', cd: 'CD', cassette: 'Cassette', digital_file: 'File' };

// ---- public API ------------------------------------------------------------------
async function search(q, { limit = 8, ...opts } = {}) {
  const body = await request(`/database/search?type=master&per_page=${limit}&q=${encodeURIComponent(q)}`, opts);
  let results = ((body && body.results) || []).map(searchResult);
  // Albums without a master release only exist as single releases.
  if (results.length < 3) {
    const rel = await request(`/database/search?type=release&per_page=${limit}&q=${encodeURIComponent(q)}`, opts);
    const known = new Set(results.map(r => r.discogs_master_id).filter(Boolean));
    results = results.concat(((rel && rel.results) || []).filter(r => !r.master_id || !known.has(r.master_id)).map(searchResult)).slice(0, limit);
  }
  return results;
}

async function versions(masterId, { format = null, page = 1, perPage = 50, ...opts } = {}) {
  const p = new URLSearchParams({ page, per_page: perPage, sort: 'released', sort_order: 'asc' });
  if (format && FORMAT_FILTER[format]) p.set('format', FORMAT_FILTER[format]);
  const asUser = opts.db && account(opts.db);
  const url = `/masters/${Number(masterId)}/versions?${p}`;
  // If the sign-in stopped working (revoked on Discogs), still show the pressings.
  const body = asUser ? await request(url, { ...opts, user: true }).catch(e => (e.status === 401 ? request(url, opts) : Promise.reject(e))) : await request(url, opts);
  if (!body) return null;
  return {
    versions: (body.versions || []).map(versionResult),
    page: body.pagination ? body.pagination.page : 1,
    pages: body.pagination ? body.pagination.pages : 1,
    total: body.pagination ? body.pagination.items : (body.versions || []).length,
  };
}

// The pressings of a master that are in the connected user's collection or
// wantlist (Discogs has no per-master collection query, so walk the versions
// as the user, 100 at a time, up to maxPages). null when not connected.
async function ownedVersions(db, masterId, { maxPages = 5, ...opts } = {}) {
  if (!account(db)) return null;
  const collection = [], wantlist = [];
  let page = 1, pages = 1;
  do {
    const r = await versions(masterId, { ...opts, db, page, perPage: 100 });
    if (!r) break;
    for (const v of r.versions) {
      if (v.in_collection) collection.push(v);
      else if (v.in_wantlist) wantlist.push(v);
    }
    pages = r.pages || 1;
    page++;
  } while (page <= pages && page <= maxPages);
  return { collection, wantlist, complete: page > pages };
}

// Best master for an album we know by name (to link out / list pressings).
async function findMaster(artist, title, opts = {}) {
  const p = new URLSearchParams({ type: 'master', per_page: '5', release_title: title });
  if (artist && !/^various artists$/i.test(artist)) p.set('artist', artist);
  const body = await request(`/database/search?${p}`, opts);
  const norm = s => String(s || '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const hit = ((body && body.results) || []).map(searchResult).find(r => norm(r.title) === norm(title));
  return hit || null;
}

// Best single release for an album with no master on Discogs (smaller or
// older records often exist only as one release).
async function findRelease(artist, title, opts = {}) {
  const p = new URLSearchParams({ type: 'release', per_page: '10', release_title: title });
  if (artist && !/^various artists$/i.test(artist)) p.set('artist', artist);
  const body = await request(`/database/search?${p}`, opts);
  const norm = s => String(s || '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const hit = ((body && body.results) || []).map(searchResult).find(r => norm(r.title) === norm(title));
  return hit || null;
}

async function release(id, opts = {}) {
  const r = await request(`/releases/${Number(id)}`, opts);
  if (!r) return null;
  return {
    discogs_release_id: r.id, master_id: r.master_id || null, title: r.title,
    artist: cleanArtist((r.artists || []).map(a => a.anv || a.name).join(', ')),
    summary: versionSummary({
      major_formats: (r.formats || []).map(f => f.name), format: (r.formats || []).flatMap(f => f.descriptions || []).join(', '),
      label: r.labels && r.labels[0] ? r.labels[0].name : null, catno: r.labels && r.labels[0] ? r.labels[0].catno : null,
      country: r.country, released: r.released || (r.year ? String(r.year) : null),
    }),
    discogs_url: r.uri || `https://www.discogs.com/release/${r.id}`,
  };
}

// ---- the user's account (OAuth 1.0a) -------------------------------------------
const pendingTokens = new Map(); // request token -> { secret, at }

async function startConnect(db, callbackUrl, opts = {}) {
  const r = await request('/oauth/request_token', { ...opts, method: 'POST', form: true, oauth: { params: { oauth_callback: callbackUrl } } });
  if (!r || !r.oauth_token) throw new Error('Discogs did not return a request token');
  pendingTokens.set(r.oauth_token, { secret: r.oauth_token_secret, at: Date.now() });
  for (const [k, v] of pendingTokens) if (Date.now() - v.at > 3600000) pendingTokens.delete(k);
  return `https://www.discogs.com/oauth/authorize?oauth_token=${encodeURIComponent(r.oauth_token)}`;
}

async function finishConnect(db, token, verifier, opts = {}) {
  const pending = pendingTokens.get(token);
  if (!pending) throw Object.assign(new Error('This sign-in link has expired. Start again from Fermata.'), { status: 400 });
  pendingTokens.delete(token);
  const r = await request('/oauth/access_token', { ...opts, method: 'POST', form: true,
    oauth: { params: { oauth_token: token, oauth_verifier: verifier }, tokenSecret: pending.secret } });
  if (!r || !r.oauth_token) throw new Error('Discogs did not return an access token');
  saveToken(db, { token: r.oauth_token, secret: r.oauth_token_secret });
  const me = await request('/oauth/identity', { ...opts, db, user: true });
  saveToken(db, { token: r.oauth_token, secret: r.oauth_token_secret, username: me.username });
  return me.username;
}

function account(db) {
  const t = loadToken(db);
  return t ? { username: t.username } : null;
}
function disconnect(db) { saveToken(db, null); }

async function collectionStatus(db, releaseId, opts = {}) {
  const acct = account(db);
  if (!acct) return null;
  const u = encodeURIComponent(acct.username);
  const col = await request(`/users/${u}/collection/releases/${Number(releaseId)}`, { ...opts, db, user: true });
  return { in_collection: !!(col && col.releases && col.releases.length) };
}

async function folders(db, opts = {}) {
  const acct = account(db);
  if (!acct) return [];
  const r = await request(`/users/${encodeURIComponent(acct.username)}/collection/folders`, { ...opts, db, user: true });
  return ((r && r.folders) || []).filter(f => f.id !== 0).map(f => ({ id: f.id, name: f.name, count: f.count }));
}

async function addToCollection(db, releaseId, folderId = 1, opts = {}) {
  const acct = account(db);
  return request(`/users/${encodeURIComponent(acct ? acct.username : '')}/collection/folders/${Number(folderId)}/releases/${Number(releaseId)}`,
    { ...opts, db, user: true, method: 'POST' });
}
async function addToWantlist(db, releaseId, opts = {}) {
  const acct = account(db);
  return request(`/users/${encodeURIComponent(acct ? acct.username : '')}/wants/${Number(releaseId)}`, { ...opts, db, user: true, method: 'PUT' });
}

module.exports = {
  request, appCredentials, search, versions, ownedVersions, findMaster, findRelease, release, versionSummary, searchResult, cleanArtist,
  startConnect, finishConnect, account, disconnect, collectionStatus, folders, addToCollection, addToWantlist,
  getSetting, setSetting, setCipher, loadToken, saveToken, FORMAT_FILTER,
};
