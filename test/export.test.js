'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { createServer } = require('../src/server');
const { csvCell, fileName } = require('../src/export');

async function withServer(fn, roon = null) {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://localhost:${server.address().port}`;
  try { await fn({ db, base }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}
const add = (db, title, artist, at, extra = {}, album = {}) =>
  insertListen(db, { album_id: upsertAlbum(db, { title, artist, ...album }), listened_at: at, source: 'manual', format: 'vinyl', ...extra });

// A local-time timestamp at noon, so the calendar day is the same in any time zone.
const noon = day => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, 12, 30).toISOString(); };

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r') { /* CRLF */ }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

test('CSV export covers the chosen days, oldest first, with tricky text quoted', () => withServer(async ({ db, base }) => {
  add(db, 'Before', 'X', '2026-10-31');
  add(db, 'Kind of Blue', 'Miles Davis', noon('2026-11-01'), { notes: 'Side B, "So What" again\nthen bed' });
  add(db, 'Blue Train', 'John Coltrane', '2026-11-30', { format: 'cd', service: 'Shop, Berlin' });
  add(db, 'After', 'X', '2026-12-01');
  const pend = add(db, 'Pending', 'X', '2026-11-15', { source: 'roon', format: 'roon' });
  db.prepare("UPDATE listens SET status = 'pending' WHERE id = ?").run(pend);

  const r = await fetch(`${base}/api/export/listens.csv?from=2026-11-01&to=2026-11-30`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="?fermata-listens-2026-11-01-to-2026-11-30\.csv/);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'starts with a byte order mark for Excel');
  const rows = parseCsv(bytes.toString('utf8'));
  assert.deepEqual(rows.map(x => x.album), ['Kind of Blue', 'Blue Train']);
  assert.equal(rows[0].date, '2026-11-01');
  assert.equal(rows[0].time, '12:30');
  assert.equal(rows[0].notes, 'Side B, "So What" again\nthen bed');
  assert.equal(rows[1].time, '', 'date-only listens have no time');
  assert.equal(rows[1].service, 'Shop, Berlin');
  assert.equal(rows[1].format, 'cd');
}));

test('format, genre and source filters; reversed dates are swapped', () => withServer(async ({ db, base }) => {
  const a = upsertAlbum(db, { title: 'Moanin', artist: 'Art Blakey' });
  db.prepare(`UPDATE albums SET genres = '["hard bop","jazz"]' WHERE id = ?`).run(a);
  insertListen(db, { album_id: a, listened_at: '2026-05-01', source: 'manual', format: 'cd' });
  add(db, 'Other', 'Y', '2026-05-02');
  insertListen(db, { album_id: upsertAlbum(db, { title: 'R', artist: 'Z' }), listened_at: noon('2026-05-03'), source: 'roon', format: 'roon', status: 'accepted', zone_name: 'Study', played_seconds: 2400, tracks_played: 7 });
  const csv = async q => parseCsv(await (await fetch(`${base}/api/export/listens.csv?${q}`)).text());
  assert.deepEqual((await csv('genre=Hard%20Bop')).map(x => x.album), ['Moanin']);
  assert.deepEqual((await csv('format=vinyl')).map(x => x.album), ['Other']);
  const roon = await csv('source=roon&from=2026-12-31&to=2026-01-01');
  assert.deepEqual(roon.map(x => [x.album, x.zone, x.minutes_played, x.tracks_played]), [['R', 'Study', '40', '7']]);
  assert.equal((await csv('genre=hard%20bop')).at(0).genres, 'hard bop; jazz');
}));

test('JSON export has albums, listens and the tracks Roon heard', () => withServer(async ({ db, base }) => {
  const a = upsertAlbum(db, { title: 'R', artist: 'Z', year: 1999 });
  const id = insertListen(db, { album_id: a, listened_at: noon('2026-05-03'), source: 'roon', format: 'roon', status: 'accepted' });
  db.prepare("INSERT INTO track_plays (zone_id, track, played_seconds, started_at, listen_id) VALUES ('z', 'Song', 200, ?, ?)").run(noon('2026-05-03'), id);
  add(db, 'M', 'Q', '2026-05-04');
  const r = await fetch(`${base}/api/export/listens.json`);
  assert.match(r.headers.get('content-disposition'), /fermata-listens-all-\d{4}-\d{2}-\d{2}\.json/);
  const j = await r.json();
  assert.equal(j.app, 'fermata');
  assert.deepEqual(j.counts, { listens: 2, albums: 2 });
  assert.equal(j.albums.find(x => x.id === a).year, 1999);
  assert.equal(j.albums[0].match_key, undefined);
  assert.deepEqual(j.listens[0].tracks.map(t => t.track), ['Song']);
  assert.equal(j.listens[0].date, '2026-05-03');
  assert.deepEqual(j.listens[1].tracks, []);
}));

test('summary lists each album once, in the chosen order', () => withServer(async ({ db, base }) => {
  add(db, 'B', 'Beta', '2026-03-01');
  add(db, 'A', 'Alpha', '2026-03-02');
  add(db, 'A', 'Alpha', '2026-03-05');
  add(db, 'Old', 'Gamma', '2025-01-01');
  const s = await (await fetch(`${base}/api/export/summary?from=2026-01-01&to=2026-12-31`)).json();
  assert.equal(s.listens, 3);
  assert.deepEqual(s.albums.map(x => [x.title, x.plays]), [['B', 1], ['A', 2]]);
  const byPlays = await (await fetch(`${base}/api/export/summary?from=2026-01-01&order=plays`)).json();
  assert.deepEqual(byPlays.albums.map(x => x.title), ['A', 'B']);
}));

test('covers are served from this server (Roon art via the Core)', () => {
  const roon = { getImage: async (key, opts) => ({ contentType: 'image/jpeg', body: Buffer.from(`img:${key}:${opts.width}`) }) };
  return withServer(async ({ db, base }) => {
    const a = upsertAlbum(db, { title: 'R', artist: 'Z', roon_key: 'k', artwork_url: '/art/abc%2F1' });
    const none = upsertAlbum(db, { title: 'N', artist: 'Z' });
    const r = await fetch(`${base}/api/export/cover/${a}?size=500`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'img:abc/1:500');
    assert.equal((await fetch(`${base}/api/export/cover/${none}`)).status, 404);
    assert.equal((await fetch(`${base}/api/export/cover/99999`)).status, 404);
  }, roon);
});

test('CSV cells and file names', () => {
  assert.equal(csvCell(null), '');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(fileName('listens', { from: '2026-01-01', to: '2026-01-31', genre: 'hard bop' }, 'csv'), 'fermata-listens-2026-01-01-to-2026-01-31-hard-bop.csv');
});
