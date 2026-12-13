'use strict';
// HTTPS for the diary on the home network, so a phone's home screen app can
// work offline (browsers only allow offline web apps on HTTPS).
//
// The diary Mac makes its own small certificate authority once, and from it a
// certificate for its names on the network (name.local, its addresses). A phone
// trusts the authority by installing a profile (/fermata.mobileconfig) and
// turning on full trust for it; after that https://name.local:8443 just works.
// Each diary has its own authority, and its private key never leaves this Mac.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CA_YEARS = 20;
const CERT_DAYS = 800;      // Apple accepts at most 825 days for certificates
const RENEW_DAYS = 30;      // made again when this close to expiring

function forge() { return require('node-forge'); }

// The names this Mac has on the network: "Kerems-Mac-mini.local", its LAN
// addresses, localhost. HTTPS_HOSTS adds more (e.g. for Docker, where the
// container's own name isn't the one phones use).
// On a Mac, the Bonjour name (System Settings › General › Sharing › Local
// hostname) is what phones resolve as name.local. os.hostname() can instead be
// a name handed out by the router, like "mac-mini.lan".
function bonjourName() {
  if (process.platform !== 'darwin') return null;
  try { return require('child_process').execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 }).trim() || null; }
  catch { return null; }
}

function localNames(extra = process.env.HTTPS_HOSTS) {
  const host = os.hostname().replace(/\.local\.?$/i, '');
  const base = bonjourName() || host.replace(/\..*$/, '');
  const names = new Set([`${base}.local`, base, host, 'localhost']);
  const ips = new Set(['127.0.0.1']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) ips.add(a.address);
  }
  for (const h of String(extra || '').split(',').map(s => s.trim()).filter(Boolean)) {
    (/^\d+\.\d+\.\d+\.\d+$/.test(h) ? ips : names).add(h);
  }
  return { names: [...names], ips: [...ips], primary: `${base}.local` };
}

const pemFile = (dir, f) => path.join(dir, f);
function read(dir, f) { try { return fs.readFileSync(pemFile(dir, f), 'utf8'); } catch { return null; } }
function write(dir, f, s, mode = 0o600) { fs.writeFileSync(pemFile(dir, f), s, { mode }); }

function makeCa(label) {
  const f = forge();
  const keys = f.pki.rsa.generateKeyPair(2048);
  const cert = f.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + crypto.randomBytes(15).toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600e3);
  cert.validity.notAfter = new Date(Date.now() + CA_YEARS * 365 * 24 * 3600e3);
  const attrs = [{ name: 'commonName', value: label.slice(0, 64) }, { name: 'organizationName', value: 'Fermata' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, f.md.sha256.create());
  return { key: f.pki.privateKeyToPem(keys.privateKey), cert: f.pki.certificateToPem(cert) };
}

function makeServerCert(ca, { names, ips }) {
  const f = forge();
  const caCert = f.pki.certificateFromPem(ca.cert);
  const caKey = f.pki.privateKeyFromPem(ca.key);
  const keys = f.pki.rsa.generateKeyPair(2048);
  const cert = f.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + crypto.randomBytes(15).toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600e3);
  cert.validity.notAfter = new Date(Date.now() + CERT_DAYS * 24 * 3600e3);
  cert.setSubject([{ name: 'commonName', value: names[0] }]);
  cert.setIssuer(caCert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [...names.map(value => ({ type: 2, value })), ...ips.map(ip => ({ type: 7, ip }))] },
    { name: 'authorityKeyIdentifier', keyIdentifier: caCert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(caKey, f.md.sha256.create());
  return { key: f.pki.privateKeyToPem(keys.privateKey), cert: f.pki.certificateToPem(cert) };
}

// What a certificate covers and until when.
function describe(certPem) {
  const x = new crypto.X509Certificate(certPem);
  const alt = String(x.subjectAltName || '').split(', ');
  return {
    names: alt.filter(s => s.startsWith('DNS:')).map(s => s.slice(4)),
    ips: alt.filter(s => s.startsWith('IP Address:')).map(s => s.slice(11)),
    validTo: new Date(x.validTo),
    fingerprint: x.fingerprint256,
  };
}

// Makes (or reuses) the authority and the server certificate in dir.
function ensureCerts(dir, { label, names = localNames(), log = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  let ca = { key: read(dir, 'ca-key.pem'), cert: read(dir, 'ca.pem') };
  if (!ca.key || !ca.cert) {
    ca = makeCa(label || `Fermata on ${os.hostname().replace(/\.local\.?$/i, '')}`);
    write(dir, 'ca-key.pem', ca.key);
    write(dir, 'ca.pem', ca.cert, 0o644);
    for (const f of ['key.pem', 'cert.pem']) { try { fs.unlinkSync(pemFile(dir, f)); } catch { /* none yet */ } }
    log('[https] made a certificate authority for this diary');
  }
  let server = { key: read(dir, 'key.pem'), cert: read(dir, 'cert.pem') };
  let fresh = false;
  if (server.key && server.cert) {
    try {
      const d = describe(server.cert);
      const covers = names.names.every(n => d.names.includes(n)) && names.ips.every(ip => d.ips.includes(ip));
      const signedByCa = new crypto.X509Certificate(server.cert).verify(new crypto.X509Certificate(ca.cert).publicKey);
      fresh = covers && signedByCa && d.validTo - Date.now() > RENEW_DAYS * 24 * 3600e3;
    } catch { fresh = false; }
  }
  if (!fresh) {
    server = makeServerCert(ca, names);
    write(dir, 'key.pem', server.key);
    write(dir, 'cert.pem', server.cert, 0o644);
    log(`[https] certificate for ${[...names.names, ...names.ips].join(', ')}`);
  }
  const caX = new crypto.X509Certificate(ca.cert);
  return { key: server.key, cert: server.cert, caCert: ca.cert, caDer: caX.raw, caFingerprint: caX.fingerprint256, caName: caX.subject.replace(/^.*CN=([^\n]*).*$/s, '$1'), primary: names.primary };
}

// An Apple configuration profile that installs the authority (iPhone, iPad, Mac).
function mobileconfig({ caDer, caFingerprint, caName }) {
  const h = crypto.createHash('sha256').update(caFingerprint).digest('hex');
  const uuid = n => [h.slice(n, n + 8), h.slice(n + 8, n + 12), '4' + h.slice(n + 13, n + 16), '8' + h.slice(n + 17, n + 20), h.slice(n + 20, n + 32)].join('-').toUpperCase();
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const b64 = Buffer.from(caDer).toString('base64').replace(/(.{64})/g, '$1\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key><string>fermata-ca.cer</string>
      <key>PayloadContent</key><data>
${b64}
</data>
      <key>PayloadDescription</key><string>Lets this device open your Fermata diary over HTTPS on your home network.</string>
      <key>PayloadDisplayName</key><string>${esc(caName)}</string>
      <key>PayloadIdentifier</key><string>am.fermata.ca.${h.slice(0, 12)}.cert</string>
      <key>PayloadType</key><string>com.apple.security.root</string>
      <key>PayloadUUID</key><string>${uuid(0)}</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key><string>Installs the certificate of your Fermata diary, so the Fermata app on your home screen can open it securely and work offline.</string>
  <key>PayloadDisplayName</key><string>${esc(caName)}</string>
  <key>PayloadIdentifier</key><string>am.fermata.ca.${h.slice(0, 12)}</string>
  <key>PayloadOrganization</key><string>Fermata</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${uuid(32)}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>
`;
}

module.exports = { ensureCerts, localNames, mobileconfig, describe };
