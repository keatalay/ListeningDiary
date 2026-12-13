'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const ts = require('../src/tailscale');
const { openDb } = require('../src/db');
const { createServer } = require('../src/server');

// A stand-in for the tailscale command line.
function fakeCli({ serving = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-'));
  const f = path.join(dir, 'tailscale');
  const serve = serving ? JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { 'kerems-mac-mini.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } } }) : '{}';
  fs.writeFileSync(f, `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$1 $2" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"kerems-mac-mini.tail1234.ts.net."}}' ;;
  "serve status") echo '${serve}' ;;
  *) echo "Available within your tailnet" ;;
esac
`, { mode: 0o755 });
  return { cli: f, calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8') };
}

function req(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: `localhost:${port}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? (() => { try { return JSON.parse(data); } catch { return data; } })() : null }));
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

async function withDiary(fn) {
  const db = openDb(':memory:');
  const ctx = { db, tracker: null, roon: null, port: 8080 };
  const server = createServer(ctx).listen(0);
  await new Promise(r => server.once('listening', r));
  try { await fn({ port: server.address().port, ctx }); } finally { server.closeAllConnections(); server.close(); db.close(); }
}

test('Tailscale Serve addresses and headers', () => {
  assert.equal(ts.tsUrlOf({ headers: { host: 'kerems-mac-mini.tail1234.ts.net' } }), 'https://kerems-mac-mini.tail1234.ts.net');
  assert.equal(ts.tsUrlOf({ headers: { host: '192.168.50.130:8080' } }), null);
  assert.equal(ts.tsUrlOf({ headers: { host: 'evil.ts.net.example.com' } }), null);
  assert.ok(ts.isProxied({ headers: { 'tailscale-user-login': 'k@example.com' } }));
  assert.ok(!ts.isProxied({ headers: { host: 'localhost' } }));
  const st = { Web: { 'mini.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } }, 'mini.tail1.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } };
  assert.deepEqual(ts.serveUrlFor(st, 8080), { url: 'https://mini.tail1.ts.net' });
  assert.equal(ts.serveUrlFor(st, 7000), null);
  assert.equal(ts.serveUrlFor({}, 8080), null);
});

test('devices coming in through Tailscale Serve still pair', () => withDiary(async ({ port }) => {
  // Serve connects from 127.0.0.1; without its headers that's the diary Mac itself.
  assert.equal((await req(port, '/api/status')).status, 200);
  const viaTs = { Host: 'kerems-mac-mini.tail1234.ts.net', 'Tailscale-User-Login': 'k@example.com', 'X-Forwarded-For': '100.64.0.7' };
  assert.equal((await req(port, '/api/status', { headers: viaTs })).status, 401);
  assert.equal((await req(port, '/phone', { headers: viaTs })).status, 200, 'setup page is open');
  // Even a localhost Host header doesn't make a proxied request local.
  assert.equal((await req(port, '/api/status', { headers: { 'Tailscale-User-Login': 'k@example.com' } })).status, 401);
}));

test('the diary finds its Tailscale address and only the diary Mac turns it on', async () => {
  const fake = fakeCli();
  process.env.TAILSCALE_CLI = fake.cli;
  try {
    await withDiary(async ({ port, ctx }) => {
      const t = await req(port, '/api/tailscale');
      assert.equal(t.body.url, 'https://kerems-mac-mini.tail1234.ts.net');
      assert.equal(t.body.running, true);
      assert.equal(t.body.this_mac, true);
      assert.equal((await req(port, '/api/info')).body.tailscale_url, 'https://kerems-mac-mini.tail1234.ts.net');
      const phone = await req(port, '/api/phone', { headers: { Host: 'kerems-mac-mini.tail1234.ts.net', 'Tailscale-User-Login': 'k@example.com' } });
      assert.deepEqual(phone.body.tailscale, { url: 'https://kerems-mac-mini.tail1234.ts.net', here: true });
      assert.equal(phone.body.secure, true);

      // A paired phone over Tailscale can't change the diary Mac's Tailscale settings.
      const pairing = require('../src/pairing');
      const { code } = pairing.newCode(ctx.db);
      const token = pairing.redeem(ctx.db, code, 'Phone');
      const phoneHeaders = { Host: 'kerems-mac-mini.tail1234.ts.net', 'Tailscale-User-Login': 'k@example.com', Cookie: `ld_device=${token}` };
      assert.equal((await req(port, '/api/status', { headers: phoneHeaders })).status, 200, 'paired over Tailscale');
      assert.equal((await req(port, '/api/tailscale/serve', { method: 'POST', headers: phoneHeaders, body: { on: true } })).status, 403);
      const on = await req(port, '/api/tailscale/serve', { method: 'POST', body: { on: true } });
      assert.equal(on.status, 200);
      assert.match(fake.calls(), /serve --bg --https=443 http:\/\/127\.0\.0\.1:8080/);
      const off = await req(port, '/api/tailscale/serve', { method: 'POST', body: { on: false } });
      assert.equal(off.status, 200);
      assert.match(fake.calls(), /serve --https=443 http:\/\/127\.0\.0\.1:8080 off/);
    });
  } finally { delete process.env.TAILSCALE_CLI; }
});
