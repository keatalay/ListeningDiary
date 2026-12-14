'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');
const { createOutbox, createOfflineServer, syncOutbox, refreshCache } = require('../src/outbox');

const NOW = new Date('2026-12-13T15:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fermata-outbox-'));
const j = (url, method = 'GET', body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) }));

async function diary(fn) {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  try { await fn({ db, base: `http://localhost:${server.address().port}` }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}

async function offlineServer(dir, opts = {}) {
  const outbox = createOutbox(path.join(dir, 'outbox.json'));
  const srv = createOfflineServer({ outbox, cacheFile: path.join(dir, 'cache.json'), now: () => NOW,
    state: () => ({ diary: 'Mac mini', reachable: false }),
    search: { discogs: null, musicbrainz: async () => [{ title: 'Blue Train', artist: 'John Coltrane', year: 1957, musicbrainz_release_group_id: 'mb-bt' }] }, ...opts });
  const { server, url } = await srv.listen(0);
  return { outbox, url, close: () => { server.closeAllConnections(); server.close(); } };
}

test('the offline Add a Listen saves to the outbox, searches the kept albums, and syncs once', async () => {
  const dir = tmp();
  await diary(async ({ db, base }) => {
    const kob = upsertAlbum(db, { title: 'Kind of Blue', artist: 'Miles Davis', year: 1959 });
    insertListen(db, { album_id: kob, listened_at: '2026-12-01', source: 'manual', format: 'vinyl' });
    // While connected: keep a copy of the diary's albums.
    assert.equal(await refreshCache(path.join(dir, 'cache.json'), { baseUrl: base }), 1);

    const off = await offlineServer(dir);
    try {
      const st = await j(off.url + '/api/status');
      assert.equal(st.body.offline.diary, 'Mac mini');
      assert.equal(st.body.offline.queued, 0);

      const sr = await j(off.url + '/api/albums/search?q=miles%20blue');
      assert.deepEqual(sr.body.results.map(r => [r.origin, r.title]), [['library', 'Kind of Blue'], ['musicbrainz', 'Blue Train']]);
      assert.equal(sr.body.results[0].id, kob);

      // A library album by id, and an album found online.
      const a = await j(off.url + '/api/manual-listens', 'POST', { album: { id: kob }, format: 'cd' });
      assert.equal(a.status, 201);
      assert.equal(a.body.queued, true);
      assert.equal(a.body.album_title, 'Kind of Blue');
      assert.equal(a.body.listened_at, '2026-12-13', 'today is the day it was added, not the day it syncs');
      const b = await j(off.url + '/api/manual-listens', 'POST', { album: { title: 'Blue Train', artist: 'John Coltrane', year: 1957, musicbrainz_release_group_id: 'mb-bt' }, listened_at: '2026-12-12T20:00:00Z', format: 'vinyl', notes: 'at a friend’s' });
      assert.equal(b.status, 201);
      assert.equal((await j(off.url + '/api/manual-listens', 'POST', { album: { id: 999 }, format: 'cd' })).status, 400);
      assert.equal((await j(off.url + '/api/manual-listens', 'POST', { album: { id: kob }, format: 'laserdisc' })).status, 400);
      const c = await j(off.url + '/api/manual-listens', 'POST', { album: { title: 'Oops', artist: 'Nobody' }, format: 'cd' });
      assert.equal((await j(off.url + '/api/manual-listens/' + c.body.id, 'DELETE')).status, 204);

      const recent = await j(off.url + '/api/manual-listens/recent');
      assert.deepEqual(recent.body.map(r => r.album_title), ['Blue Train', 'Kind of Blue']);
      // Pages that need the diary send you to Add a Listen; its APIs say why they can't.
      assert.equal((await fetch(off.url + '/albums', { redirect: 'manual' })).headers.get('location'), '/add');
      assert.equal((await j(off.url + '/api/stats')).status, 503);
      assert.equal((await fetch(off.url + '/add')).status, 200);

      // Back home: send them.
      const r = await syncOutbox(off.outbox, { baseUrl: base });
      assert.deepEqual(r, { sent: 2, failed: 0, stopped: null });
      assert.equal(off.outbox.count(), 0);
      const rows = db.prepare("SELECT l.*, a.title FROM listens l JOIN albums a ON a.id = l.album_id WHERE l.client_id IS NOT NULL ORDER BY l.id").all();
      assert.deepEqual(rows.map(x => [x.title, x.format, x.listened_at, x.source, x.status]), [
        ['Kind of Blue', 'cd', '2026-12-13', 'manual', 'accepted'],
        ['Blue Train', 'vinyl', '2026-12-12T20:00:00.000Z', 'manual', 'accepted'],
      ]);
      assert.equal(rows[1].notes, 'at a friend’s');
    } finally { off.close(); }
  });
});

test('a listen sent twice is added once; a removed album is added again by name', async () => {
  await diary(async ({ db, base }) => {
    const body = { album: { title: 'Ascension', artist: 'John Coltrane' }, listened_at: '2026-12-10', format: 'vinyl', client_id: 'ob-1' };
    const first = await j(base + '/api/manual-listens', 'POST', body);
    const again = await j(base + '/api/manual-listens', 'POST', body);
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, first.body.id);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM listens').get().n, 1);

    const dir = tmp();
    const outbox = createOutbox(path.join(dir, 'outbox.json'));
    outbox.add({ album: { id: 4242 }, listened_at: '2026-12-11', format: 'cd' }, { title: 'Giant Steps', artist: 'John Coltrane', year: 1960 });
    outbox.add({ album: { title: 'Bad' }, listened_at: '2026-12-11', format: 'cd' }, { title: 'Bad', artist: '' });
    const r = await syncOutbox(outbox, { baseUrl: base });
    assert.deepEqual(r, { sent: 1, failed: 1, stopped: null });
    assert.equal(db.prepare("SELECT COUNT(*) n FROM albums WHERE title = 'Giant Steps'").get().n, 1);
    // The refused one stays, with the reason, and isn't retried.
    assert.match(outbox.list()[0].error, /title and an artist/);
    assert.deepEqual(await syncOutbox(outbox, { baseUrl: base }), { sent: 0, failed: 1, stopped: null });
  });
});

test('sync stops while the diary Mac is out of reach and keeps the listens', async () => {
  const outbox = createOutbox(path.join(tmp(), 'outbox.json'));
  outbox.add({ album: { title: 'A', artist: 'B' }, listened_at: '2026-12-11', format: 'cd' }, { title: 'A', artist: 'B' });
  const r = await syncOutbox(outbox, { baseUrl: 'http://127.0.0.1:9', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(r, { sent: 0, failed: 0, stopped: 'unreachable' });
  const unpaired = await syncOutbox(outbox, { baseUrl: 'x', fetchImpl: async () => new Response('{}', { status: 401 }) });
  assert.equal(unpaired.stopped, 'unpaired');
  assert.equal(outbox.count(), 1);
});

test('home screen icon and manifest are served without pairing', async () => {
  await diary(async ({ base }) => {
    // Pretend to be another device: pairing is on, and this isn't localhost.
    const port = new URL(base).port;
    const fromPhone = p => new Promise((resolve, reject) => {
      require('http').get({ host: '127.0.0.1', port, path: p, headers: { Host: 'mac-mini.local:' + port } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: { get: k => res.headers[k] }, json: async () => JSON.parse(Buffer.concat(chunks)) }));
      }).on('error', reject);
    });
    assert.equal((await fromPhone('/albums')).status, 302, 'pages still need pairing');
    const m = await fromPhone('/manifest.webmanifest');
    assert.equal(m.status, 200);
    const manifest = await m.json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    for (const p of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', ...manifest.icons.map(i => i.src)]) {
      const r = await fromPhone(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('content-type'), 'image/png', p);
    }
  });
});

test('phones: HTTPS certificate, setup profile and service worker', async () => {
  const tls = require('../src/tls');
  const dir = tmp();
  const names = { names: ['diary.local', 'diary', 'localhost'], ips: ['127.0.0.1', '192.168.50.130'], primary: 'diary.local' };
  const c = tls.ensureCerts(dir, { names });
  const d = tls.describe(c.cert);
  assert.deepEqual(d.names, names.names);
  assert.deepEqual(d.ips, names.ips);
  assert.ok(d.validTo - Date.now() < 825 * 24 * 3600e3, 'Apple accepts at most 825 days');
  const crypto = require('crypto');
  assert.ok(new crypto.X509Certificate(c.cert).verify(new crypto.X509Certificate(c.caCert).publicKey));
  // Reused while it fits; made again (same authority) when the address changes.
  assert.equal(tls.ensureCerts(dir, { names }).cert, c.cert);
  const moved = tls.ensureCerts(dir, { names: { ...names, ips: ['127.0.0.1', '192.168.50.131'] } });
  assert.notEqual(moved.cert, c.cert);
  assert.equal(moved.caCert, c.caCert);
  const profile = tls.mobileconfig(c);
  assert.match(profile, /<string>com\.apple\.security\.root<\/string>/);
  assert.ok(profile.includes(Buffer.from(c.caDer).toString('base64').slice(0, 64)));

  await diary(async ({ base }) => {
    const sw = await fetch(base + '/sw.js');
    assert.equal(sw.status, 200);
    assert.match(await sw.text(), new RegExp(`fermata-shell-' \\+ VERSION|const VERSION = '${require('../package.json').version.replace(/\./g, '\\.')}'`));
    // Without HTTPS running (tests), the phone page says so rather than failing.
    assert.deepEqual((await j(base + '/api/phone')).body, { secure: false, https: null, setup_url: null, tailscale: { url: null, here: false } });
    assert.equal((await fetch(base + '/fermata.mobileconfig')).status, 404);
  });
});
