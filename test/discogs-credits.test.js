'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb, upsertAlbum, insertListen } = require('../src/db');
const { saveCredits, saveDiscogsCredits, discogsOnlyCredits, otherAlbumCounts, personDetail } = require('../src/people');
const { releaseCredits, mergeCredits, readRole, splitRoles, discogsCredits, needsDiscogs, releaseInfo, albumDiscogs } = require('../src/dgcredits');
const { albumInfo } = require('../src/mbinfo');
// Shaped like Discogs' GET /releases/:id (hand-made; the API is unreachable from CI).
const release = require('./fixtures/discogs-release-speak-no-evil.json');

const RON = '9d8ab5bb-9a8e-4e6d-8b0d-4b57a4b1a5a1';
const FREDDIE = '11111111-0000-4000-8000-000000000006';
const listen = (db, albumId, extra = {}) =>
  insertListen(db, { album_id: albumId, listened_at: '2026-12-01', source: 'manual', format: 'vinyl', status: 'accepted', ...extra });
const mbInfo = (relId, credits) => ({ v: 2, release_id: relId, artists: [], credits });

test('reads Discogs roles: splits lists, keeps details, sorts into kinds', () => {
  assert.deepEqual(splitRoles('Design [Cover, Back], Photography By'), ['Design [Cover, Back]', 'Photography By']);
  assert.deepEqual(readRole('Bass [Acoustic]'), { role: 'bass (acoustic)', kind: 'performer' });
  assert.deepEqual(readRole('Written-By'), { role: 'written by', kind: 'writing' });
  assert.equal(readRole('Recorded By [Recording Engineer]').kind, 'production');
  assert.equal(readRole('Tenor Saxophone').kind, 'performer');
  const rows = releaseCredits(release);
  const wayne = rows.filter(r => r.discogs_id === 22050);
  assert.deepEqual(wayne.map(r => r.kind).sort(), ['artist', 'performer', 'writing']);
  assert.deepEqual(wayne.find(r => r.kind === 'writing').roles, ['written by', 'arranged by'], 'track credits count too');
  assert.equal(rows.find(r => r.name === 'Leonard Feather').credited_as, 'L. Feather');
  assert.equal(rows.find(r => r.discogs_id === 999).name, 'John Smith');
  assert.equal(rows.find(r => r.discogs_id === 999).ambiguous, true);
});

test('joins Discogs people to MusicBrainz people and links them across albums', () => {
  const db = openDb(':memory:');
  const sne = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
  const hub = upsertAlbum(db, { title: 'Hub-Tones', artist: 'Freddie Hubbard' });
  const mv = upsertAlbum(db, { title: 'Maiden Voyage', artist: 'Herbie Hancock' });
  for (const a of [sne, hub, mv]) listen(db, a);
  // MusicBrainz only knows Ron Carter on Speak No Evil.
  saveCredits(db, sne, mbInfo('r-sne', [{ id: RON, name: 'Ron Carter', artist_name: 'Ron Carter', kind: 'performer', roles: ['double bass'] }]));
  saveDiscogsCredits(db, sne, releaseCredits(release), '1234567:1');

  const ron = db.prepare("SELECT * FROM people WHERE name = 'Ron Carter'").all();
  assert.equal(ron.length, 1, 'one Ron Carter');
  assert.equal(ron[0].mbid, RON);
  assert.equal(ron[0].discogs_id, 26476);
  const extra = discogsOnlyCredits(db, sne);
  assert.ok(!extra.some(c => c.name === 'Ron Carter'), 'already credited by MusicBrainz');
  assert.ok(extra.some(c => c.name === 'Freddie Hubbard' && c.kind === 'performer' && c.roles[0] === 'trumpet'));
  assert.ok(extra.some(c => c.name === 'Rudy Van Gelder' && c.kind === 'production'));

  // Freddie on another album, from Discogs alone: one person, two albums.
  saveDiscogsCredits(db, hub, [{ discogs_id: 30626, name: 'Freddie Hubbard', kind: 'artist', roles: [] },
    { discogs_id: 30626, name: 'Freddie Hubbard', kind: 'performer', roles: ['trumpet'] }], '555:1');
  const f = personDetail(db, 'discogs-30626');
  assert.deepEqual(f.albums.map(a => a.title).sort(), ['Hub-Tones', 'Speak No Evil']);
  assert.equal(f.person.discogs_url, 'https://www.discogs.com/artist/30626');
  assert.equal(discogsOnlyCredits(db, sne).find(c => c.name === 'Freddie Hubbard').others, 1);

  // MusicBrainz later credits Freddie on Maiden Voyage: the only Freddie Hubbard
  // known, so he becomes the same person, now reachable by his MusicBrainz id.
  saveCredits(db, mv, mbInfo('r-mv', [{ id: FREDDIE, name: 'Freddie Hubbard', artist_name: 'Freddie Hubbard', kind: 'performer', roles: ['trumpet'] }]));
  assert.equal(personDetail(db, FREDDIE).albums.length, 3);
  assert.deepEqual(otherAlbumCounts(db, [FREDDIE], { excludeAlbumId: mv }), { [FREDDIE]: 2 });
  assert.equal(personDetail(db, 'discogs-30626').person.key, FREDDIE);
  // Roles from both sources, without case duplicates.
  assert.deepEqual(personDetail(db, FREDDIE).albums.find(a => a.title === 'Speak No Evil').roles, ['trumpet']);
});

test('names Discogs marks as shared never join other people by name alone', () => {
  const db = openDb(':memory:');
  const a = upsertAlbum(db, { title: 'A', artist: 'X' }), b = upsertAlbum(db, { title: 'B', artist: 'Y' });
  saveCredits(db, a, mbInfo('r-a', [{ id: RON, name: 'John Smith', artist_name: 'John Smith', kind: 'production', roles: ['engineer'] }]));
  saveDiscogsCredits(db, b, [{ discogs_id: 999, name: 'John Smith', kind: 'production', roles: ['lacquer cut by'], ambiguous: true }], '1:1');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM people WHERE name = 'John Smith'").get().n, 2);
});

test('looks up the main release of the album on Discogs, or the pressing picked for a listen', async () => {
  process.env.DISCOGS_KEY = 'k'; process.env.DISCOGS_SECRET = 's';
  try {
    const db = openDb(':memory:');
    const id = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
    db.prepare('UPDATE albums SET discogs_master_id = 59587 WHERE id = ?').run(id);
    listen(db, id);
    const urls = [];
    const json = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
    const fetchImpl = async url => {
      urls.push(url);
      if (url.endsWith('/masters/59587')) return json({ id: 59587, main_release: 1234567 });
      if (url.endsWith('/releases/1234567')) return json(release);
      if (url.endsWith('/releases/7654321')) return json({ ...release, id: 7654321, extraartists: [release.extraartists[0]] });
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    };
    assert.equal(needsDiscogs(db, id), true);
    const r = await discogsCredits(db, id, { fetchImpl });
    assert.equal(r.release_id, 1234567);
    assert.equal(needsDiscogs(db, id), false);
    assert.ok(discogsOnlyCredits(db, id).length >= 8);
    await discogsCredits(db, id, { fetchImpl });
    assert.equal(urls.length, 2, 'served from the cache');
    // Picking a pressing on a listen files that pressing's credits, with the
    // master's main release filling in what the pressing doesn't list.
    listen(db, id, { listened_at: '2026-12-05', discogs_release_id: 7654321 });
    assert.equal(needsDiscogs(db, id), true);
    const p = await discogsCredits(db, id, { fetchImpl });
    assert.equal(p.release_id, 7654321);
    assert.equal(p.main_release_id, 1234567);
    assert.equal(needsDiscogs(db, id), false);
    const credits = discogsOnlyCredits(db, id);
    assert.deepEqual(credits.filter(c => c.kind === 'performer').map(c => c.name).sort(),
      ['Elvin Jones', 'Freddie Hubbard', 'Herbie Hancock', 'Ron Carter', 'Wayne Shorter']);
    assert.ok(credits.some(c => c.name === 'Rudy Van Gelder' && c.kind === 'production'), 'recording credits carry over');
    assert.ok(!credits.some(c => c.roles.includes('lacquer cut by')), 'the main release’s lacquer cut isn’t this pressing’s');
  } finally { delete process.env.DISCOGS_KEY; delete process.env.DISCOGS_SECRET; }
});

test('a pressing keeps its own credits when merged with the main release', () => {
  const pressing = [
    { discogs_id: 1, name: 'Ron Carter', kind: 'performer', roles: ['bass (acoustic)'] },
    { discogs_id: 2, name: 'Kevin Gray', kind: 'production', roles: ['remastered by', 'lacquer cut by'] },
  ];
  const main = [
    { discogs_id: 1, name: 'Ron Carter', kind: 'performer', roles: ['bass'] },
    { discogs_id: 3, name: 'Rudy Van Gelder', kind: 'production', roles: ['recorded by', 'mastered by'] },
    { discogs_id: 4, name: 'Someone', kind: 'production', roles: ['lacquer cut by'] },
    { discogs_id: 5, name: 'Wayne Shorter', kind: 'artist', roles: [] },
  ];
  const rows = mergeCredits(pressing, main);
  assert.deepEqual(rows.find(r => r.discogs_id === 1).roles, ['bass (acoustic)', 'bass']);
  assert.deepEqual(rows.find(r => r.discogs_id === 2).roles, ['remastered by', 'lacquer cut by'], 'the pressing’s own roles stay');
  assert.deepEqual(rows.find(r => r.discogs_id === 3).roles, ['recorded by']);
  assert.ok(!rows.some(r => r.discogs_id === 4));
  assert.ok(rows.some(r => r.discogs_id === 5 && r.kind === 'artist'));
  assert.deepEqual(pressing[0].roles, ['bass (acoustic)'], 'inputs untouched');
});

test('a Discogs release reads as an album summary', () => {
  const info = releaseInfo(release, { year: 1966 });
  assert.equal(info.source, 'discogs');
  assert.equal(info.artist, 'Wayne Shorter');
  assert.equal(info.first_release_date, '1966');
  assert.equal(info.release_date, '1966-12');
  assert.equal(info.type, 'Vinyl, LP, Album, Mono');
  assert.deepEqual(info.labels, [{ name: 'Blue Note', catalog_number: 'BLP 4194' }]);
  assert.deepEqual(info.genres, ['hard bop', 'post bop', 'jazz']);
  assert.equal(info.cover_url, 'https://i.discogs.com/front.jpg');
  assert.deepEqual(info.media[0].tracks.map(t => [t.number, t.title, t.length_ms]), [['A1', 'Witch Hunt', 487000], ['A2', 'Fee-Fi-Fo-Fum', 351000]]);
  assert.deepEqual(info.media[0].tracks[1].credits, [{ key: 'discogs-22050', name: 'Wayne Shorter', kind: 'writing', roles: ['arranged by'] }]);
});

test('albums with no master or MusicBrainz entry fall back to a single Discogs release', async () => {
  process.env.DISCOGS_KEY = 'k'; process.env.DISCOGS_SECRET = 's';
  try {
    const db = openDb(':memory:');
    const id = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
    listen(db, id);
    // MusicBrainz knows nothing about it.
    const mbNone = async url => ({ ok: true, status: 200, json: async () => ({ 'release-groups': [] }) });
    assert.equal(await albumInfo(db, { id, artist: 'Wayne Shorter', title: 'Speak No Evil' }, { fetchImpl: mbNone }), null);
    const json = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
    const fetchImpl = async url => {
      if (url.includes('type=master')) return json({ results: [] });
      if (url.includes('type=release')) return json({ results: [{ id: 1234567, type: 'release', title: 'Wayne Shorter - Speak No Evil', uri: '/release/1234567' }] });
      if (url.endsWith('/releases/1234567')) return json(release);
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    };
    const d = await albumDiscogs(db, id, { fetchImpl });
    assert.equal(d.release.release_id, 1234567);
    assert.equal(d.info.title, 'Speak No Evil');
    assert.equal(d.info.media[0].tracks.length, 2);
    assert.ok(d.credits.some(c => c.name === 'Ron Carter'), 'all Discogs personnel, since MusicBrainz has none');
    const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
    assert.equal(a.discogs_master_id, 0);
    assert.equal(a.discogs_release_id, 1234567);
    assert.deepEqual(JSON.parse(a.genres), ['hard bop', 'post bop', 'jazz'], 'genres from Discogs');
    assert.equal(a.year, 1966);
    // Served from what's filed afterwards, without asking Discogs again.
    const again = await albumDiscogs(db, id, { fetchImpl: async () => { throw new Error('offline'); } });
    assert.equal(again.info.title, 'Speak No Evil');
    // A later MusicBrainz find with no genres doesn't wipe Discogs' genres.
    const { saveCredits } = require('../src/people');
    db.prepare("INSERT INTO mb_cache (key, data) VALUES ('rg:x', ?)").run(JSON.stringify({ v: 2, release_id: 'r', release_group_id: 'x', genres: [], credits: [], artists: [], media: [] }));
    db.prepare("UPDATE albums SET musicbrainz_release_group_id = 'x' WHERE id = ?").run(id);
    await albumInfo(db, { id, artist: 'Wayne Shorter', title: 'Speak No Evil', mbid: 'x' }, { cacheOnly: true });
    assert.equal(JSON.parse(db.prepare('SELECT genres FROM albums WHERE id = ?').get(id).genres).length, 3);
  } finally { delete process.env.DISCOGS_KEY; delete process.env.DISCOGS_SECRET; }
});

test('personnel come from another pressing when the main release lists only the artist', async () => {
  process.env.DISCOGS_KEY = 'k'; process.env.DISCOGS_SECRET = 's';
  try {
    const db = openDb(':memory:');
    const id = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
    db.prepare('UPDATE albums SET discogs_master_id = 59587 WHERE id = ?').run(id);
    listen(db, id);
    const json = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
    const bare = { ...release, extraartists: [], tracklist: release.tracklist.map(t => ({ ...t, extraartists: [] })) };
    const urls = [];
    const fetchImpl = async url => {
      urls.push(url);
      if (url.endsWith('/masters/59587')) return json({ id: 59587, main_release: 1 });
      if (url.includes('/masters/59587/versions')) return json({ versions: [{ id: 1 }, { id: 2 }, { id: 3 }], pagination: { page: 1, pages: 1, items: 3 } });
      if (url.endsWith('/releases/1')) return json({ ...bare, id: 1, master_id: 59587 });
      if (url.endsWith('/releases/2')) return json({ ...bare, id: 2, master_id: 59587 });
      if (url.endsWith('/releases/3')) return json({ ...release, id: 3, master_id: 59587 });
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    };
    const r = await discogsCredits(db, id, { fetchImpl });
    assert.equal(r.release_id, 1);
    assert.equal(r.credits_release_id, 3);
    const credits = discogsOnlyCredits(db, id);
    assert.ok(credits.some(c => c.name === 'Ron Carter' && c.kind === 'performer'));
    assert.ok(!credits.some(c => c.roles.includes('lacquer cut by')), 'another pressing’s lacquer cut isn’t this one’s');
    assert.equal(needsDiscogs(db, id), false);
  } finally { delete process.env.DISCOGS_KEY; delete process.env.DISCOGS_SECRET; }
});

test('albums Discogs had nothing for under an older lookup are looked up again', async () => {
  process.env.DISCOGS_KEY = 'k'; process.env.DISCOGS_SECRET = 's';
  try {
    const db = openDb(':memory:');
    const id = upsertAlbum(db, { title: 'Speak No Evil', artist: 'Wayne Shorter' });
    db.prepare("UPDATE albums SET discogs_credits_from = 'none', discogs_master_id = 0, discogs_release_id = 0 WHERE id = ?").run(id);
    assert.equal(needsDiscogs(db, id), true);
    const json = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
    const fetchImpl = async url => {
      if (url.includes('type=master')) return json({ results: [{ id: 59587, type: 'master', title: 'Wayne Shorter - Speak No Evil', uri: '/master/59587' }] });
      if (url.endsWith('/masters/59587')) return json({ id: 59587, main_release: 1234567 });
      if (url.endsWith('/releases/1234567')) return json(release);
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    };
    const r = await discogsCredits(db, id, { fetchImpl });
    assert.equal(r.release_id, 1234567);
    assert.equal(needsDiscogs(db, id), false);
    // Nothing found by this version stays filed as nothing.
    const b = upsertAlbum(db, { title: 'Nope', artist: 'Nobody' });
    await discogsCredits(db, b, { fetchImpl: async url => (url.includes('/database/search') ? json({ results: [] }) : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' }) });
    assert.equal(needsDiscogs(db, b), false);
  } finally { delete process.env.DISCOGS_KEY; delete process.env.DISCOGS_SECRET; }
});
