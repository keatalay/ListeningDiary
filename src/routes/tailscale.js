'use strict';
// Tailscale access to the diary (src/tailscale.js): what the Devices page
// shows, and turning "tailscale serve" on or off from the diary Mac itself.
const express = require('express');
const ts = require('../tailscale');

const router = express.Router();
router.use(express.json());

const CACHE_MS = 5 * 60 * 1000;
// The diary's Tailscale address, as far as we know: from `tailscale serve`
// on this Mac, or from a request that came in on a ts.net address.
async function known(ctx, { fresh = false } = {}) {
  const c = ctx.tailscale || (ctx.tailscale = { at: 0, pending: null, seen: null });
  // One lookup at a time: pages ask for this from several places at once.
  if (fresh || !c.pending || Date.now() - c.at > CACHE_MS) {
    c.at = Date.now();
    c.pending = ts.state(ctx.port || 8080).catch(() => ({ installed: false }));
  }
  const st = await c.pending;
  return { ...st, url: st.serving || c.seen || null };
}

// Remember the address devices use, even when this Mac's CLI can't be asked
// (e.g. Docker behind Tailscale on the host).
router.use((req, res, next) => {
  const u = ts.tsUrlOf(req);
  const ctx = req.app.locals.ctx;
  if (u && ctx) (ctx.tailscale || (ctx.tailscale = { at: 0, pending: null, seen: null })).seen = u;
  next();
});

router.get('/api/tailscale', async (req, res) => {
  res.json({ ...(await known(req.app.locals.ctx || {}, { fresh: req.query.fresh === '1' })), this_mac: !!(req.ldDevice && req.ldDevice.local) });
});

// Only from the diary Mac: it changes this Mac's Tailscale settings.
router.post('/api/tailscale/serve', async (req, res) => {
  if (!(req.ldDevice && req.ldDevice.local)) return res.status(403).json({ error: 'Turn this on from the diary Mac itself.' });
  const ctx = req.app.locals.ctx || {};
  const on = !(req.body && req.body.on === false);
  try {
    const out = await ts.serve(ctx.port || 8080, on);
    const st = await known(ctx, { fresh: true });
    res.json({ ...st, output: out.trim() });
  } catch (e) {
    res.status(e.code === 'NO_TAILSCALE' ? 404 : 502).json({ error: e.message });
  }
});

module.exports = router;
module.exports.known = known;
