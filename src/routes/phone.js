'use strict';
// Setting up a phone: the /phone page, the certificate it installs, and what
// the page needs to know. Open to unpaired devices (src/pairing.js): the
// certificate is public, and pairing happens afterwards over HTTPS.
const path = require('path');
const express = require('express');

const router = express.Router();
const page = f => (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', f));
const https = req => (req.app.locals.ctx && req.app.locals.ctx.https) || null;

router.get('/phone', page('phone.html'));

// Where the phone should go. The .local name keeps working when the diary
// Mac's address changes; phones resolve it by themselves.
router.get('/api/phone', async (req, res) => {
  const h = https(req);
  const ctx = req.app.locals.ctx || {};
  const tsKnown = await require('./tailscale').known(ctx).catch(() => ({}));
  const tsHere = require('../tailscale').tsUrlOf(req);
  res.json({
    secure: req.secure || !!tsHere,
    // Over Tailscale the address has a real certificate: nothing to install.
    tailscale: { url: tsKnown.url || null, here: !!tsHere },
    https: h ? { url: `https://${h.host}:${h.port}`, port: h.port, host: h.host, ca_name: h.caName, ca_fingerprint: h.caFingerprint } : null,
    setup_url: h ? `http://${h.host}:${ctx.port || 8080}/phone` : null,
  });
});

router.get('/fermata.mobileconfig', (req, res) => {
  const h = https(req);
  if (!h) return res.status(404).send('HTTPS is off on this diary.');
  res.set('Content-Type', 'application/x-apple-aspen-config');
  res.set('Content-Disposition', 'attachment; filename="Fermata.mobileconfig"');
  res.send(require('../tls').mobileconfig({ caDer: h.caDer, caFingerprint: h.caFingerprint, caName: h.caName }));
});

// The bare certificate, for Android and other systems.
router.get('/fermata-ca.crt', (req, res) => {
  const h = https(req);
  if (!h) return res.status(404).send('HTTPS is off on this diary.');
  res.set('Content-Type', 'application/x-x509-ca-cert');
  res.set('Content-Disposition', 'attachment; filename="fermata-ca.crt"');
  res.send(Buffer.from(h.caDer));
});

// A QR code of the setup page, shown on the diary Mac for the phone's camera.
// ?via=tailscale: the setup page at the diary's Tailscale address instead.
router.get('/api/phone/qr.svg', async (req, res, next) => {
  const h = https(req);
  const ctx = req.app.locals.ctx || {};
  let target = h ? `http://${h.host}:${ctx.port || 8080}/phone` : null;
  if (req.query.via === 'tailscale') {
    const t = await require('./tailscale').known(ctx).catch(() => ({}));
    target = t.url ? `${t.url}/phone` : null;
  }
  if (!target) return res.status(404).end();
  try {
    const svg = await require('qrcode').toString(target, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  } catch (e) { next(e); }
});

module.exports = router;
