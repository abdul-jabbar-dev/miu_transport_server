import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';
import { computeEtas, chooseSpeed } from '../src/eta.js';
import { newTrip, advanceTrip, matchSchedule, typicalTimes, timetable } from '../src/trip.js';

// ---------- ETA unit tests (no server needed) ----------
const stops = [
  { id: 1, name: 'A', lat: 23.80, lng: 90.36, seq: 1 },
  { id: 2, name: 'B', lat: 23.79, lng: 90.36, seq: 2 },
  { id: 3, name: 'C', lat: 23.78, lng: 90.36, seq: 3 },
];

test('ETA: stops already passed are dropped, upcoming ones have positive seconds', () => {
  const r = computeEtas({ lat: 23.7905, lng: 90.36 }, stops, [{ speed: 10, ts: 1 }]); // just before B
  assert.equal(r.offRoute, false);
  assert.deepEqual(r.etas.map((e) => e.name), ['B', 'C']);
  assert.ok(r.etas[0].seconds < r.etas[1].seconds);
});

test('ETA: bus far from the route is flagged off-route with no seconds', () => {
  const r = computeEtas({ lat: 23.79, lng: 90.40 }, stops, []);
  assert.equal(r.offRoute, true);
  assert.ok(r.etas.every((e) => e.seconds === null));
});

test('ETA: a bus on a bending road is not off route', () => {
  const road = [[23.80, 90.36], [23.795, 90.363], [23.79, 90.36], [23.78, 90.36]];
  const bus = { lat: 23.795, lng: 90.363 }; // 300 m from the straight line between A and B
  assert.equal(computeEtas(bus, stops).offRoute, true);
  assert.equal(computeEtas(bus, stops, [], new Map(), road).offRoute, false);
});

test('ETA: stopped bus (speed 0) never produces Infinity/NaN', () => {
  const r = computeEtas({ lat: 23.7905, lng: 90.36 }, stops, [{ speed: 0, ts: 1 }, { speed: 0, ts: 0 }]);
  assert.ok(r.etas.every((e) => Number.isFinite(e.seconds)));
});

test('ETA: distance to a stop follows the road, not a straight line', () => {
  const stops = [{ id: 1, name: 'a', lat: 23.80, lng: 90.40 }, { id: 2, name: 'b', lat: 23.80, lng: 90.41 }];
  const road = [[23.80, 90.40], [23.81, 90.40], [23.81, 90.41], [23.80, 90.41]]; // three sides of a square
  const { etas } = computeEtas(stops[0], stops, [], new Map(), road);
  assert.ok(Math.abs(etas.at(-1).meters - 3243) < 30, String(etas.at(-1).meters));
});

test('trip: first stop counts at departure, a stop between two fixes is not missed', () => {
  const trip = newTrip(0);
  assert.deepEqual(advanceTrip(trip, stops, { lat: 23.80, lng: 90.36, ts: 1000 }), []);
  assert.deepEqual(advanceTrip(trip, stops, { lat: 23.80, lng: 90.36, ts: 9000 }), []);
  const left = advanceTrip(trip, stops, { lat: 23.799, lng: 90.36, ts: 12000 });
  assert.deepEqual(left.map((p) => [p.stop.name, p.ts]), [['A', 9000]]);
  advanceTrip(trip, stops, { lat: 23.7915, lng: 90.36, ts: 100_000 });
  const passed = advanceTrip(trip, stops, { lat: 23.7885, lng: 90.36, ts: 110_000 }); // jumps over B
  assert.deepEqual(passed.map((p) => p.stop.name), ['B']);
});

test('timetable: nearest departure is matched, a far one is ignored', () => {
  const at = (h, m) => new Date(2026, 0, 5, h, m).getTime();
  assert.equal(matchSchedule(['07:00', '08:00'], at(8, 6)), at(8, 0));
  assert.equal(matchSchedule(['07:00'], at(11, 0)), null);
});

test('a trip started mid-route still gets its delay', () => {
  const at = (h, m) => new Date(2026, 0, 5, h, m).getTime();
  // Passes a stop at 08:16 that is usually 10 minutes after the 08:00 departure.
  assert.deepEqual(timetable(null, ['08:00'], at(8, 16), 600), { sched: at(8, 0), delay: 360 });
});

test('travel times need three trips and use the median', () => {
  const trip = (n, secs) => [{ bus_id: 1, trip: n, stop_id: 1, ts: 0 }, { bus_id: 1, trip: n, stop_id: 2, ts: secs * 1000 }];
  assert.equal(typicalTimes([...trip(1, 100), ...trip(2, 120)], 1).has(2), false);
  assert.equal(typicalTimes([...trip(1, 100), ...trip(2, 500), ...trip(3, 120)], 1).get(2), 120);
});

test('speed ignores stops and stays within limits', () => {
  assert.equal(chooseSpeed([{ speed: 0 }, { speed: 10 }]), 10);
  assert.equal(chooseSpeed([{ speed: 90 }]), 15);
});

// ---------- end-to-end ----------
const PORT = 3191;
const BASE = `http://localhost:${PORT}`;
let proc, tmp;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unibus-'));
  const env = { ...process.env, DB_FILE: path.join(tmp, 't.sqlite'), PORT: String(PORT), JWT_SECRET: 'test-secret', ROAD_URL: '' }; // tests stay offline
  execFileSync('node', ['src/seed.js'], { env, stdio: 'ignore' });
  proc = spawn('node', ['src/index.js'], { env, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const login = async (email) =>
  (await (await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'password123' }) })).json()).token;

const connect = (token) => new Promise((resolve, reject) => {
  const s = io(BASE, { auth: { token }, transports: ['websocket'] });
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
});

test('socket without a valid token is rejected', async () => {
  await assert.rejects(connect('garbage'));
});

test('driver location is broadcast to students with ETAs', async () => {
  const [dt, st] = [await login('driver@uni.test'), await login('student@uni.test')];
  const student = await connect(st);
  const driver = await connect(dt);
  const got = new Promise((resolve) => student.on('bus:update', resolve));
  const ack = await new Promise((r) => driver.emit('driver:location', { lat: 23.799, lng: 90.358, speed: 7 }, r));
  assert.equal(ack.ok, true);
  const u = await got;
  assert.equal(u.online, true);
  assert.ok(u.etas.length >= 1 && u.etas.every((e) => Number.isFinite(e.seconds)));
  student.close(); driver.close();
});

test('ending a trip shows the bus offline at once', async () => {
  const [dt, st] = [await login('driver@uni.test'), await login('student@uni.test')];
  const res = await fetch(`${BASE}/api/driver/stop`, { method: 'POST', headers: { authorization: `Bearer ${dt}` } });
  assert.equal(res.status, 200);
  const buses = await (await fetch(`${BASE}/api/buses`, { headers: { authorization: `Bearer ${st}` } })).json();
  assert.equal(buses[0].online, false);
});

test('each route has one depot, which everyone can see', async () => {
  const post = async (email) => fetch(`${BASE}/api/admin/routes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await login(email)}` },
    body: JSON.stringify({ name: 'Depot route', depot: { name: 'Main depot', lat: 23.8, lng: 90.36 } }),
  });
  assert.equal((await post('student@uni.test')).status, 403);
  assert.equal((await post('admin@uni.test')).status, 201);
  const list = await (await fetch(`${BASE}/api/depots`, { headers: { authorization: `Bearer ${await login('student@uni.test')}` } })).json();
  assert.deepEqual(list.map((d) => d.name), ['Main depot']);
});

test('an admin change is pushed to open screens', async () => {
  const student = await connect(await login('student@uni.test'));
  const pushed = new Promise((resolve) => student.once('config:changed', resolve));
  await fetch(`${BASE}/api/admin/routes`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await login('admin@uni.test')}` }, body: JSON.stringify({ name: 'Extra' }) });
  await pushed;
  student.close();
});

test('history keeps driver, bus and stop times; a driver sees only their own', async () => {
  const [dt, at, st] = [await login('driver@uni.test'), await login('admin@uni.test'), await login('student@uni.test')];
  const call = (p, token, body) => fetch(`${BASE}/api${p}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  const wait = () => new Promise((r) => setTimeout(r, 600));
  await call('/driver/stop', dt, {});
  await call('/driver/location', dt, { lat: 23.8069, lng: 90.3687 });
  await wait();
  await call('/driver/location', dt, { lat: 23.8053, lng: 90.3666 });
  await wait();
  await call('/driver/stop', dt, {});
  const date = new Date().toLocaleDateString('en-CA');
  const trips = await (await call(`/history?date=${date}`, at)).json();
  const trip = trips[0];
  assert.equal(trip.driver_name, 'Karim (Driver)');
  assert.equal(trip.plate, 'DHAKA-METRO-01');
  assert.ok(trip.ended);
  assert.deepEqual(trip.stops.map((s) => s.stop_name), ['Mirpur 10']);
  assert.ok((await (await call(`/history?date=${date}`, dt)).json()).length >= 1);
  assert.equal((await call(`/history?date=${date}`, st)).status, 403);
  assert.equal((await call('/history?date=bad', at)).status, 400);
});

test('full trip flow: route, instant start, live position, automatic finish', async () => {
  const [dt, at, st] = [await login('driver@uni.test'), await login('admin@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const pause = () => new Promise((r) => setTimeout(r, 600));
  const depot = { name: 'North depot', lat: 23.90, lng: 90.40 };
  const draft = { name: 'North', depot, stops: [{ name: 'Mid', lat: 23.89, lng: 90.40 }] };
  const campus = (await call('GET', '/campus', st)).data;
  assert.deepEqual([campus.lat, campus.lng], [23.87788, 90.31235]); // fixed
  const inId = (await call('POST', '/admin/routes', at, draft)).data.id;
  // A stop added later stays before the destination.
  await call('POST', `/admin/routes/${inId}/stops`, at, { name: 'Late stop', lat: 23.885, lng: 90.40 });
  const routes = (await call('GET', '/routes', st)).data;
  const route = routes.find((r) => r.id === inId);
  assert.deepEqual(route.stops.map((s) => s.name), ['North depot', 'Mid', 'Late stop', campus.name]);
  assert.ok(route.estimate.meters > 2000 && route.estimate.seconds > 300);
  assert.equal((await call('DELETE', `/admin/stops/${route.stops[0].id}`, at)).status, 400);
  // Dragging the path stores points on one leg; removing the stop at its end clears them.
  const viaUrl = `/admin/stops/${route.stops[0].id}/via`;
  assert.equal((await call('PUT', viaUrl, st, { via: [] })).status, 403);
  assert.equal((await call('PUT', viaUrl, at, { via: [[999, 0]] })).status, 400);
  assert.equal((await call('PUT', viaUrl, at, { via: [[23.895, 90.41]] })).status, 200);
  const first = async () => (await call('GET', '/routes', st)).data.find((r) => r.id === inId).stops[0];
  assert.deepEqual((await first()).via, [[23.895, 90.41]]);
  await call('POST', `/admin/routes/${inId}/stops`, at, { name: 'Extra', lat: 23.883, lng: 90.40 }); // another leg
  assert.equal((await first()).via.length, 1);
  await call('DELETE', `/admin/stops/${route.stops[1].id}`, at);
  assert.deepEqual((await first()).via, []);

  const body = { route_id: inId, bus_id: 1, driver_id: 2 };
  assert.equal((await call('POST', '/admin/trips', st, body)).status, 403);
  const trip = (await call('POST', '/admin/trips', at, body)).data;
  assert.equal((await call('POST', '/admin/trips', at, body)).status, 409);
  const bus = async () => (await call('GET', '/buses', st)).data.find((b) => b.busId === 1);
  let b = await bus();
  assert.deepEqual([b.trip.id, b.waiting, b.online, b.lat, b.routeId], [trip.id, true, false, 23.90, inId]);

  for (const lat of [23.90, 23.8985, 23.89]) { await call('POST', '/driver/location', dt, { lat, lng: 90.40 }); await pause(); }
  b = await bus();
  assert.deepEqual([b.waiting, b.online], [false, true]);
  assert.ok(Number.isFinite(b.delaySec) && b.trip.arrival > Date.now());
  const reached = (await call('GET', '/routes', st)).data.find((r) => r.id === inId).stops.filter((s) => b.passed.includes(s.id));
  assert.deepEqual(reached.map((s) => s.name), ['North depot']); // "Mid" was deleted above
  assert.deepEqual(b.done, [[23.90, 90.40], [23.89, 90.40]]); // the stretch driven
  assert.equal((await call('POST', '/driver/location', dt, { lat: 23.8899, lng: 90.40 })).data.trip, trip.id); // tells the app its trip is on
  await pause();
  assert.equal((await call('POST', '/driver/location', dt, campus)).data.trip, null); // at the university: over
  b = await bus();
  assert.deepEqual([b.trip, b.online], [null, false]);
  await pause();
  await call('POST', '/driver/location', dt, campus); // a late position does not reopen it
  assert.equal((await bus()).online, false);

  // An admin can end a trip early, and the bus can go straight out again.
  const second = (await call('POST', '/admin/trips', at, { ...body, direction: 'outgoing' })).data;
  // An outgoing trip waits at the university and heads for the depot.
  const back = await bus();
  assert.deepEqual([back.trip.direction, back.lat], ['outgoing', campus.lat]);
  assert.equal((await call('PATCH', '/admin/buses/1', at, { route_id: inId })).status, 409);
  assert.equal((await call('POST', `/admin/trips/${second.id}/end`, at)).status, 200);
  assert.equal((await call('POST', `/admin/trips/${second.id}/end`, at)).status, 404);
  assert.equal((await bus()).trip, null);
});

test('an admin registers a driver who can then log in', async () => {
  const at = await login('admin@uni.test');
  const create = async (token) => (await fetch(`${BASE}/api/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'New Driver', email: 'new.driver@uni.test', password: 'password123', role: 'driver' }) })).status;
  assert.equal(await create(await login('student@uni.test')), 403);
  assert.equal(await create(at), 201);
  assert.equal(await create(at), 409);
  const me = await (await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${await login('new.driver@uni.test')}` } })).json();
  assert.equal(me.role, 'driver');
});

test('a trip started part way marks only what was driven', async () => {
  const [dt, at] = [await login('driver@uni.test'), await login('admin@uni.test')];
  const call = async (method, p, token, body) => (await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })).json().catch(() => null);
  const pause = () => new Promise((r) => setTimeout(r, 600));
  const { id } = await call('POST', '/admin/routes', at, { name: 'Partial', depot: { name: 'Far depot', lat: 23.95, lng: 90.31235 }, stops: [{ name: 'One', lat: 23.93, lng: 90.31235 }, { name: 'Two', lat: 23.91, lng: 90.31235 }] });
  // Starting a dispatched trip also lifts the short pause after the previous one ended.
  await call('POST', '/admin/trips', at, { route_id: id, bus_id: 1, driver_id: 2 });
  for (const lat of [23.93, 23.92, 23.91]) { await call('POST', '/driver/location', dt, { lat, lng: 90.31235 }); await pause(); }
  const bus = (await call('GET', '/buses', at)).find((b) => b.busId === 1);
  const names = (await call('GET', '/routes', at)).find((r) => r.id === id).stops.filter((s) => bus.passed.includes(s.id)).map((s) => s.name);
  assert.deepEqual(names, ['One', 'Two']); // the depot was never visited
  assert.deepEqual(bus.done, [[23.93, 90.31235], [23.91, 90.31235]]);
  await call('POST', '/driver/stop', dt, {});
  assert.deepEqual((await call('GET', '/buses', at)).find((b) => b.busId === 1).passed, []); // cleared with the trip
});

test('an admin edits a saved route; stops keep their ids', async () => {
  const [at, st] = [await login('admin@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const { id } = (await call('POST', '/admin/routes', at, { name: 'Edit me', depot: { name: 'D', lat: 23.95, lng: 90.31 }, stops: [{ name: 'A', lat: 23.93, lng: 90.31 }, { name: 'B', lat: 23.91, lng: 90.31 }] })).data;
  const load = async () => (await call('GET', '/routes', st)).data.find((r) => r.id === id);
  const [d, a, b, uni] = (await load()).stops;
  // rename, reorder, move, remove none, add one
  const body = { name: 'Edited', color: '#16a34a', depot: d, stops: [{ ...b, name: 'B2', via: [] }, { ...a, lat: 23.94, via: [] }, { name: 'C', lat: 23.90, lng: 90.31 }] };
  assert.equal((await call('PUT', `/admin/routes/${id}`, st, body)).status, 403);
  assert.equal((await call('PUT', `/admin/routes/${id}`, at, body)).status, 200);
  const after = await load();
  assert.deepEqual([after.name, after.color], ['Edited', '#16a34a']);
  assert.deepEqual(after.stops.map((s) => s.name), ['D', 'B2', 'A', 'C', uni.name]);
  assert.deepEqual([after.stops[1].id, after.stops[2].id, after.stops[4].id], [b.id, a.id, uni.id]);
  assert.equal(after.stops[2].lat, 23.94);
  await call('PUT', `/admin/routes/${id}`, at, { ...body, stops: [] });
  assert.deepEqual((await load()).stops.map((s) => s.id), [d.id, uni.id]);
  // not while a bus is driving it
  const trip = (await call('POST', '/admin/trips', at, { route_id: id, bus_id: 1, driver_id: 2 })).data;
  assert.equal((await call('PUT', `/admin/routes/${id}`, at, body)).status, 409);
  assert.equal((await call('DELETE', `/admin/routes/${id}`, at)).status, 409);
  await call('POST', `/admin/trips/${trip.id}/end`, at);
  assert.equal((await call('DELETE', `/admin/routes/${id}`, at)).status, 204);
});

test('a trip can have its own stops and times; the board shows them to everyone', async () => {
  const [dt, at, st] = [await login('driver@uni.test'), await login('admin@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const { id } = (await call('POST', '/admin/routes', at, { name: 'Chandra', depot: { name: 'Chandra', lat: 23.95, lng: 90.31235 }, stops: [{ name: 'Zirani', lat: 23.93, lng: 90.31235, via: [[23.94, 90.315]] }] })).data;
  const route = async () => (await call('GET', '/routes', st)).data.find((r) => r.id === id).stops;
  const before = await route();
  assert.equal((await call('POST', '/admin/plan', st, { route_id: id, direction: 'incoming' })).status, 403);
  const usual = (await call('POST', '/admin/plan', at, { route_id: id, direction: 'outgoing' })).data;
  assert.equal(usual.custom, false);
  assert.deepEqual(usual.stops.map((s) => s.name), ['Manarat International University', 'Zirani', 'Chandra']);
  // Replace Zirani with another stop, for one outgoing trip.
  const changed = (await call('POST', '/admin/plan', at, { route_id: id, direction: 'outgoing', points: [before[0], { name: 'Polashbari', lat: 23.92, lng: 90.31235 }].map(({ via, ...p }) => ({ ...p, id: p.id })) })).data;
  assert.equal(changed.custom, true);
  assert.deepEqual(changed.stops.map((s) => Math.sign(s.id)), [1, -1, 1]);

  const t0 = Date.now();
  const stops = changed.stops.map(({ offset, ...s }, i) => ({ ...s, at: t0 + i * 600_000 }));
  const body = { route_id: id, bus_id: 1, driver_id: 2, direction: 'outgoing', stops, note: 'Road block', audience: 'students' };
  assert.equal((await call('POST', '/admin/trips', at, { ...body, stops: [...stops].reverse() })).status, 400);
  assert.equal((await call('PATCH', '/admin/users/2', at, { phone: 'abc' })).status, 400);
  assert.equal((await call('PATCH', '/admin/users/2', at, { phone: '01700000000' })).status, 200);
  const trip = (await call('POST', '/admin/trips', at, body)).data;
  const onBoard = async () => (await call('GET', '/board', st)).data.trips.find((t) => t.id === trip.id);
  const b = await onBoard();
  assert.deepEqual([b.active, b.custom, b.note, b.audience, b.driverPhone], [true, true, 'Road block', 'students', '01700000000']);
  assert.deepEqual(b.stops.map((s) => [s.name, s.at]), stops.map((s) => [s.name, s.at]));
  assert.deepEqual(await route(), before); // the route itself is untouched

  for (const lat of [23.87788, 23.885, 23.92]) { await call('POST', '/driver/location', dt, { lat, lng: 90.31235 }); await new Promise((r) => setTimeout(r, 600)); }
  const bus = (await call('GET', '/buses', st)).data.find((x) => x.busId === 1);
  assert.deepEqual(bus.passed, [stops[0].id, stops[1].id]);
  assert.equal(bus.etas.at(-1).name, 'Chandra');
  await call('POST', `/admin/trips/${trip.id}/end`, at);
  assert.equal((await onBoard()).active, false);
  assert.equal((await call('POST', '/admin/plan', at, { route_id: id, direction: 'outgoing' })).data.last.audience, 'students');
});

test('notices reach everyone, only an admin writes them', async () => {
  const [at, st] = [await login('admin@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  assert.equal((await call('POST', '/admin/notices', st, { text: 'x' })).status, 403);
  const { id } = (await call('POST', '/admin/notices', at, { text: 'চন্দ্রা রুট: সকাল ৭টায় ছাড়বে' })).data;
  assert.equal((await call('GET', '/board', st)).data.notices[0].text, 'চন্দ্রা রুট: সকাল ৭টায় ছাড়বে');
  assert.equal((await call('DELETE', `/admin/notices/${id}`, at)).status, 204);
});

test('a driver chooses a free bus and reports its status', async () => {
  const [at, dt, st] = [await login('admin@uni.test'), await login('driver@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const bus = async () => (await call('GET', '/buses', st)).data.find((b) => b.busId === 1);
  const { id: route_id } = (await call('POST', '/admin/routes', at, { name: 'Self', depot: { name: 'Depot', lat: 23.95, lng: 90.31235 }, stops: [] })).data;
  const ride = { route_id, bus_id: 1, direction: 'incoming' };
  assert.equal((await call('POST', '/driver/trips', st, ride)).status, 403);
  const { id } = (await call('POST', '/driver/trips', dt, ride)).data;
  assert.deepEqual([(await bus()).trip.id, (await bus()).trip.self, (await bus()).driverId], [id, true, 2]);
  assert.equal((await call('POST', '/driver/trips', dt, ride)).status, 409); // one ride at a time
  assert.equal((await call('GET', '/board', st)).data.trips.find((t) => t.id === id).self, true);

  assert.equal((await call('POST', '/driver/status', st, { status: 'full' })).status, 403);
  assert.equal((await call('POST', '/driver/status', dt, { status: 'flying' })).status, 400);
  await call('POST', '/driver/location', dt, { lat: 23.94, lng: 90.31235, speed: 9 });
  await call('POST', '/driver/status', dt, { status: 'full' });
  assert.equal((await bus()).status, 'full');
  assert.ok((await bus()).etas.length);
  await call('POST', '/driver/status', dt, { status: 'broken' });
  assert.deepEqual((await bus()).etas, []); // students must not wait for it
  await call('POST', '/driver/stop', dt);
  assert.equal((await bus()).status, 'broken');
  assert.equal((await call('POST', '/driver/trips', dt, ride)).status, 409);
  assert.equal((await call('PATCH', '/admin/buses/1', at, { status: null })).status, 200);
  assert.equal((await call('POST', '/driver/trips', dt, ride)).status, 201);
  await call('POST', '/driver/status', dt, { status: 'full' });
  await call('POST', '/driver/stop', dt);
  assert.equal((await bus()).status, null); // an ended trip is no longer full
});

test('pause, early end and resume; the trip ends by itself within 100 m of the last stop', async () => {
  const [at, dt, st] = [await login('admin@uni.test'), await login('driver@uni.test'), await login('student@uni.test')];
  const call = async (method, p, token, body) => {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const bus = async () => (await call('GET', '/buses', st)).data.find((b) => b.busId === 1);
  const at_ = async (lat) => { const r = await call('POST', '/driver/location', dt, { lat, lng: 90.31235, speed: 9 }); await new Promise((r2) => setTimeout(r2, 700)); return r.status === 429 ? at_(lat) : r.data?.trip; };
  const { id: route_id } = (await call('POST', '/admin/routes', at, { name: 'Pause', depot: { name: 'Depot', lat: 23.95, lng: 90.31235 }, stops: [{ name: 'Half', lat: 23.91, lng: 90.31235 }] })).data;
  const { id } = (await call('POST', '/admin/trips', at, { route_id, bus_id: 1, driver_id: 2 })).data;
  for (const lat of [23.95, 23.94, 23.91]) assert.equal(await at_(lat), id);
  const before = (await bus()).passed;
  assert.equal(before.length, 2);

  assert.equal((await call('POST', '/driver/pause', dt, { paused: true })).status, 200);
  assert.deepEqual([(await bus()).paused, (await bus()).online, (await bus()).trip.id], [true, false, id]);
  await at_(23.909); // was already on its way: the break stays
  assert.equal((await bus()).paused, true);
  await call('POST', '/driver/pause', dt, { paused: false });
  await at_(23.908);
  assert.deepEqual([(await bus()).paused, (await bus()).online], [false, true]);

  await call('POST', '/driver/stop', dt, { trip: id + 50 }); // about another trip
  assert.equal((await bus()).trip.id, id);
  await call('POST', '/driver/stop', dt, { trip: id });
  assert.equal((await bus()).trip, null);
  assert.equal((await call('GET', '/me', dt)).data.resume.id, id);
  assert.equal((await call('POST', '/driver/resume', dt)).data.id, id);
  assert.deepEqual([(await bus()).trip.id, (await bus()).passed], [id, before]); // nothing is forgotten
  assert.equal((await call('GET', '/me', dt)).data.resume, null);

  assert.equal(await at_(23.87788 + 0.0015), id);   // 167 m before the university
  assert.equal(await at_(23.87788 + 0.0008), null); // 89 m
  assert.equal((await call('GET', '/me', dt)).data.resume, null); // arrived: nothing to go on with
  const day = new Date().toLocaleDateString('en-CA');
  assert.equal((await call('GET', `/board?date=${day}`, st)).data.trips.find((t) => t.id === id).endReason, 'arrived');
  assert.deepEqual((await call('GET', '/board?date=2020-01-01', st)).data.trips, []);

  // Outgoing: standing at the university must not end it, the depot does.
  const out = (await call('POST', '/admin/trips', at, { route_id, bus_id: 1, driver_id: 2, direction: 'outgoing' })).data.id;
  for (const lat of [23.87788, 23.885, 23.94]) assert.equal(await at_(lat), out);
  assert.equal(await at_(23.9495), null);
  // The admin ending a trip is final.
  const third = (await call('POST', '/admin/trips', at, { route_id, bus_id: 1, driver_id: 2 })).data.id;
  await at_(23.94);
  await call('POST', `/admin/trips/${third}/end`, at);
  assert.equal((await call('POST', '/driver/resume', dt)).status, 404);
});

test('a bus keeps its icon and defaults, whatever its trips do', async () => {
  const at = await login('admin@uni.test');
  const call = async (method, p, body) => { const res = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${at}` }, body: body && JSON.stringify(body) }); return { status: res.status, data: await res.json().catch(() => null) }; };
  const bus = async () => (await call('GET', '/buses')).data.find((b) => b.busId === 1);
  const { id } = (await call('POST', '/admin/routes', { name: 'Usual', depot: { name: 'D', lat: 23.95, lng: 90.31235 } })).data;
  assert.equal((await call('PATCH', '/admin/buses/1', { icon: 'rocket' })).status, 400);
  assert.equal((await call('PATCH', '/admin/buses/1', { icon: 'mini', default_route_id: id, default_driver_id: null })).status, 200);
  const b = await bus();
  assert.deepEqual([b.icon, b.defaultRouteId, b.defaultDriverId], ['mini', id, null]);
  await call('DELETE', `/admin/routes/${id}`);
  assert.equal((await bus()).defaultRouteId, null); // gone: the trip form leaves it blank
});

test('a student cannot publish bus locations', async () => {
  const student = await connect(await login('student@uni.test'));
  const ack = await new Promise((r) => student.emit('driver:location', { lat: 1, lng: 1 }, r));
  assert.equal(ack.error, 'forbidden');
  student.close();
});

test('invalid coordinates are rejected', async () => {
  const driver = await connect(await login('driver@uni.test'));
  const ack = await new Promise((r) => driver.emit('driver:location', { lat: 999, lng: 0 }, r));
  assert.equal(ack.error, 'invalid');
  driver.close();
});

test('students cannot self-register as admin, and admin API is protected', async () => {
  const res = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Evil', email: 'e@x.test', password: 'longenough1', role: 'admin' }) });
  const body = await res.json();
  assert.equal(body.user.role, 'student');
  const r2 = await fetch(`${BASE}/api/admin/users`, { headers: { authorization: `Bearer ${body.token}` } });
  assert.equal(r2.status, 403);
});

test('a phone that was offline sends everything later, once, with the right times', async () => {
  const [dt, at] = [await login('driver@uni.test'), await login('admin@uni.test')];
  const call = async (method, p, token, body) => (await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })).json().catch(() => null);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await call('POST', '/driver/stop', dt, {});
  const route = (await call('GET', '/routes', at)).find((r) => r.name === 'North');
  const me = await call('GET', '/me', dt);
  const free = (await call('POST', '/admin/buses', at, { name: 'Bus 9', plate: 'SYNC-9' })).id;
  const made = await call('POST', '/admin/trips', at, { route_id: route.id, bus_id: free, driver_id: me.id, direction: 'incoming' });
  assert.ok(made.id, JSON.stringify(made));
  await wait(1500);
  const skew = -3_600_000; // the phone clock is an hour slow
  const t0 = Date.now() + skew - 1200;
  const fix = (i, k) => ({ k: 'fix', trip: made.id, ts: t0 + i * 300, lat: 23.90 - k * 0.001, lng: 90.40, speed: 8, accuracy: 10 });
  const items = [fix(0, 0), fix(1, 1), { k: 'net_lost', trip: made.id, ts: t0 + 400 }, { k: 'status', trip: made.id, ts: t0 + 500, value: 'full' }, fix(2, 2), { k: 'end', trip: made.id, ts: t0 + 900 }, { k: 'fix', trip: 999999, ts: t0, lat: 1, lng: 1 }, null];
  const send = () => call('POST', '/driver/sync', dt, { sentAt: Date.now() + skew, items });
  assert.deepEqual(await send(), { ok: true, trip: null });
  assert.deepEqual(await send(), { ok: true, trip: null }); // the answer got lost and the phone tries again
  await wait(300);
  const date = new Date().toLocaleDateString('en-CA');
  const trip = (await call('GET', `/history?date=${date}`, at)).find((x) => x.plate === 'SYNC-9');
  assert.equal(trip.topSpeed, 8);

  // Only what tells something is stored: standing still and short hops are left out.
  const db = new (await import('better-sqlite3')).default(path.join(tmp, 't.sqlite'), { readonly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trip_path WHERE trip_id = ?').get(made.id).n, 2); // three points 111 m apart: the first, and the third 222 m on
  db.close();
  assert.deepEqual(trip.events.map((e) => e.type), ['net_lost', 'status', 'end']);
  assert.ok(Math.abs(trip.ended - Date.now()) < 10_000, 'times are the server\'s, not the slow phone\'s');
});

test('a student says they are waiting: everyone sees the number, not the name, until a bus comes', async () => {
  const [st, at] = [await login('student@uni.test'), await login('admin@uni.test')];
  const call = async (method, p, token, body) => { const r = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
  const stop = (await call('GET', '/routes', st)).data.find((r) => r.name === 'North').stops[0];
  const screen = await connect(at);
  const next = () => new Promise((resolve) => screen.once('waiting', resolve));
  await next();
  let told = next();
  assert.equal((await call('POST', '/waiting', st, { stopId: stop.id })).status, 200);
  assert.deepEqual(await told, { [stop.id]: 1 });
  assert.equal((await call('GET', '/waiting', st)).data.stopId, stop.id);
  assert.equal((await call('POST', '/waiting', st, { stopId: 999999 })).status, 404);
  assert.equal((await call('POST', '/waiting', at, { stopId: stop.id })).status, 403);
  told = next();
  await call('POST', '/waiting', st, { stopId: null });
  assert.deepEqual(await told, {});
  screen.close();
});

test('a trip from the university shows the admin\'s path backwards; a driver can report a jam', async () => {
  const { cachedRoad } = await import('../src/roads.js');
  assert.equal(typeof cachedRoad, 'function');
  const [dt, at] = [await login('driver@uni.test'), await login('admin@uni.test')];
  const call = async (method, p, token, body) => { const r = await fetch(`${BASE}/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
  await call('POST', '/driver/stop', dt, {});
  const me = (await call('GET', '/me', dt)).data;
  const route = (await call('GET', '/routes', at)).data.find((r) => r.name === 'North');
  const bus = (await call('POST', '/admin/buses', at, { name: 'Bus R', plate: 'REPORT-1' })).data.id;
  assert.equal((await call('POST', '/driver/report', dt, { kind: 'jam' })).status, 409);
  assert.equal((await call('POST', '/admin/trips', at, { route_id: route.id, bus_id: bus, driver_id: me.id, direction: 'incoming' })).status, 201);
  const view = async () => (await call('GET', '/buses', at)).data.find((b) => b.busId === bus);
  assert.equal((await call('POST', '/driver/report', dt, { kind: 'jam' })).status, 200);
  assert.equal((await view()).report.kind, 'jam');
  await call('POST', '/driver/report', dt, { kind: null });
  assert.equal((await view()).report, null);
  await call('POST', '/driver/stop', dt, {});
});
