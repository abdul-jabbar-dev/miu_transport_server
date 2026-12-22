import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { rateLimit } from 'express-rate-limit';
import { all, get, run, isDuplicate, isPg } from './db.js';
import { signToken, requireAuth, forgetSessions, createAccount, useSupabase, SUPABASE_URL, SUPABASE_KEY } from './auth.js';
import { snapshot, busForDriver, busFor, reload, estimate, activeTrip, resetBus, closeTrip, makePlan, numberStops, isCustom, parsePlan, setStatus, setPaused, reopen, stopsFor, hasStop, setReport } from './tracking.js';
import { setWaiting, waitingAt } from './waiting.js';
import * as riders from './riders.js';
import { sync, live, MAX_ITEMS } from './sync.js';
import { roadPath, roadSoon, isCurrent, withVia, waypoints } from './roads.js';
import { haversine, CAMPUS } from './geo.js';
import { addLog, getLogs, clearLogs } from './logs.js';

export const api = express.Router();
const admin = requireAuth(['admin']);
const anyUser = requireAuth();

const parse = (schema, body, res) => {
  const r = schema.safeParse(body);
  if (!r.success) {
    res.status(400).json({ error: 'Invalid input', details: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    return null;
  }
  return r.data;
};

/** After an admin change: refresh the server's memory and tell open screens. */
async function changed(req) {
  await reload();
  forgetSessions();
  const io = req.app.get('io');
  io?.emit('config:changed');
  io?.emit('buses:snapshot', snapshot());
}

const insert = async (sql, ...params) => (await get(`${sql} RETURNING id`, ...params)).id;
const coordinates = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };
const name80 = z.string().trim().min(1).max(80);
// '' removes the number.
const phone = z.string().trim().regex(/^(\+?[\d -]{6,20})?$/, 'Enter a valid phone number');
const optionalId = z.number().int().nullable().optional();

api.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(400).json({ error: 'Invalid id' })));

// The university's permanent campus in Ashulia. One end of every route; not editable in the app.

// ---------- config and auth ----------
const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email().max(120),
  password: z.string().min(8).max(100),
});

// The web app asks which sign-in to use. The publishable key is meant to be public.
api.get('/config', (_req, res) => res.json(useSupabase ? { auth: 'supabase', url: SUPABASE_URL, key: SUPABASE_KEY } : { auth: 'local' }));

const localOnly = (_req, res, next) => (useSupabase ? res.status(400).json({ error: 'Accounts are managed by Supabase' }) : next());

// Self-registration creates STUDENTS only. An admin grants other roles.
async function createUser(d, role) {
  if (await get('SELECT 1 AS x FROM users WHERE email = ?', d.email)) return null;
  return insert('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)', d.name, d.email, bcrypt.hashSync(d.password, 10), role);
}

api.post('/auth/register', localOnly, async (req, res) => {
  const d = parse(registerSchema, req.body, res);
  if (!d) return;
  const id = await createUser(d, 'student');
  if (id == null) return res.status(409).json({ error: 'Email already registered' });
  const user = { id, name: d.name, role: 'student' };
  res.status(201).json({ token: signToken(user), user });
});

api.post('/auth/login', localOnly, async (req, res) => {
  const d = parse(z.object({ email: z.string().trim().toLowerCase(), password: z.string() }), req.body, res);
  if (!d) return;
  const row = await get('SELECT * FROM users WHERE email = ?', d.email);
  if (!row?.password_hash || !bcrypt.compareSync(d.password, row.password_hash)) return res.status(401).json({ error: 'Wrong email or password' });
  const user = { id: row.id, name: row.name, role: row.role, developer: !!row.developer };
  res.json({ token: signToken(user), user });
});

const RESUME_MS = 3 * 3_600_000;
/** The trip this driver ended before its last stop, while it can still go on; else null. */
async function lastEnded(driverId) {
  const d = await get(`SELECT d.*, r.name AS route_name, b.name AS bus_name FROM dispatches d JOIN routes r ON r.id = d.route_id JOIN buses b ON b.id = d.bus_id
    WHERE d.driver_id = ? ORDER BY d.id DESC LIMIT 1`, driverId);
  return d?.ended_at && d.end_reason === 'driver' && Date.now() - d.ended_at < RESUME_MS ? d : null;
}

api.get('/me', anyUser, async (req, res) => {
  const out = { ...req.user, developer: !!req.user.developer };
  // The type (student or faculty) is set by an admin, so it is read fresh and never trusted from the phone.
  const row = await get('SELECT * FROM users WHERE id = ?', req.user.id);
  out.faculty = !!row?.faculty;
  out.email = row?.email ?? null;
  out.phone = row?.phone ?? null;
  out.studentId = row?.student_id ?? null;
  out.avatarUrl = row?.avatar_url ?? null;
  if (req.user.role === 'driver') {
    out.bus = busForDriver(req.user.id) || null;
    const usual = snapshot().find((b) => b.defaultDriverId === req.user.id);
    out.usual = usual ? { busId: usual.busId, routeId: usual.defaultRouteId } : null;
    const last = await lastEnded(req.user.id);
    out.resume = last ? { id: last.id, routeName: last.route_name, busName: last.bus_name, endedAt: last.ended_at } : null;
  }
  res.json(out);
});

// What a person says about themselves. A student must have an ID, faculty must have a phone number; a picture address (https) is optional.
// The ID is shown to everyone on the bus and at the stop, so one ID belongs to one account.
const ID = /^[A-Z0-9-]{4,20}$/;
api.patch('/me', requireAuth(['student']), async (req, res) => {
  const d = parse(z.object({
    studentId: z.string().trim().toUpperCase().regex(ID, 'Enter your ID, for example 2630CSE50466').optional(),
    phone: z.string().trim().regex(/^\+?[\d -]{6,20}$/, 'Enter a valid phone number').optional(),
    avatarUrl: z.union([z.literal(''), z.string().trim().max(300).regex(/^https:\/\/\S{3,}$/, 'The picture address must start with https://')]).optional(),
  }), req.body, res);
  if (!d) return;
  const row = await get('SELECT * FROM users WHERE id = ?', req.user.id);
  const studentId = d.studentId ?? row.student_id, phone = d.phone ?? row.phone;
  if (!row.faculty && !studentId) return res.status(400).json({ error: 'Enter your student ID' });
  if (row.faculty && !phone) return res.status(400).json({ error: 'Enter your phone number' });
  if (d.studentId && (await get('SELECT id FROM users WHERE student_id = ? AND id <> ?', d.studentId, req.user.id))) return res.status(409).json({ error: 'This ID is already used by another account' });
  await run('UPDATE users SET student_id = ?, phone = ?, avatar_url = ? WHERE id = ?', studentId ?? null, phone ?? null, d.avatarUrl === undefined ? row.avatar_url : d.avatarUrl || null, req.user.id);
  res.json({ ok: true });
});

async function roadSoonAndNotify(pts, req) {
  const path = await roadSoon(pts);
  // Sent nothing, or an older path: when the right one arrives, every screen loads it, so that all show the same.
  if (pts.length >= 2 && !isCurrent(pts)) {
    roadPath(pts).then(() => {
      if (isCurrent(pts)) req.app.get('io')?.emit('config:changed');
    }).catch(() => {});
  }
  return path;
}

// ---------- read (any logged-in user) ----------
api.get('/routes', anyUser, async (req, res) => {
  const [routes, stops, schedules] = await Promise.all([
    all('SELECT * FROM routes ORDER BY name'),
    all('SELECT * FROM stops ORDER BY route_id, seq'),
    all('SELECT * FROM schedules ORDER BY route_id, departure'),
  ]);
  res.json(await Promise.all(routes.map(async (r) => {
    const own = stops.filter((s) => s.route_id === r.id).map(withVia);
    return {
      ...r,
      estimate: estimate(r.id),
      stops: own,
      path: await roadSoonAndNotify(waypoints(own), req), // null => fallback until background fetch finishes
      back: await roadSoonAndNotify(waypoints(stopsFor(r.id, 'outgoing')), req), // the same path, from the university
      schedules: schedules.filter((s) => s.route_id === r.id),
    };
  })));
});

// Road path for a route that is still being drawn.
api.post('/admin/road', admin, async (req, res) => {
  const d = parse(z.object({ points: z.array(z.object({ ...coordinates, through: z.boolean().optional() })).min(2).max(200) }), req.body, res);
  if (d) res.json({ path: await roadPath(d.points) });
});

api.get('/campus', anyUser, async (_req, res) => res.json(CAMPUS));
// A route has one depot: its first stop.
api.get('/depots', anyUser, async (_req, res) => {
  const rows = await all(`SELECT s.id, s.name, s.lat, s.lng FROM stops s JOIN routes r ON r.id = s.route_id
    WHERE r.direction = 'incoming' AND s.seq = (SELECT MIN(seq) FROM stops WHERE route_id = r.id) ORDER BY s.name`);
  res.json([...new Map(rows.map((d) => [`${d.name}|${d.lat}|${d.lng}`, d])).values()]);
});
api.get('/buses', anyUser, (_req, res) => res.json(snapshot()));

// ---------- dashboard ----------
// Trips since midnight, and any planned ahead or still running, with the stops and times each really has.
api.get('/board', anyUser, async (req, res) => {
  const q = parse(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query, res);
  if (!q) return;
  const day = q.date ? new Date(`${q.date}T00:00:00`) : new Date(new Date().setHours(0, 0, 0, 0));
  if (Number.isNaN(day.getTime())) return res.status(400).json({ error: 'Invalid date' });
  const from = day.getTime(), to = new Date(day).setDate(day.getDate() + 1);
  const [rows, notices] = await Promise.all([
    all(`SELECT d.*, u.name AS driver_name, u.phone AS driver_phone, b.name AS bus_name, b.plate, r.name AS route_name, r.color
      FROM dispatches d JOIN users u ON u.id = d.driver_id JOIN buses b ON b.id = d.bus_id JOIN routes r ON r.id = d.route_id
      WHERE ${q.date ? 'd.start_at >= ? AND d.start_at < ?' : 'd.start_at >= ? OR d.ended_at IS NULL'} ORDER BY d.start_at`, ...(q.date ? [from, to] : [from])),
    all('SELECT n.id, n.text, n.route_id, n.created_at, r.name AS route_name FROM notices n LEFT JOIN routes r ON r.id = n.route_id ORDER BY n.created_at DESC LIMIT 20'),
  ]);
  const trips = await Promise.all(rows.map(async (d) => {
    const plan = parsePlan(d.plan) ?? makePlan(d.route_id, d.direction, CAMPUS); // trips from before plans existed
    return {
      id: d.id, busId: d.bus_id, routeId: d.route_id, direction: d.direction,
      routeName: d.route_name, color: d.color, busName: d.bus_name, plate: d.plate,
      mine: d.driver_id === req.user.id,
      driverName: d.driver_name, driverPhone: d.driver_phone,
      startAt: d.start_at, expectedEnd: d.expected_end, endedAt: d.ended_at, endReason: d.end_reason,
      active: activeTrip(d.bus_id)?.id === d.id,
      audience: plan.audience ?? 'all', custom: !!plan.custom, self: !!plan.self, note: plan.note ?? '',
      stops: plan.stops.map((s) => ({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, via: s.via, at: s.at ?? d.start_at + (s.offset ?? 0) * 1000 })),
      path: await roadSoonAndNotify(waypoints(plan.stops), req),
    };
  }));
  res.json({ trips, notices });
});

api.post('/admin/notices', admin, async (req, res) => {
  const d = parse(z.object({ text: z.string().trim().min(1).max(1500), route_id: optionalId }), req.body, res);
  if (!d) return;
  const id = await insert('INSERT INTO notices (text,route_id,created_at) VALUES (?,?,?)', d.text, d.route_id ?? null, Date.now());
  await changed(req);
  res.status(201).json({ id });
});

// ---------- trip history ----------
// Admins see every trip, a driver only their own.
api.get('/history', requireAuth(['admin', 'driver']), async (req, res) => {
  const d = parse(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.query, res);
  if (!d) return;
  const from = new Date(`${d.date}T00:00:00`);
  if (Number.isNaN(from.getTime())) return res.status(400).json({ error: 'Invalid date' });
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  const range = [from.getTime(), to.getTime()];
  const own = req.user.role === 'driver';
  const [trips, stops] = await Promise.all([
    all(`SELECT * FROM trip_log WHERE started >= ? AND started < ?${own ? ' AND driver_id = ?' : ''} ORDER BY started DESC`, ...range, ...(own ? [req.user.id] : [])),
    all('SELECT * FROM stop_log WHERE started >= ? AND started < ? ORDER BY ts', ...range),
  ]);
  // Speed and positions from the phone's own record, and what happened on the way.
  const events = await all('SELECT bus_id, ts, type, value FROM trip_events WHERE ts >= ? AND ts < ? ORDER BY ts', range[0], range[1] + 86_400_000);
  res.json(await Promise.all(trips.map(async (t) => {
    const until = (t.ended ?? t.last_seen) + 60_000;
    const speed = await get('SELECT MAX(speed) AS top FROM trip_path WHERE bus_id = ? AND ts BETWEEN ? AND ?', t.bus_id, t.started - 60_000, until);
    return {
      ...t,
      stops: stops.filter((s) => s.bus_id === t.bus_id && s.started === t.started),
      events: events.filter((e) => e.bus_id === t.bus_id && e.ts >= t.started - 60_000 && e.ts <= until),
      topSpeed: speed.top,
    };
  })));
});

// ---------- developer logs (no nav link; /developer-log in the web app) ----------
const logSchema = z.object({
  source: z.enum(['web', 'driver-app', 'student-app', 'api', 'server']).default('web'),
  level: z.enum(['error', 'warn']).default('error'),
  message: z.string().trim().min(1).max(500),
  detail: z.string().max(2000).optional(),
  route: z.string().max(200).optional(),
  user: z.string().max(120).optional(),
});

api.post('/logs', (req, res) => {
  const d = parse(logSchema, req.body, res);
  if (!d) return;
  addLog(d);
  res.status(201).json({ ok: true });
});

api.get('/admin/logs', admin, (req, res) => {
  const source = typeof req.query.source === 'string' ? req.query.source : 'all';
  res.json({ logs: getLogs({ source }) });
});

api.delete('/admin/logs', admin, (_req, res) => {
  clearLogs();
  res.status(204).end();
});

// ---------- admin: users ----------
const roleSchema = z.enum(['driver', 'admin', 'student']);

// SELECT *: a database that has not got the `faculty` column yet (run npm run db:setup) must still list its users.
api.get('/admin/users', admin, async (_req, res) => res.json((await all('SELECT * FROM users ORDER BY id')).map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone, faculty: !!u.faculty, studentId: u.student_id ?? null }))));

api.post('/admin/users', admin, async (req, res) => {
  const d = parse(registerSchema.extend({ role: roleSchema, phone: phone.optional() }), req.body, res);
  if (!d) return;
  const taken = () => res.status(409).json({ error: 'Email already registered. Change that person’s role in the list instead.' });
  let id;
  if (useSupabase) {
    if (await get('SELECT 1 AS x FROM users WHERE email = ?', d.email)) return taken();
    const authId = await createAccount(d.name, d.email, d.password);
    if (!authId) return taken();
    id = await insert("INSERT INTO users (name,email,password_hash,role,auth_id) VALUES (?,?,'',?,?)", d.name, d.email, d.role, authId);
  } else {
    id = await createUser(d, d.role);
    if (id == null) return taken();
  }
  if (d.phone) await run('UPDATE users SET phone = ? WHERE id = ?', d.phone, id);
  await changed(req);
  res.status(201).json({ id });
});

api.patch('/admin/users/:id', admin, async (req, res) => {
  const d = parse(z.object({ role: roleSchema.optional(), phone: phone.optional(), faculty: z.boolean().optional() }), req.body, res);
  if (!d) return;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || !(await get('SELECT id FROM users WHERE id = ?', id))) return res.status(404).json({ error: 'User not found' });
  if (d.role && id === req.user.id) return res.status(400).json({ error: "You can't change your own role" });
  if (d.role) await run('UPDATE users SET role = ? WHERE id = ?', d.role, req.params.id);
  if (d.phone !== undefined) await run('UPDATE users SET phone = ? WHERE id = ?', d.phone || null, req.params.id);
  if (d.faculty !== undefined) await run('UPDATE users SET faculty = ? WHERE id = ?', isPg ? d.faculty : Number(d.faculty), req.params.id);
  await changed(req);
  res.json({ ok: true });
});

api.delete('/admin/users/:id', admin, async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: "You can't delete yourself" });
  await run('DELETE FROM users WHERE id = ?', req.params.id);
  await changed(req);
  res.status(204).end();
});

// ---------- admin: routes / stops / schedules / depots ----------
const remove = (table) => async (req, res) => {
  await run(`DELETE FROM ${table} WHERE id = ?`, req.params.id);
  await changed(req);
  res.status(204).end();
};
// A route cannot change under a bus that is on a trip.
async function busy(req, res) {
  if (!(await get('SELECT 1 AS x FROM dispatches WHERE route_id = ? AND ended_at IS NULL', req.params.id))) return false;
  res.status(409).json({ error: 'A trip is running on this route. End the trip first.' });
  return true;
}
api.delete('/admin/routes/:id', admin, async (req, res) => {
  if (!(await busy(req, res))) await remove('routes')(req, res);
});
api.delete('/admin/schedules/:id', admin, remove('schedules'));
api.delete('/admin/buses/:id', admin, remove('buses'));
api.delete('/admin/notices/:id', admin, remove('notices'));

const viaList = z.array(z.tuple([coordinates.lat, coordinates.lng])).max(30);
const place = z.object({ name: name80, ...coordinates });
const routePoint = place.extend({ via: viaList.optional() });
const needsSetup = 'Run "npm run db:setup" once to enable path dragging';
const clearVia = (routeId, seq) => run('UPDATE stops SET via = NULL WHERE route_id = ? AND seq = ?', routeId, seq).catch(() => {}); // no column yet: nothing to clear

// Dragged points between this stop and the next one.
api.put('/admin/stops/:id/via', admin, async (req, res) => {
  const d = parse(z.object({ via: viaList }), req.body, res);
  if (!d) return;
  try {
    await run('UPDATE stops SET via = ? WHERE id = ?', d.via.length ? JSON.stringify(d.via) : null, req.params.id);
  } catch (e) {
    if (!/column.*via|via.*column/i.test(e.message)) throw e;
    return res.status(400).json({ error: needsSetup });
  }
  await changed(req);
  res.json({ ok: true });
});

// Save an edited route. Stops keep their ids, so students' chosen stops and learned travel times survive.
api.put('/admin/routes/:id', admin, async (req, res) => {
  const point = routePoint.extend({ id: z.number().int().optional() });
  const d = parse(z.object({
    name: name80,
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    depot: point,
    stops: z.array(point).max(60),
  }), req.body, res);
  if (!d || !(await routeExists(req, res)) || (await busy(req, res))) return;
  const old = await all('SELECT id, lat, lng FROM stops WHERE route_id = ? ORDER BY seq', req.params.id);
  const points = [d.depot, ...d.stops];
  const last = old.at(-1); // the old university stop, unless the editor kept it as an ordinary stop
  const university = last && haversine(last, CAMPUS) < 200 && !points.some((p) => p.id === last.id) ? last.id : undefined;
  points.push({ ...CAMPUS, id: university });
  if (points.some((p) => p.via?.length)) {
    try { await all('SELECT via FROM stops LIMIT 1'); } catch { return res.status(400).json({ error: needsSetup }); }
  }

  const mine = new Set(old.map((s) => s.id));
  const kept = new Set();
  for (const [i, p] of points.entries()) {
    let id = p.id;
    if (mine.has(id) && !kept.has(id)) await run('UPDATE stops SET name = ?, lat = ?, lng = ?, seq = ? WHERE id = ?', p.name, p.lat, p.lng, i + 1, id);
    else id = await insert('INSERT INTO stops (route_id,name,lat,lng,seq) VALUES (?,?,?,?,?)', req.params.id, p.name, p.lat, p.lng, i + 1);
    kept.add(id);
    const via = p.via?.length ? JSON.stringify(p.via) : null;
    await run('UPDATE stops SET via = ? WHERE id = ?', via, id).catch((e) => { if (via) throw e; });
  }
  for (const id of mine) if (!kept.has(id)) await run('DELETE FROM stops WHERE id = ?', id);
  await run("UPDATE routes SET name = ?, color = ?, direction = 'incoming' WHERE id = ?", d.name, d.color, req.params.id);
  await changed(req);
  res.json({ ok: true });
});

// With a depot, the whole route is made at once: depot -> stops -> university. Trips choose which way to drive it.
api.post('/admin/routes', admin, async (req, res) => {
  const d = parse(z.object({
    name: name80,
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#2563eb'),
    depot: routePoint.optional(),
    stops: z.array(routePoint).max(60).default([]),
  }), req.body, res);
  if (!d) return;
  const points = d.depot ? [d.depot, ...d.stops, CAMPUS] : [];
  const id = await insert('INSERT INTO routes (name,color,direction) VALUES (?,?,?)', d.name, d.color, d.depot ? 'incoming' : null); // 'incoming' marks fixed depot and university ends
  try {
    if (points.length) {
      await run(`INSERT INTO stops (route_id,name,lat,lng,seq) VALUES ${points.map(() => '(?,?,?,?,?)').join(',')}`,
        ...points.flatMap((p, i) => [id, p.name, p.lat, p.lng, i + 1]));
      for (const [i, p] of points.entries()) {
        if (p.via?.length) await run('UPDATE stops SET via = ? WHERE route_id = ? AND seq = ?', JSON.stringify(p.via), id, i + 1);
      }
    }
  } catch (e) {
    await run('DELETE FROM routes WHERE id = ?', id); // never leave half a route behind
    throw e;
  }
  await changed(req);
  res.status(201).json({ id });
});

// The depot and the university are the fixed ends of a route with a direction.
api.delete('/admin/stops/:id', admin, async (req, res) => {
  const s = await get(`SELECT s.seq, s.route_id, r.direction, (SELECT MIN(seq) FROM stops WHERE route_id = r.id) AS first, (SELECT MAX(seq) FROM stops WHERE route_id = r.id) AS last
    FROM stops s JOIN routes r ON r.id = s.route_id WHERE s.id = ?`, req.params.id);
  if (s?.direction && (s.seq === s.first || s.seq === s.last)) return res.status(400).json({ error: 'The start and end of a route cannot be removed' });
  if (s) await clearVia(s.route_id, (await get('SELECT MAX(seq) AS n FROM stops WHERE route_id = ? AND seq < ?', s.route_id, s.seq)).n);
  await remove('stops')(req, res);
});

const routeExists = async (req, res) => {
  if (await get('SELECT 1 AS x FROM routes WHERE id = ?', req.params.id)) return true;
  res.status(404).json({ error: 'No such route' });
  return false;
};

api.post('/admin/routes/:id/stops', admin, async (req, res) => {
  const d = parse(z.object({ name: name80, ...coordinates }), req.body, res);
  if (!d || !(await routeExists(req, res))) return;
  const { n } = await get('SELECT COALESCE(MAX(seq),0)+1 AS n FROM stops WHERE route_id = ?', req.params.id);
  const { direction } = await get('SELECT direction FROM routes WHERE id = ?', req.params.id);
  // Keep the destination last: a new stop goes just before it.
  const seq = direction && n > 2 ? n - 1 : n;
  await clearVia(req.params.id, seq - 1); // that leg now ends at the new stop
  if (seq !== n) await run('UPDATE stops SET seq = ? WHERE route_id = ? AND seq = ?', n, req.params.id, n - 1);
  const id = await insert('INSERT INTO stops (route_id,name,lat,lng,seq) VALUES (?,?,?,?,?)', req.params.id, d.name, d.lat, d.lng, seq);
  await changed(req);
  res.status(201).json({ id, seq });
});

api.post('/admin/routes/:id/schedules', admin, async (req, res) => {
  const d = parse(z.object({ departure: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), direction: z.string().max(20).default('outbound') }), req.body, res);
  if (!d || !(await routeExists(req, res))) return;
  const id = await insert('INSERT INTO schedules (route_id,departure,direction) VALUES (?,?,?)', req.params.id, d.departure, d.direction);
  await changed(req);
  res.status(201).json({ id });
});

// ---------- admin: buses ----------
const busExtras = { icon: z.enum(['bus', 'coach', 'mini', 'double', 'car', 'vip']).optional(), audience: z.enum(['all', 'students', 'staff']).optional(), default_route_id: optionalId, default_driver_id: optionalId };
api.post('/admin/buses', admin, async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(1).max(60), plate: z.string().trim().min(2).max(30), route_id: optionalId, driver_id: optionalId, ...busExtras }), req.body, res);
  if (!d) return;
  try {
    const id = await insert('INSERT INTO buses (name,plate,route_id,driver_id,icon,audience,default_route_id,default_driver_id) VALUES (?,?,?,?,?,?,?,?)', d.name, d.plate, d.route_id ?? null, d.driver_id ?? null, d.icon ?? null, d.audience ?? 'all', d.default_route_id ?? null, d.default_driver_id ?? null);
    await changed(req);
    res.status(201).json({ id });
  } catch (e) {
    res.status(400).json({ error: isDuplicate(e) ? 'Plate already exists' : 'Could not create bus' });
  }
});

api.patch('/admin/buses/:id', admin, async (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(1).max(60).optional(), route_id: optionalId, driver_id: optionalId, status: statusSchema.optional(), plate: z.string().trim().min(2).max(30).optional(), ...busExtras }), req.body, res);
  if (!d) return;
  const cur = await get('SELECT * FROM buses WHERE id = ?', req.params.id);
  if (!cur) return res.status(404).json({ error: 'No such bus' });
  if (activeTrip(cur.id) && (d.route_id !== undefined || d.driver_id !== undefined)) return res.status(409).json({ error: 'This bus is on a trip. End the trip first.' });
  if (d.status !== undefined) await setStatus(cur.id, d.status);
  const n = { ...cur, ...d };
  try {
    await run('UPDATE buses SET name=?, plate=?, route_id=?, driver_id=?, icon=?, audience=?, default_route_id=?, default_driver_id=? WHERE id=?', n.name, n.plate, n.route_id, n.driver_id, n.icon, n.audience ?? 'all', n.default_route_id, n.default_driver_id, cur.id);
  } catch (e) {
    if (isDuplicate(e)) return res.status(409).json({ error: 'Plate already exists' });
    throw e;
  }
  await changed(req);
  res.json({ ok: true });
});

// ---------- admin: trips ----------
const statusSchema = z.enum(['empty', 'seats', 'full', 'broken']).nullable();
const directionSchema = z.enum(['incoming', 'outgoing']);
const planPoint = routePoint.extend({ id: z.number().int().optional() });

// What a trip on this route would look like, optionally with changed stops, before it is created.
api.post('/admin/plan', admin, async (req, res) => {
  const d = parse(z.object({ route_id: z.number().int(), direction: directionSchema, points: z.array(planPoint).min(1).max(61).optional() }), req.body, res);
  if (!d) return;
  const plan = makePlan(d.route_id, d.direction, CAMPUS, d.points);
  const last = await get('SELECT bus_id, driver_id, plan FROM dispatches WHERE route_id = ? AND direction = ? AND plan IS NOT NULL ORDER BY start_at DESC LIMIT 1', d.route_id, d.direction);
  const old = last && parsePlan(last.plan);
  res.json({
    ...plan,
    path: await roadPath(waypoints(plan.stops)),
    last: old ? { bus_id: last.bus_id, driver_id: last.driver_id, audience: old.audience, stops: old.stops.map(({ id, at }) => ({ id, at })) } : null,
  });
});

// Instant mode: creating a trip makes it active at once. The driver then shares the bus's position.
// `stops` (travel order, with times) is what this one trip does; the route itself is not changed.
api.post('/admin/trips', admin, async (req, res) => {
  const d = parse(z.object({
    route_id: z.number().int(),
    bus_id: z.number().int(),
    driver_id: z.number().int(),
    direction: directionSchema.default('incoming'),
    start_at: z.number().int().optional(),
    expected_end: z.number().int().optional(),
    audience: z.enum(['all', 'students', 'staff']).default('all'),
    note: z.string().trim().max(200).default(''),
    stops: z.array(planPoint.extend({ at: z.number().int() })).min(2).max(62).optional(),
  }), req.body, res);
  if (d) await createTrip(req, res, d);
});

// A driver with no trip picks a free bus and a route, and drives it now.
api.post('/driver/trips', requireAuth(['driver']), async (req, res) => {
  const d = parse(z.object({ route_id: z.number().int(), bus_id: z.number().int(), direction: directionSchema }), req.body, res);
  if (!d) return;
  const now = snapshot().find((b) => b.busId === d.bus_id);
  if (req.user.developer) { if (now?.trip && now.driverId !== req.user.id) req.app.get('io')?.emit('bus:update', closeTrip(d.bus_id, 'developer')); } // the debug driver takes any bus
  else if (now?.online && now.driverId !== req.user.id) return res.status(409).json({ error: 'Another driver is using this bus' });
  await createTrip(req, res, { ...d, driver_id: req.user.id, audience: now?.audience ?? 'all', note: '', self: true });
});

// Go on with a trip that was ended before the university or the depot.
api.post('/driver/resume', requireAuth(['driver']), async (req, res) => {
  const d = await lastEnded(req.user.id);
  if (!d) return res.status(404).json({ error: 'There is no unfinished trip to go on with' });
  const bus = snapshot().find((b) => b.busId === d.bus_id);
  if (bus?.status === 'broken') return res.status(409).json({ error: 'This bus is marked as broken' });
  try {
    if (bus?.trip || (bus?.online && bus.driverId !== req.user.id)) throw Object.assign(new Error('busy'), { code: '23505' });
    await reopen(d);
  } catch (e) {
    if (isDuplicate(e)) return res.status(409).json({ error: 'This bus is on another trip now' });
    throw e;
  }
  await changed(req);
  res.json({ id: d.id });
});

api.post('/driver/pause', requireAuth(['driver']), async (req, res) => {
  const d = parse(z.object({ paused: z.boolean() }), req.body, res);
  if (!d) return;
  const bus = busFor(req.user, req.headers['x-bus-id']);
  const v = bus && (await setPaused(bus.id, d.paused));
  if (!v) return res.status(409).json({ error: 'No trip is running' });
  req.app.get('io')?.emit('bus:update', v);
  res.json({ ok: true });
});

// ---------- "I am waiting here" ----------
api.get('/waiting', requireAuth(['student']), (req, res) => res.json({ stopId: waitingAt(req.user.id) }));
api.post('/waiting', requireAuth(['student']), (req, res) => {
  const d = parse(z.object({ stopId: z.number().int().positive().nullable() }), req.body, res);
  if (!d) return;
  if (d.stopId != null && !hasStop(d.stopId)) return res.status(404).json({ error: 'That stop no longer exists' });
  setWaiting(req.user.id, d.stopId);
  res.json({ ok: true });
});

// ---------- "I am waiting here" with automatic boarding (see riders.js) ----------
const hereSchema = z.object({
  ...coordinates,
  profile: z.object({ name: z.string().max(60).optional(), studentId: z.string().max(20).optional(), faculty: z.boolean().optional() }).optional(),
  waiting: z.boolean().default(true), // false: only watching for the bus, not asking to be counted as waiting
});
api.post('/here', requireAuth(['student']), async (req, res) => {
  const d = parse(hereSchema, req.body, res);
  if (!d) return;
  const known = riders.mine(req.user.id);
  const row = await get('SELECT * FROM users WHERE id = ?', req.user.id);
  const faculty = !!row?.faculty; // the admin decides, not the phone
  const email = known?.email ?? (await get('SELECT email FROM users WHERE id = ?', req.user.id))?.email ?? null;
  const out = riders.update({ id: req.user.id, name: req.user.name, email, profile: { ...d.profile, studentId: row?.student_id ?? d.profile?.studentId, avatarUrl: row?.avatar_url, phone: row?.phone, faculty }, wants: d.waiting }, d, snapshot());
  res.json({ ...out, ...riders.summary() });
});
api.delete('/here', requireAuth(['student']), (req, res) => { riders.remove(req.user.id); res.json({ ok: true }); });
api.post('/here/missed', requireAuth(['student']), (req, res) => res.json({ ok: riders.missed(req.user.id), ...riders.summary() }));
api.get('/here', requireAuth(['student']), (req, res) => {
  const r = riders.mine(req.user.id);
  res.json({ active: !!r, wants: !!r?.wants, state: r?.state ?? null, busId: r?.busId ?? null, ...riders.summary() });
});
// Names and IDs are public; e-mail and positions only for the driver and the admin.
api.get('/riders', anyUser, (req, res) => {
  res.json({ ...riders.summary(), ...(['driver', 'admin'].includes(req.user.role) ? { people: riders.detail() } : {}) });
});

api.post('/driver/sync', requireAuth(['driver']), async (req, res) => {
  const d = parse(z.object({ sentAt: z.number(), items: z.array(z.any()).max(MAX_ITEMS) }), req.body, res);
  if (!d) return;
  const { views, trip } = await sync(req.user.id, d.items, d.sentAt);
  for (const v of views) req.app.get('io')?.emit('bus:update', v);
  res.json({ ok: true, trip });
});

api.post('/driver/live', requireAuth(['driver']), rateLimit({ windowMs: 1000, limit: 3, keyGenerator: (r) => String(r.user?.id ?? r.ip) }), async (req, res) => {
  const d = parse(z.object({ sentAt: z.number(), fix: z.object({ trip: z.number().int(), lat: z.number(), lng: z.number(), ts: z.number().int(), speed: z.number().nullish(), heading: z.number().nullish(), accuracy: z.number().nullish() }) }), req.body, res);
  if (!d) return;
  const { view, trip } = await live(req.user.id, d.fix, d.sentAt);
  if (view) req.app.get('io')?.emit('bus:update', view);
  res.json({ ok: true, trip });
});

api.post('/driver/report', requireAuth(['driver']), async (req, res) => {
  const d = parse(z.object({ kind: z.enum(['jam', 'late', 'accident']).nullable() }), req.body, res);
  if (!d) return;
  const bus = busFor(req.user, req.headers['x-bus-id']);
  const view = bus && setReport(bus.id, d.kind);
  if (!view) return res.status(409).json({ error: 'There is no trip to report about' });
  req.app.get('io')?.emit('bus:update', view);
  res.json({ ok: true });
});

api.post('/driver/status', requireAuth(['driver']), async (req, res) => {
  const d = parse(z.object({ status: statusSchema }), req.body, res);
  if (!d) return;
  const bus = busFor(req.user, req.headers['x-bus-id']);
  if (!bus) return res.status(409).json({ error: 'Choose your ride first' });
  req.app.get('io')?.emit('bus:update', await setStatus(bus.id, d.status));
  res.json({ ok: true });
});

async function createTrip(req, res, d) {
  const now = Date.now();
  const [driver, bus, route] = [
    await get("SELECT id FROM users WHERE id = ? AND role = 'driver'", d.driver_id),
    await get('SELECT id, status FROM buses WHERE id = ?', d.bus_id),
    await get('SELECT id FROM routes WHERE id = ?', d.route_id),
  ];
  if (!driver) return res.status(400).json({ error: 'Choose a driver' });
  if (!bus) return res.status(400).json({ error: 'Choose a bus' });
  if (!route) return res.status(400).json({ error: 'Choose a route' });
  if (bus.status === 'broken') return res.status(409).json({ error: 'This bus is marked as broken. The admin can change that on the Buses page.' });
  let stops, startAt, end;
  if (d.stops) {
    stops = numberStops(d.route_id, d.stops);
    if (stops.some((s, i) => i && s.at < stops[i - 1].at)) return res.status(400).json({ error: 'Each stop must be later than the one before it' });
    startAt = stops[0].at;
    end = stops.at(-1).at;
  } else {
    const usual = makePlan(d.route_id, d.direction, CAMPUS);
    if (!usual.meters) return res.status(400).json({ error: 'This route needs at least a start and an end' });
    startAt = d.start_at ?? now;
    end = d.expected_end ?? startAt + usual.seconds * 1000;
    stops = usual.stops.map(({ offset, ...s }) => ({ ...s, at: Math.round(startAt + (offset / usual.seconds) * (end - startAt)) }));
  }
  if (Math.abs(startAt - now) > 86_400_000) return res.status(400).json({ error: 'The start must be within a day of now' });
  if (end <= startAt || end - startAt > 86_400_000) return res.status(400).json({ error: 'The end must be after the start, within a day' });
  const plan = JSON.stringify({ custom: isCustom(d.route_id, d.direction, stops), note: d.note, audience: d.audience, self: d.self, stops });
  let id;
  try {
    id = await insert('INSERT INTO dispatches (route_id,bus_id,driver_id,direction,created_at,start_at,expected_end,plan) VALUES (?,?,?,?,?,?,?,?)', d.route_id, d.bus_id, d.driver_id, d.direction, now, startAt, end, plan);
  } catch (e) {
    if (isDuplicate(e)) return res.status(409).json({ error: 'This bus or driver is already on a trip' });
    throw e;
  }
  const previous = busForDriver(d.driver_id);
  if (previous) resetBus(previous.id);
  resetBus(d.bus_id);
  await run('UPDATE buses SET driver_id = NULL WHERE driver_id = ? AND id <> ?', d.driver_id, d.bus_id);
  await run('UPDATE buses SET route_id = ?, driver_id = ?, status = NULL, status_at = NULL WHERE id = ?', d.route_id, d.driver_id, d.bus_id);
  await changed(req);
  res.status(201).json({ id });
}

api.post('/admin/trips/:id/end', admin, async (req, res) => {
  const d = await get('SELECT bus_id FROM dispatches WHERE id = ? AND ended_at IS NULL', req.params.id);
  if (!d || activeTrip(d.bus_id)?.id !== Number(req.params.id)) return res.status(404).json({ error: 'This trip has already ended' });
  req.app.get('io')?.emit('bus:update', closeTrip(d.bus_id));
  res.json({ ok: true });
});
