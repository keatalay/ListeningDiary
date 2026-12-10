'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { openDb } = require('../src/db');
const { createServer } = require('../src/server');
const pairing = require('../src/pairing');

// Requests from loopback but with a LAN Host header look like another device.
function req(port, method, path, { host = '192.168.1.20', cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: {
      Host: `${host}:${port}`, ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let text = ''; res.on('data', c => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode, headers: res.headers, json, text }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}

function setup() {
  const db = openDb(':memory:');
  const server = createServer({ db, tracker: null, roon: null }).listen(0);
  return { db, server, port: () => server.address().port };
}

test('other devices must pair; this Mac never has to', async () => {
  const { db, server, port } = setup();
  await new Promise(r => server.once('listening', r));
  try {
    // This Mac
    assert.equal((await req(port(), 'GET', '/api/status', { host: 'localhost' })).status, 200);
    // Another device: API refused, pages redirect to /pair, the pairing page itself is open.
    const api = await req(port(), 'GET', '/api/listens');
    assert.equal(api.status, 401); assert.equal(api.json.pair, '/pair');
    const page = await req(port(), 'GET', '/albums?sort=plays');
    assert.equal(page.status, 302); assert.equal(page.headers.location, '/pair?next=%2Falbums%3Fsort%3Dplays');
    assert.equal((await req(port(), 'GET', '/pair')).status, 200);
    assert.equal((await req(port(), 'GET', '/api/info')).status, 200);
    assert.equal((await req(port(), 'DELETE', '/api/listens/1')).status, 401);
    assert.equal((await req(port(), 'POST', '/api/devices/code')).status, 401);
    // A hostname that merely resolves to this Mac doesn't count as this Mac.
    assert.equal((await req(port(), 'GET', '/api/listens', { host: 'evil.example' })).status, 401);

    // Pair with a code shown on this Mac.
    const { code } = (await req(port(), 'POST', '/api/devices/code', { host: 'localhost' })).json;
    assert.match(code, /^\d{6}$/);
    assert.equal((await req(port(), 'POST', '/api/pair', { body: { code: code === '000000' ? '111111' : '000000', name: 'MacBook' } })).status, 400);
    const ok = await req(port(), 'POST', '/api/pair', { body: { code: code.slice(0, 3) + ' ' + code.slice(3), name: 'MacBook Air' } });
    assert.equal(ok.status, 200);
    const cookie = ok.headers['set-cookie'][0].split(';')[0];
    assert.match(ok.headers['set-cookie'][0], /HttpOnly/i);
    assert.equal((await req(port(), 'GET', '/api/listens', { cookie })).status, 200);
    // The code works once.
    assert.equal((await req(port(), 'POST', '/api/pair', { body: { code, name: 'x' } })).status, 400);

    // Listed without its token hash; removing it locks it out again.
    const list = (await req(port(), 'GET', '/api/devices', { cookie })).json;
    assert.equal(list.devices.length, 1); assert.equal(list.devices[0].name, 'MacBook Air');
    assert.equal(list.this_device, list.devices[0].id);
    assert.ok(!('hash' in list.devices[0]));
    assert.equal((await req(port(), 'DELETE', '/api/devices/' + list.devices[0].id, { host: 'localhost' })).status, 204);
    assert.equal((await req(port(), 'GET', '/api/listens', { cookie })).status, 401);
  } finally { server.close(); db.close(); }
});

test('five wrong tries use a code up, and codes expire', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  let { code } = pairing.newCode(db, now);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.throws(() => pairing.redeem(db, wrong, 'x', now), /isn’t right/);
  assert.throws(() => pairing.redeem(db, wrong, 'x', now), /Too many/);
  assert.throws(() => pairing.redeem(db, code, 'x', now), /expired/);
  ({ code } = pairing.newCode(db, now));
  assert.throws(() => pairing.redeem(db, code, 'x', now + 11 * 60 * 1000), /expired/);
  db.close();
});

test('PAIRING=off leaves the diary open', async () => {
  process.env.PAIRING = 'off';
  const { db, server, port } = setup();
  await new Promise(r => server.once('listening', r));
  try { assert.equal((await req(port(), 'GET', '/api/listens')).status, 200); }
  finally { delete process.env.PAIRING; server.close(); db.close(); }
});
