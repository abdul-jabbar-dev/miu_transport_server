import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3196, BASE = `http://localhost:${PORT}`;
let tmp, proc;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unibus-here-'));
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

const call = async (p, token, method = 'GET', body) => {
  const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const login = async (email) => (await call('/auth/login', null, 'POST', { email, password: 'password123' })).body;

test('a student who asks to wait is listed by name and ID, e-mail only for the driver', async () => {
  const st = await login('student@uni.test'), dr = await login('driver@uni.test');
  const r = await call('/here', st.token, 'POST', { lat: 23.8, lng: 90.3, waiting: true, profile: { name: 'Test Student', studentId: '2630cse50466', faculty: false } });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'waiting');

  const pub = (await call('/riders', st.token)).body;
  assert.equal(pub.waiting.count, 1);
  assert.deepEqual(pub.waiting.people[0], { name: 'Test Student', studentId: '2630CSE50466', faculty: false });
  assert.equal(JSON.stringify(pub).includes('@'), false, 'no e-mail for students');

  const seen = (await call('/riders', dr.token)).body;
  assert.equal(seen.people[0].email, 'student@uni.test');
});

test('watching without waiting is invisible; stopping removes the person; "missed" is harmless off a bus', async () => {
  const st = await login('student@uni.test'), dr = await login('driver@uni.test');
  await call('/here', st.token, 'POST', { lat: 23.8, lng: 90.3, waiting: false });
  assert.equal((await call('/riders', st.token)).body.waiting.count, 0);
  assert.equal((await call('/riders', dr.token)).body.people.length, 0);
  assert.equal((await call('/here/missed', st.token, 'POST')).body.ok, false);
  await call('/here', st.token, 'POST', { lat: 23.8, lng: 90.3, waiting: true });
  assert.equal((await call('/riders', st.token)).body.waiting.count, 1);
  await call('/here', st.token, 'DELETE');
  assert.equal((await call('/riders', st.token)).body.waiting.count, 0);
});

test('only students may use /here', async () => {
  const dr = await login('driver@uni.test');
  assert.equal((await call('/here', dr.token, 'POST', { lat: 23.8, lng: 90.3 })).status, 403);
});

test('the type (student or faculty) is set by an admin only, and shows in /me and in the waiting list', async () => {
  const st = await login('student@uni.test'), ad = await login('admin@uni.test');
  assert.equal((await call('/me', st.token)).body.faculty, false);
  const { body: users } = await call('/admin/users', ad.token);
  const id = users.find((u) => u.email === 'student@uni.test').id;
  assert.equal((await call(`/admin/users/${id}`, st.token, 'PATCH', { faculty: true })).status, 403, 'a student cannot change it');
  assert.equal((await call(`/admin/users/${id}`, ad.token, 'PATCH', { faculty: true })).status, 200);
  assert.equal((await call('/me', st.token)).body.faculty, true);
  // The phone cannot claim otherwise: the server uses the admin's choice.
  await call('/here', st.token, 'POST', { lat: 23.8, lng: 90.3, waiting: true, profile: { faculty: false } });
  assert.equal((await call('/riders', st.token)).body.waiting.people[0].faculty, true);
  await call('/here', st.token, 'DELETE');
  await call(`/admin/users/${id}`, ad.token, 'PATCH', { faculty: false });
});

test('a student must give an ID, faculty a phone number; the ID is unique; the picture is https only', async () => {
  const st = await login('student@uni.test'), ad = await login('admin@uni.test');
  assert.equal((await call('/me', st.token)).body.studentId, null);
  assert.equal((await call('/me', st.token, 'PATCH', {})).status, 400, 'a student without an ID is not complete');
  assert.equal((await call('/me', st.token, 'PATCH', { studentId: 'ab' })).status, 400);
  assert.equal((await call('/me', st.token, 'PATCH', { studentId: '2630cse50466', avatarUrl: 'http://x.test/a.jpg' })).status, 400, 'https only');
  const ok = await call('/me', st.token, 'PATCH', { studentId: '2630cse50466', avatarUrl: 'https://example.test/me.jpg' });
  assert.equal(ok.status, 200);
  const me = (await call('/me', st.token)).body;
  assert.equal(me.studentId, '2630CSE50466');
  assert.equal(me.avatarUrl, 'https://example.test/me.jpg');
  assert.equal((await call('/me', st.token, 'PATCH', { phone: '01712345678' })).status, 200, 'the ID stays when only the phone changes');
  assert.equal((await call('/me', st.token)).body.studentId, '2630CSE50466');
  assert.equal((await call('/me', st.token, 'PATCH', { avatarUrl: '' })).status, 200);
  assert.equal((await call('/me', st.token)).body.avatarUrl, null, 'an empty address removes the picture');

  // The same ID cannot be claimed by another account.
  const other = (await call('/auth/register', null, 'POST', { name: 'Other Student', email: 'other@uni.test', password: 'password123' })).body;
  assert.equal((await call('/me', other.token, 'PATCH', { studentId: '2630CSE50466' })).status, 409);

  // Faculty: the phone number is what must be given.
  const users = (await call('/admin/users', ad.token)).body;
  await call(`/admin/users/${users.find((u) => u.email === 'other@uni.test').id}`, ad.token, 'PATCH', { faculty: true });
  assert.equal((await call('/me', other.token, 'PATCH', {})).status, 400);
  assert.equal((await call('/me', other.token, 'PATCH', { phone: '01812345678' })).status, 200);

  // Drivers see the phone and picture of people at the stop; everyone else sees only name and ID.
  const dr = await login('driver@uni.test');
  await call('/me', st.token, 'PATCH', { avatarUrl: 'https://example.test/me.jpg' });
  await call('/here', st.token, 'POST', { lat: 23.8, lng: 90.3, waiting: true });
  const seen = (await call('/riders', dr.token)).body.people[0];
  assert.equal(seen.avatarUrl, 'https://example.test/me.jpg');
  assert.equal(seen.phone, '01712345678');
  assert.equal(seen.studentId, '2630CSE50466');
  const pub = (await call('/riders', st.token)).body;
  assert.equal(JSON.stringify(pub).includes('01712345678'), false, 'no phone for students');
  assert.equal(JSON.stringify(pub).includes('example.test'), false, 'no picture address for students');
  await call('/here', st.token, 'DELETE');
});
