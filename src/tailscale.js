'use strict';
// Reaching the diary from anywhere over Tailscale (a private network between
// your own devices). "tailscale serve" on the diary Mac gives the diary an
// https://<mac>.<tailnet>.ts.net address with a real certificate, reachable
// only by devices signed in to the same Tailscale account (never the public
// internet: that would be Funnel, which Fermata doesn't use).
//
// Serve hands requests to the diary from 127.0.0.1, so src/pairing.js looks at
// the headers it adds to tell them apart from the diary Mac itself: devices
// coming in over Tailscale still pair once, like on the home network.
const fs = require('fs');
const { execFile } = require('child_process');

const candidates = () => [
  process.env.TAILSCALE_CLI,
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale', // Mac App Store and standalone app
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
].filter(Boolean);

function cliPath() {
  for (const p of candidates()) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ } }
  return null;
}

function run(args, { timeoutMs = 8000, cli = cliPath() } = {}) {
  return new Promise((resolve, reject) => {
    if (!cli) return reject(Object.assign(new Error('Tailscale isn’t installed on this Mac.'), { code: 'NO_TAILSCALE' }));
    execFile(cli, args, { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || stdout || err.message).trim()), { output: `${stdout}${stderr}` }));
      resolve(stdout);
    });
  });
}

// Requests that came through Tailscale Serve (or any proxy) rather than from
// this computer itself.
function isProxied(req) {
  const h = req.headers || {};
  return !!(h['tailscale-user-login'] || h['tailscale-user-name'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h.forwarded);
}

// The https://….ts.net address a request came in on, if any.
function tsUrlOf(req) {
  const h = req.headers || {};
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim().replace(/:443$/, '').toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(host) ? `https://${host}` : null;
}

// From `tailscale serve status --json`: the https address that forwards to
// this diary's port, e.g. { url: 'https://kerems-mac-mini.tail1234.ts.net' }.
function serveUrlFor(statusJson, port) {
  const web = (statusJson && statusJson.Web) || {};
  for (const [hostPort, cfg] of Object.entries(web)) {
    const proxies = Object.values((cfg && cfg.Handlers) || {}).map(x => String((x && x.Proxy) || ''));
    if (proxies.some(p => new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost):${port}/?$`).test(p))) {
      const [host, p] = hostPort.split(':');
      return { url: `https://${host}${p && p !== '443' ? ':' + p : ''}` };
    }
  }
  return null;
}

// What Tailscale looks like on this Mac: installed? signed in? serving the diary?
async function state(port, opts = {}) {
  const cli = opts.cli !== undefined ? opts.cli : cliPath();
  if (!cli) return { installed: false };
  const out = { installed: true, running: false, dns_name: null, serving: null };
  try {
    const st = JSON.parse(await run(['status', '--json'], { cli }));
    out.running = st.BackendState === 'Running';
    out.dns_name = st.Self && st.Self.DNSName ? String(st.Self.DNSName).replace(/\.$/, '') : null;
  } catch { return out; }
  try {
    const sv = JSON.parse((await run(['serve', 'status', '--json'], { cli })) || '{}');
    const s = serveUrlFor(sv, port);
    out.serving = s ? s.url : null;
  } catch { /* not serving */ }
  return out;
}

// Turn on (or off) "tailscale serve" for the diary: tailnet only, HTTPS on 443.
function serve(port, on = true, opts = {}) {
  const args = ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`];
  return run(on ? args : ['serve', '--https=443', `http://127.0.0.1:${port}`, 'off'], { timeoutMs: 30000, ...opts });
}

module.exports = { cliPath, isProxied, tsUrlOf, serveUrlFor, state, serve };
