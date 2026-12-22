import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3197, BASE = `http://localhost:${PORT}`;
const MAIL = 'debug.driver@example.test', PASS = 'a-long-debug-password';
let tmp, proc;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unibus-dbg-'));
  const env = { ...process.env, DB_FILE: path.join(tmp, 't.sqlite'), PORT: String(PORT), JWT_SECRET: 'test-secret', ROAD_URL: '', DEBUG_DRIVER_EMAIL: MAIL, DEBUG_DRIVER_PASSWORD: PASS };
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

const call = async (p, token, opts = {}) => {
  const res = await fetch(`${BASE}/api${p}`, { ...opts, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...opts.headers } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const login = async (email, password) => (await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ email, password }) })).body;

test('the debug driver exists after start, with the developer flag', async () => {
  const { token } = await login(MAIL, PASS);
  assert.ok(token);
  const me = await call('/me', token);
  assert.equal(me.body.role, 'driver');
  assert.equal(me.body.developer, true);
});

test('a normal driver is not a developer and cannot use admin tools', async () => {
  const { token } = await login('driver@uni.test', 'password123');
  assert.equal((await call('/me', token)).body.developer, false);
  assert.equal((await call('/admin/logs', token)).status, 403);
});

test('the debug driver can open admin tools; a student cannot', async () => {
  const dev = await login(MAIL, PASS);
  assert.equal((await call('/admin/logs', dev.token)).status, 200);
  const st = await login('student@uni.test', 'password123');
  assert.equal((await call('/admin/logs', st.token)).status, 403);
});

test('the debug driver can take a bus that another driver is driving', async () => {
  const dev = await login(MAIL, PASS), driver = await login('driver@uni.test', 'password123');
  const routes = (await call('/routes', dev.token)).body;
  const bus = (await call('/me', driver.token)).body.bus;
  const start = (token) => call('/driver/trips', token, { method: 'POST', body: JSON.stringify({ route_id: routes[0].id, bus_id: bus.id, direction: 'incoming' }) });
  assert.equal((await start(driver.token)).status, 201);
  await call('/driver/location', driver.token, { method: 'POST', body: JSON.stringify({ lat: 23.8, lng: 90.36, accuracy: 5 }) });
  const other = await login('driver2@example.test', 'password123').catch(() => null);
  assert.equal(other?.token, undefined); // (only the seeded driver exists: nothing else to check here)
  assert.equal((await start(dev.token)).status, 201); // the debug driver takes the bus
  const now = (await call('/me', dev.token)).body.bus;
  assert.equal(now.id, bus.id);
  assert.equal((await call('/driver/status', dev.token, { method: 'POST', headers: { 'x-bus-id': String(bus.id) }, body: JSON.stringify({ status: 'full' }) })).status, 200);
});
