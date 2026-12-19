'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen, listListens } = require('../src/db');
const { createServer } = require('../src/server');
const { createPressingCovers } = require('../src/pressingart');

const US = 'https://i.discogs.com/us-lp.jpg';
const setup = () => {
  const db = openDb(':memory:');
  const album = upsertAlbum(db, { title: 'Are You Glad to Be in America?', artist: 'James Blood Ulmer', artwork_url: 'https://coverartarchive.org/release-group/x/front-250' });
  const add = extra => insertListen(db, { album_id: album, listened_at: '2026-12-19', source: 'manual', format: 'vinyl', status: 'accepted', ...extra });
  return { db, album, add };
};

test("a listen with a pressing shows that pressing's cover; others keep the album's", async () => {
  const { db, add } = setup();
  const us = add({ discogs_release_id: 111, edition: 'Vinyl, LP · Artists House · US · 1981' });
  const plain = add({});
  const asked = [];
  const covers = createPressingCovers({ db, lookup: async (_db, id) => { asked.push(id); return US; } });
  await covers.fill();
  assert.deepEqual(asked, [111]);
  const rows = Object.fromEntries(listListens(db, {}).map(l => [l.id, l]));
  assert.equal(rows[us].artwork_url, US);
  assert.match(rows[us].album_artwork_url, /coverartarchive/);
  assert.match(rows[plain].artwork_url, /coverartarchive/);
  await covers.fill();
  assert.deepEqual(asked, [111], 'looked up once');
});

test('a pressing with no image on Discogs falls back to the album cover, and failures retry later', async () => {
  const { db, add } = setup();
  const id = add({ discogs_release_id: 222 });
  let fail = true;
  const covers = createPressingCovers({ db, retryMinutes: 0.0001, lookup: async () => { if (fail) throw new Error('timeout'); return null; } });
  await covers.fill();
  assert.equal(db.prepare('SELECT pressing_artwork_url FROM listens WHERE id = ?').get(id).pressing_artwork_url, null, 'not marked after a failure');
  fail = false;
  await new Promise(r => setTimeout(r, 50));
  await covers.fill();
  assert.equal(db.prepare('SELECT pressing_artwork_url FROM listens WHERE id = ?').get(id).pressing_artwork_url, '');
  assert.match(listListens(db, {})[0].artwork_url, /coverartarchive/);
});

test('picking another pressing on the listen page looks its cover up again', async () => {
  const { db, add } = setup();
  const id = add({ discogs_release_id: 111 });
  db.prepare('UPDATE listens SET pressing_artwork_url = ? WHERE id = ?').run(US, id);
  let filled = 0;
  const server = createServer({ db, tracker: null, roon: null, pressingCovers: { fill: () => { filled++; } } }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const patch = body => fetch(`${base}/api/listens/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    await patch({ notes: 'great' });
    assert.equal(db.prepare('SELECT pressing_artwork_url FROM listens WHERE id = ?').get(id).pressing_artwork_url, US, 'other edits keep it');
    await patch({ discogs_release_id: 333, edition: 'Vinyl, LP · Rough Trade · DE · 1980' });
    assert.equal(db.prepare('SELECT pressing_artwork_url FROM listens WHERE id = ?').get(id).pressing_artwork_url, null);
    assert.ok(filled >= 1);
    const one = await fetch(`${base}/api/listens/${id}`).then(r => r.json());
    assert.match(one.artwork_url, /coverartarchive/, 'album cover until the new one is found');
  } finally { server.closeAllConnections(); server.close(); db.close(); }
});
