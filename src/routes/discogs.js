'use strict';
// Discogs in the app: pressings of an album, links, and (after "Connect
// Discogs") the user's collection and wantlist.
const path = require('path');
const express = require('express');
const dg = require('../discogs');

const router = express.Router();
router.use(express.json());
const db = req => req.app.locals.db;
const fail = (res, e) => res.status(e.code === 'NO_DISCOGS' ? 503 : e.status === 401 || e.code === 'NOT_CONNECTED' ? 401 : 502)
  .json({ error: e.message, code: e.code || null });

router.get('/discogs', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'discogs.html')));

router.get('/api/discogs/status', (req, res) => {
  res.json({ configured: !!dg.appCredentials(), account: dg.account(db(req)) });
});

// The album's Discogs master (looked up by name once, then remembered;
// 0 means "Discogs has no master for it").
router.get('/api/discogs/album/:id', async (req, res) => {
  const a = db(req).prepare('SELECT * FROM albums WHERE id = ?').get(Number(req.params.id));
  if (!a) return res.status(404).json({ error: 'no such album' });
  let master = a.discogs_master_id;
  if (master == null || (master === 0 && req.query.refresh === '1')) {
    try {
      const hit = await dg.findMaster(a.artist, a.title);
      master = hit && hit.discogs_master_id ? hit.discogs_master_id : 0;
      db(req).prepare('UPDATE albums SET discogs_master_id = ? WHERE id = ?').run(master, a.id);
    } catch (e) { return fail(res, e); }
  }
  // Identified manually as a release with no master: link to that release.
  const release = a.discogs_identified ? a.discogs_release_id : null;
  res.json({ master_id: master || null, release_id: release,
    url: master ? `https://www.discogs.com/master/${master}` : release ? `https://www.discogs.com/release/${release}` : null });
});

router.get('/api/discogs/masters/:id/versions', async (req, res) => {
  try {
    const v = await dg.versions(req.params.id, { db: db(req), format: req.query.format || null, page: Number(req.query.page) || 1 });
    if (!v) return res.status(404).json({ error: 'no such master release' });
    res.json(v);
  } catch (e) { fail(res, e); }
});

// Which pressings of this master the connected user has (or wants).
router.get('/api/discogs/masters/:id/mine', async (req, res) => {
  try {
    const r = await dg.ownedVersions(db(req), req.params.id);
    res.json(r ? { connected: true, ...r } : { connected: false, collection: [], wantlist: [] });
  } catch (e) { fail(res, e); }
});

router.get('/api/discogs/releases/:id', async (req, res) => {
  try {
    const r = await dg.release(req.params.id);
    if (!r) return res.status(404).json({ error: 'no such release' });
    res.json(r);
  } catch (e) { fail(res, e); }
});

// ---- Identify manually via Discogs ----------------------------------------------
// A pasted Discogs release or master link, for when Fermata can't find an
// album (or found the wrong one). See src/dgcredits.js identifyAlbum.
const dgc = require('../dgcredits');
const failLink = (res, e) => (e.status === 400 || e.status === 404 ? res.status(e.status).json({ error: e.message }) : fail(res, e));

// What a link points at, shown before it's used (Add a Listen).
router.get('/api/discogs/lookup', async (req, res) => {
  try { res.json(await dgc.lookupLink(db(req), String(req.query.link || ''))); } catch (e) { failLink(res, e); }
});
router.post('/api/albums/:id/identify', async (req, res) => {
  const id = Number(req.params.id);
  if (!db(req).prepare('SELECT 1 FROM albums WHERE id = ?').get(id)) return res.status(404).json({ error: 'no such album' });
  try {
    await dgc.identifyAlbum(db(req), id, String((req.body && req.body.link) || ''));
    res.json(await dgc.albumDiscogs(db(req), id));
  } catch (e) { failLink(res, e); }
});
router.delete('/api/albums/:id/identify', (req, res) => {
  const id = Number(req.params.id);
  if (!db(req).prepare('SELECT 1 FROM albums WHERE id = ?').get(id)) return res.status(404).json({ error: 'no such album' });
  dgc.forgetIdentification(db(req), id);
  res.json({ ok: true });
});

// ---- account ------------------------------------------------------------------
// The page passes its own address so Discogs sends the browser back to this
// diary (localhost on the Mac mini, its network address from other Macs).
router.post('/api/discogs/connect', async (req, res) => {
  const origin = String((req.body && req.body.origin) || `${req.protocol}://${req.get('host')}`);
  if (!/^https?:\/\/[^/]+$/.test(origin)) return res.status(400).json({ error: 'bad origin' });
  try { res.json({ url: await dg.startConnect(db(req), origin + '/discogs/callback') }); }
  catch (e) { fail(res, e); }
});

router.get('/discogs/callback', async (req, res) => {
  const page = (title, body) => res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>
<link rel="stylesheet" href="/style.css"></head><body><main style="padding-top:60px;text-align:center"><h1>${title}</h1><p class="muted">${body}</p></main></body></html>`);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  if (req.query.denied) return page('Not connected', 'You declined on Discogs. You can close this tab.');
  try {
    const user = await dg.finishConnect(db(req), String(req.query.oauth_token || ''), String(req.query.oauth_verifier || ''));
    // Let open Fermata windows know.
    req.app.locals.notifyChanged && req.app.locals.notifyChanged();
    page('Discogs connected', `Fermata can now add records to ${esc(user)}’s collection. You can close this tab and go back to the app.`);
  } catch (e) { res.status(400); page('Couldn’t connect Discogs', esc(e.message)); }
});

router.post('/api/discogs/disconnect', (req, res) => { dg.disconnect(db(req)); res.json({ account: null }); });

router.get('/api/discogs/folders', async (req, res) => {
  try { res.json(await dg.folders(db(req))); } catch (e) { fail(res, e); }
});
router.get('/api/discogs/collection/:releaseId', async (req, res) => {
  try { res.json(await dg.collectionStatus(db(req), req.params.releaseId) || { in_collection: false, connected: false }); }
  catch (e) { fail(res, e); }
});
router.post('/api/discogs/collection', async (req, res) => {
  const b = req.body || {};
  if (!Number(b.release_id)) return res.status(400).json({ error: 'release_id is required' });
  try { await dg.addToCollection(db(req), Number(b.release_id), Number(b.folder_id) || 1); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});
router.post('/api/discogs/wantlist', async (req, res) => {
  const b = req.body || {};
  if (!Number(b.release_id)) return res.status(400).json({ error: 'release_id is required' });
  try { await dg.addToWantlist(db(req), Number(b.release_id)); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});

module.exports = router;
