'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const dg = require('../src/discogs');
// Real Discogs API responses (search, master versions).
const searchFixture = require('./fixtures/discogs-search.json');
const versionsFixture = require('./fixtures/discogs-master-versions.json');
const app = { key: 'k', secret: 's' };

function fakeFetch(routes, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    const hit = routes.find(([re]) => re.test(url));
    const [, status, body, headers = {}] = hit || [null, 404, ''];
    return { ok: status < 400, status, headers: { get: h => headers[h.toLowerCase()] ?? null },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
}

test('search turns Discogs results into albums', async () => {
  const calls = [];
  const fetchImpl = fakeFetch([[/type=master/, 200, { results: [] }], [/type=release/, 200, searchFixture]], calls);
  const r = await dg.search('ok computer', { app, fetchImpl });
  assert.ok(r.length > 0);
  assert.equal(r[0].artist, 'Radiohead');
  assert.equal(r[0].origin, 'discogs');
  assert.equal(r[0].discogs_master_id, 21491);
  assert.equal(calls[0].init.headers.Authorization, 'Discogs key=k, secret=s');
  assert.match(calls[0].init.headers['User-Agent'], /^Fermata\//);
});

test('pressings of a master, filtered by format, with a readable summary', async () => {
  const calls = [];
  const fetchImpl = fakeFetch([[/\/masters\/553\/versions/, 200, versionsFixture]], calls);
  const v = await dg.versions(553, { app, fetchImpl, format: 'vinyl' });
  assert.match(calls[0].url, /format=Vinyl/);
  assert.equal(v.versions[0].discogs_release_id, 13004973);
  assert.equal(v.versions[0].summary, '8-Track Cartridge, Album, Club Edition · Atlantic TP 16029 · US · 1981');
  assert.equal(v.versions[0].discogs_url, 'https://www.discogs.com/release/13004973');
});

test('artist name clean-up', () => {
  assert.equal(dg.cleanArtist('Nirvana (2)'), 'Nirvana');
  assert.equal(dg.cleanArtist('Prince*'), 'Prince');
});

test('connecting an account (OAuth 1.0a) and adding to the collection', async () => {
  const db = openDb(':memory:');
  const calls = [];
  const fetchImpl = fakeFetch([
    [/oauth\/request_token/, 200, 'oauth_token=rt&oauth_token_secret=rts&oauth_callback_confirmed=true'],
    [/oauth\/access_token/, 200, 'oauth_token=at&oauth_token_secret=ats'],
    [/oauth\/identity/, 200, { id: 1, username: 'kerem' }],
    [/collection\/folders\/1\/releases\/42/, 201, { instance_id: 7 }],
  ], calls);
  const url = await dg.startConnect(db, 'http://localhost:8080/discogs/callback', { app, fetchImpl });
  assert.equal(url, 'https://www.discogs.com/oauth/authorize?oauth_token=rt');
  assert.match(calls[0].init.headers.Authorization, /oauth_callback="http%3A%2F%2Flocalhost%3A8080%2Fdiscogs%2Fcallback"/);
  assert.match(calls[0].init.headers.Authorization, /oauth_signature="s%26"/);
  assert.equal(await dg.finishConnect(db, 'rt', 'ver', { app, fetchImpl }), 'kerem');
  assert.match(calls[1].init.headers.Authorization, /oauth_verifier="ver"/);
  assert.match(calls[1].init.headers.Authorization, /oauth_signature="s%26rts"/);
  assert.deepEqual(dg.account(db), { username: 'kerem' });
  await dg.addToCollection(db, 42, 1, { app, fetchImpl });
  const last = calls[calls.length - 1];
  assert.equal(last.init.method, 'POST');
  assert.match(last.url, /\/users\/kerem\/collection\/folders\/1\/releases\/42$/);
  assert.match(last.init.headers.Authorization, /oauth_token="at"/);
  assert.match(last.init.headers.Authorization, /oauth_signature="s%26ats"/);
  await assert.rejects(dg.finishConnect(db, 'rt', 'again', { app, fetchImpl }), /expired/);
  dg.disconnect(db);
  assert.equal(dg.account(db), null);
});

test('pressings show which ones are in the connected user\'s collection, with no extra requests', async () => {
  const db = openDb(':memory:');
  dg.setSetting(db, 'discogs_oauth', { token: 'at', secret: 'ats', username: 'kerem' });
  const body = JSON.parse(JSON.stringify(versionsFixture));
  body.versions[0].stats.user.in_collection = 1;
  body.versions[0].released = '0';
  const calls = [];
  const v = await dg.versions(553, { db, app, fetchImpl: fakeFetch([[/versions/, 200, body]], calls) });
  assert.equal(calls.length, 1);
  assert.match(calls[0].init.headers.Authorization, /oauth_token="at"/);
  assert.equal(v.versions[0].in_collection, true);
  assert.ok(!/ · 0$/.test(v.versions[0].summary), 'unknown year "0" is left out');
});

test('owned pressings of a master walk every page as the user', async () => {
  const db = openDb(':memory:');
  assert.equal(await dg.ownedVersions(db, 553, { app, fetchImpl: fakeFetch([]) }), null, 'not connected');
  dg.setSetting(db, 'discogs_oauth', { token: 'at', secret: 'ats', username: 'kerem' });
  const page = (n, mark) => {
    const b = JSON.parse(JSON.stringify(versionsFixture));
    b.pagination = { page: n, pages: 2, items: 2 * b.versions.length };
    mark(b.versions);
    return b;
  };
  const p1 = page(1, vs => { vs[1].stats.user.in_wantlist = 1; });
  const p2 = page(2, vs => { vs[0].id = 999; vs[0].stats.user.in_collection = 1; });
  const calls = [];
  const r = await dg.ownedVersions(db, 553, { app, fetchImpl: fakeFetch([[/page=1&/, 200, p1], [/page=2&/, 200, p2]], calls) });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /per_page=100/);
  assert.deepEqual(r.collection.map(v => v.discogs_release_id), [999]);
  assert.equal(r.wantlist.length, 1);
  assert.equal(r.complete, true);
});

test('app credentials are trimmed of stray spaces', () => {
  const k = process.env.DISCOGS_KEY, s = process.env.DISCOGS_SECRET;
  process.env.DISCOGS_KEY = ' abc123 '; process.env.DISCOGS_SECRET = 'def456\n';
  try {
    const c = require('../src/discogs').appCredentials();
    assert.deepEqual(c, { key: 'abc123', secret: 'def456' });
  } finally {
    if (k === undefined) delete process.env.DISCOGS_KEY; else process.env.DISCOGS_KEY = k;
    if (s === undefined) delete process.env.DISCOGS_SECRET; else process.env.DISCOGS_SECRET = s;
  }
});

test('the Discogs sign-in is stored encrypted when a cipher is available', () => {
  const db = openDb(':memory:');
  const rev = s => s.split('').reverse().join('');
  // A plain record from an older version is re-saved encrypted on first read.
  dg.setSetting(db, 'discogs_oauth', { token: 'at', secret: 'ats', username: 'kerem' });
  dg.setCipher({ available: () => true, encrypt: s => 'x' + rev(s), decrypt: s => rev(s.slice(1)) });
  try {
    assert.deepEqual(dg.loadToken(db), { token: 'at', secret: 'ats', username: 'kerem' });
    const raw = dg.getSetting(db, 'discogs_oauth');
    assert.ok(raw.enc && !JSON.stringify(raw).includes('"ats"'));
    assert.deepEqual(dg.loadToken(db), { token: 'at', secret: 'ats', username: 'kerem' });
    dg.saveToken(db, null);
    assert.equal(dg.loadToken(db), null);
  } finally { dg.setCipher(null); }
});
