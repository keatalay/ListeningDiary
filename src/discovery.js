'use strict';
// Lets Fermata apps on the same network find each other (Bonjour/mDNS,
// service type _listeningdiary._tcp, kept from when the app was called Listening Diary). The Mac running the diary announces it;
// other Macs browse for it and use that diary instead of running their own.
const os = require('os');
const { Bonjour } = require('bonjour-service');

const TYPE = 'listeningdiary';

// Friendly machine name, e.g. "Kerems-Mac-mini" -> "Kerems Mac mini".
function machineName() {
  return os.hostname().replace(/\.local\.?$/i, '').replace(/-/g, ' ');
}

function advertise({ port, version, log = () => {} }) {
  const bonjour = new Bonjour();
  const name = `Fermata on ${machineName()}`;
  const service = bonjour.publish({ name, type: TYPE, port, txt: { version: String(version || ''), host: os.hostname() } });
  service.on('error', e => log('[discovery] advertise error', e.message || e));
  log(`[discovery] announcing "${name}" on port ${port}`);
  return { name, stop: () => new Promise(r => bonjour.unpublishAll(() => { bonjour.destroy(); r(); })) };
}

// Find Fermata diaries on the network. Resolves after timeoutMs with
// [{ name, host, port, url }], excluding this machine when excludeSelf is set.
function browse({ timeoutMs = 3000, excludeSelf = true } = {}) {
  return new Promise(resolve => {
    const bonjour = new Bonjour();
    const found = new Map();
    const browser = bonjour.find({ type: TYPE }, svc => {
      if (excludeSelf && svc.txt && svc.txt.host === os.hostname()) return;
      const ipv4 = (svc.addresses || []).find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      const host = ipv4 || svc.host;
      if (!host) return;
      found.set(svc.name, { name: svc.name, host, port: svc.port, url: `http://${host}:${svc.port}`, version: svc.txt && svc.txt.version });
    });
    setTimeout(() => { browser.stop(); bonjour.destroy(); resolve([...found.values()]); }, timeoutMs);
  });
}

module.exports = { advertise, browse, machineName };
