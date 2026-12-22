// Weak or costly internet: the live position gets through first, and big answers are small.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3195, BASE = `http://localhost:${PORT}`;
let tmp, proc;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unibus-lowdata-'));
  const env = { ...process.env, DB_FILE: path.join(tmp, 't.sqlite'), PORT: String(PORT), JWT_SECRET: 'test-secret', ROAD_URL: '' };
  delete env.DATABASE_URL; delete env.SUPABASE_URL;
  execFileSync('node', ['src/seed.js'], { env, stdio: 'ignore' });
  proc = spawn('node', ['src/index.js'], { env, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const call = async (p, token, method = 'GET', body, headers = {}) => {
  const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
};
const login = async (email) => (await call('/auth/login', null, 'POST', { email, password: 'password123' })).body.token;
const busOf = async (token, id) => (await call('/buses', token)).body.find((b) => b.busId === id);

test('the newest position moves the bus at once; the backlog sent later does not move it back', async () => {
  const dr = await login('driver@uni.test');
  const me = (await call('/me', dr)).body;
  const trip = (await call('/driver/trips', dr, 'POST', { route_id: me.bus.route_id, bus_id: me.bus.id, direction: 'incoming' })).body;
  await new Promise((r) => setTimeout(r, 400));
  const t0 = Date.now() - 300; // all after the trip was made, none in the future

  const r = await call('/driver/live', dr, 'POST', { sentAt: Date.now(), fix: { trip: trip.id, lat: 23.81, lng: 90.41, ts: t0 + 200, speed: 8 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.trip, trip.id);
  let bus = await busOf(dr, me.bus.id);
  assert.equal(bus.waiting, false, 'the bus is live now');
  assert.ok(Math.abs(bus.lat - 23.81) < 0.01);
  const shown = bus.lat;

  // The waiting backlog: older positions, and the same newest one again. Accepted, but the bus stays where it is.
  const items = [10, 20, 200].map((dt, i) => ({ k: 'fix', trip: trip.id, ts: t0 + dt, lat: 23.80 + i * 0.001, lng: 90.40, accuracy: 5 }));
  assert.equal((await call('/driver/sync', dr, 'POST', { sentAt: Date.now(), items })).status, 200);
  bus = await busOf(dr, me.bus.id);
  assert.equal(bus.lat, shown);
});

test('a position for a trip that is not the driver\'s own is ignored', async () => {
  const dr = await login('driver@uni.test');
  const r = await call('/driver/live', dr, 'POST', { sentAt: Date.now(), fix: { trip: 999999, lat: 1, lng: 1, ts: Date.now() } });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.trip, 999999);
  const st = await login('student@uni.test');
  assert.equal((await call('/driver/live', st, 'POST', { sentAt: Date.now(), fix: { trip: 1, lat: 1, lng: 1, ts: 1 } })).status, 403);
});

test('big answers come zipped, and an unchanged one is a 304 with no body', async () => {
  const st = await login('student@uni.test');
  const raw = await fetch(`${BASE}/api/routes`, { headers: { authorization: `Bearer ${st}`, 'accept-encoding': 'gzip' } });
  const routes = await raw.json(); // fetch unzips by itself
  assert.ok(Array.isArray(routes));
  if (JSON.stringify(routes).length > 1024) assert.equal(raw.headers.get('content-encoding'), 'gzip');
  const etag = raw.headers.get('etag');
  assert.ok(etag);
  const again = await fetch(`${BASE}/api/routes`, { headers: { authorization: `Bearer ${st}`, 'accept-encoding': 'gzip', 'if-none-match': etag } });
  assert.equal(again.status, 304, `${etag} then ${again.headers.get('etag')}`);
});
