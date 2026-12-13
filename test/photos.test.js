'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');

// A real 1×1 JPEG.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
const dataUrl = (buf, type = 'image/jpeg') => `data:${type};base64,${buf.toString('base64')}`;

test('photos in a listen’s notes: add, show, delete, and go when the listen goes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photos-'));
  const db = openDb(':memory:');
  const ctx = { db, tracker: null, roon: null, dataDir: dir };
  const server = createServer(ctx).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const j = (p, method = 'GET', body) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) }));
  try {
    const id = insertListen(db, { album_id: upsertAlbum(db, { title: 'Blue Train', artist: 'John Coltrane' }), listened_at: '2026-12-12', source: 'manual', format: 'vinyl' });

    // Big enough to need more than the usual 100 kB JSON limit.
    const padded = Buffer.concat([JPEG, Buffer.alloc(300 * 1024)]);
    const a = await j(`/api/listens/${id}/photos`, 'POST', { image: dataUrl(padded), thumb: dataUrl(JPEG), width: 2048, height: 1536 });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.url, `/photos/${a.body.id}`);
    assert.equal(a.body.width, 2048);

    // Not a picture, whatever it says it is.
    const bad = await j(`/api/listens/${id}/photos`, 'POST', { image: dataUrl(Buffer.from('<svg onload=alert(1)>'), 'image/jpeg') });
    assert.equal(bad.status, 415);
    assert.equal((await j('/api/listens/9999/photos', 'POST', { image: dataUrl(JPEG) })).status, 404);

    const full = await fetch(base + a.body.url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'image/jpeg');
    assert.equal((await full.arrayBuffer()).byteLength, padded.length);
    assert.equal((await (await fetch(base + a.body.thumb_url)).arrayBuffer()).byteLength, JPEG.length);
    assert.equal(fs.readdirSync(path.join(dir, 'photos')).length, 2);

    // The diary lists which listens have photos.
    const listens = (await j('/api/listens')).body;
    assert.deepEqual(JSON.parse(listens[0].photo_ids), [a.body.id]);

    const b = await j(`/api/listens/${id}/photos`, 'POST', { image: dataUrl(JPEG) });
    assert.equal((await j(`/api/listens/${id}/photos`)).body.length, 2);
    assert.equal((await j(`/api/listens/${id}/photos/${b.body.id}`, 'DELETE')).status, 204);
    assert.equal((await j(`/api/listens/${id}/photos`)).body.length, 1);
    assert.equal(fs.readdirSync(path.join(dir, 'photos')).length, 2);

    // Deleting the listen deletes its photos and their files.
    assert.equal((await j(`/api/listens/${id}`, 'DELETE')).status, 204);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM listen_photos').get().n, 0);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'photos')), []);
    assert.equal((await fetch(base + a.body.url)).status, 404);
  } finally { server.closeAllConnections(); server.close(); db.close(); }
});
