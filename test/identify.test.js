'use strict';
// "Identify manually via Discogs": a pasted Discogs link stands in for
// automatic matching. Discogs is unreachable from CI, so its answers are
// fixtures (shaped like GET /releases/:id and /masters/:id).
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');
const { saveCredits } = require('../src/people');
const { parseLink, identifyAlbum, albumDiscogs, needsDiscogs, forgetIdentification } = require('../src/dgcredits');
const { albumInfo } = require('../src/mbinfo');
const release = require('./fixtures/discogs-release-speak-no-evil.json');

const json = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });
const notFound = { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
function discogsFake(urls = []) {
  return async url => {
    urls.push(url);
    if (url.endsWith('/masters/59587')) return json({ id: 59587, main_release: 1234567, year: 1966 });
    if (url.endsWith('/releases/1234567')) return json(release);
    if (url.endsWith('/releases/42')) return json({ ...release, id: 42, master_id: null, uri: 'https://www.discogs.com/release/42-Private-Press', title: 'Private Press', images: [] });
    return notFound;
  };
}
const withKey = fn => async () => {
  process.env.DISCOGS_KEY = 'k'; process.env.DISCOGS_SECRET = 's';
  try { await fn(); } finally { delete process.env.DISCOGS_KEY; delete process.env.DISCOGS_SECRET; }
};

test('reads the Discogs links people paste', () => {
  const cases = {
    'https://www.discogs.com/release/1234567-Wayne-Shorter-Speak-No-Evil': { type: 'release', id: 1234567 },
    'https://www.discogs.com/master/59587-Wayne-Shorter-Speak-No-Evil': { type: 'master', id: 59587 },
    'discogs.com/fr/release/1234567': { type: 'release', id: 1234567 },
    'https://www.discogs.com/sell/release/1234567?ev=rb': { type: 'release', id: 1234567 },
    'https://www.discogs.com/Wayne-Shorter-Speak-No-Evil/release/1234567': { type: 'release', id: 1234567 },
    'https://api.discogs.com/releases/1234567': { type: 'release', id: 1234567 },
    '  [m59587] ': { type: 'master', id: 59587 },
    'r1234567': { type: 'release', id: 1234567 },
    '1234567': { type: 'release', id: 1234567 },
  };
  for (const [s, want] of Object.entries(cases)) assert.deepEqual(parseLink(s), want, s);
  for (const s of ['', 'https://example.com/release/1', 'https://www.discogs.com/artist/22050-Wayne-Shorter', 'hello']) assert.equal(parseLink(s), null, s);
});

test('an identified album uses the pasted release instead of automatic matching', withKey(async () => {
  const db = openDb(':memory:');
  const id = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
  insertListen(db, { album_id: id, listened_at: '2026-12-01', source: 'manual', format: 'vinyl', status: 'accepted' });
  // MusicBrainz matched the wrong album earlier.
  saveCredits(db, id, { v: 2, release_id: 'wrong', artists: [], credits: [{ id: '11111111-0000-4000-8000-000000000001', name: 'Wrong Person', artist_name: 'Wrong Person', kind: 'performer', roles: ['kazoo'] }] });
  db.prepare("UPDATE albums SET genres = '[\"pop\"]', discogs_master_id = 99 WHERE id = ?").run(id);
  const urls = [];
  const fetchImpl = discogsFake(urls);

  const hit = await identifyAlbum(db, id, 'https://www.discogs.com/master/59587-Speak-No-Evil', { fetchImpl });
  assert.equal(hit.release_id, 1234567, "a master link means the master's main release");
  assert.equal(hit.master_id, 59587);
  const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
  assert.equal(a.discogs_identified, 1);
  assert.equal(a.discogs_release_id, 1234567);
  assert.equal(a.discogs_master_id, 59587);
  assert.equal(a.year, 1966);
  assert.deepEqual(JSON.parse(a.genres), ['hard bop', 'post bop', 'jazz']);
  assert.equal(a.artwork_url, 'https://i.discogs.com/front.jpg');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM album_credits WHERE album_id = ? AND source = 'musicbrainz'").get(id).n, 0, 'wrong MusicBrainz credits gone');
  assert.equal(needsDiscogs(db, id), false, 'credits filed from the pasted release');

  // MusicBrainz isn't asked any more, even by the background prefetcher.
  let mbAsked = false;
  assert.equal(await albumInfo(db, { id, artist: a.artist, title: a.title }, { fetchImpl: async () => { mbAsked = true; return json({}); } }), null);
  assert.equal(mbAsked, false);

  const d = await albumDiscogs(db, id, { fetchImpl });
  assert.equal(d.identified, true);
  assert.equal(d.release.release_id, 1234567);
  assert.equal(d.info.title, 'Speak No Evil');
  assert.equal(d.info.first_release_date, '1966');
  assert.ok(d.credits.some(c => c.name === 'Freddie Hubbard'));
  assert.ok(!d.credits.some(c => c.name === 'Wrong Person'));

  // A pressing picked on a later listen doesn't replace what was identified.
  insertListen(db, { album_id: id, listened_at: '2026-12-05', source: 'manual', format: 'vinyl', status: 'accepted', discogs_release_id: 7654321 });
  assert.equal(needsDiscogs(db, id), false);

  // Back to automatic matching.
  forgetIdentification(db, id);
  const b = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
  assert.equal(b.discogs_identified, 0);
  assert.equal(b.discogs_release_id, null);
  assert.equal(b.credits_from, null);
  assert.equal(needsDiscogs(db, id), true);
}));

test('the album page and Add a Listen identify albums through the API', withKey(async () => {
  const realFetch = global.fetch;
  const fake = discogsFake();
  global.fetch = (url, opts) => (String(url).startsWith('https://api.discogs.com') ? fake(String(url), opts) : realFetch(url, opts));
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const call = (method, p, body) => realFetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json() }));
  try {
    // Looking a link up first (Add a Listen).
    const look = await call('GET', '/api/discogs/lookup?link=' + encodeURIComponent('https://www.discogs.com/release/42-Private-Press'));
    assert.equal(look.status, 200);
    assert.equal(look.body.title, 'Private Press');
    assert.equal(look.body.master_id, null);
    assert.match(look.body.summary, /Blue Note BLP 4194/);
    assert.equal((await call('GET', '/api/discogs/lookup?link=https%3A%2F%2Fexample.com%2Fx')).status, 400);
    assert.equal((await call('GET', '/api/discogs/lookup?link=999')).status, 404);

    // Adding a listen of it makes an identified album.
    const l = await call('POST', '/api/manual-listens', { listened_at: '2026-12-01', format: 'vinyl',
      album: { title: look.body.title, artist: look.body.artist, year: look.body.year, discogs_identified: { release_id: 42, master_id: null, genres: look.body.genres } } });
    assert.equal(l.status, 201);
    const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(l.body.album_id);
    assert.equal(a.discogs_identified, 1);
    assert.equal(a.discogs_release_id, 42);
    const m = await call('GET', '/api/discogs/album/' + a.id);
    assert.equal(m.body.url, 'https://www.discogs.com/release/42', 'links to the release when it has no master');

    // The album page: identify another album, then undo.
    const other = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
    assert.equal((await call('POST', `/api/albums/${other}/identify`, { link: 'not a link' })).status, 400);
    const r = await call('POST', `/api/albums/${other}/identify`, { link: 'https://www.discogs.com/release/1234567' });
    assert.equal(r.status, 200);
    assert.equal(r.body.identified, true);
    assert.equal(r.body.info.title, 'Speak No Evil');
    const info = await call('GET', `/api/albums/${other}/info`);
    assert.equal(info.body.info, null, 'MusicBrainz left out');
    assert.equal((await call('DELETE', `/api/albums/${other}/identify`)).status, 200);
    assert.equal(db.prepare('SELECT discogs_identified FROM albums WHERE id = ?').get(other).discogs_identified, 0);
  } finally { global.fetch = realFetch; server.closeAllConnections(); server.close(); db.close(); }
}));
