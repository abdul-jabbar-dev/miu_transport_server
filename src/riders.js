// "I am waiting here" and automatic boarding. Live only: kept in memory, never in the database.
//
// A student who taps "I'm waiting here" sends a position every few seconds. If that position stays within
// 100 ft (30.48 m) of a running bus for 10 seconds, the student is counted as ON THE BUS and is no longer
// "waiting". Nobody has to press a button. A phone may also send its position WITHOUT saying "I'm waiting"
// (`wants: false`): nobody sees that person until they are on a bus, then they show as on that bus, like everyone else.
// Whoever boards is no longer "waiting" anywhere. When the student drifts away from the bus (or the trip ends,
// or the phone goes quiet) the student is removed again.
import { haversine } from './geo.js';
import { setWaiting } from './waiting.js';

export const BOARD_RADIUS_M = 30.48;   // 100 ft
export const BOARD_AFTER_MS = 10_000;  // stay this close for this long -> on the bus
export const LEAVE_RADIUS_M = 100;     // clearly away from the bus it was on ...
export const LEAVE_AFTER_MS = 30_000;  // ... for this long -> got off
export const QUIET_MS = 3 * 60_000;
export const MISSED_MS = 5 * 60_000;  // after "I missed this bus", that bus does not count this person for this long    // no position for this long: the phone is off or the app closed

const riders = new Map(); // user id -> record
let listener = () => {};

/** Called with the public summary whenever it changes. */
export const onRiders = (fn) => { listener = fn; };

const ID = /^[A-Za-z0-9-]{4,20}$/;
/** What a student chooses to show: a name and an ID such as 2630CSE50466. Shown to everyone. */
export function cleanProfile(raw = {}, fallbackName = '') {
  const studentId = typeof raw.studentId === 'string' && ID.test(raw.studentId.trim()) ? raw.studentId.trim().toUpperCase() : null;
  const name = String(raw.name ?? fallbackName).trim().slice(0, 60) || fallbackName;
  const avatarUrl = typeof raw.avatarUrl === 'string' && /^https:\/\/\S{3,300}$/.test(raw.avatarUrl) ? raw.avatarUrl : null;
  const phone = typeof raw.phone === 'string' && /^\+?[\d -]{6,20}$/.test(raw.phone) ? raw.phone : null; // for the driver and the admin only
  return { name, studentId, faculty: raw.faculty === true, avatarUrl, phone };
}

/** A bus a person could be on: running a trip and sending its position. */
const rideable = (b) => b && b.online && b.trip && b.lat != null && b.lng != null;

const nearest = (fix, buses) => {
  let best = null;
  for (const b of buses.filter(rideable)) {
    const dist = haversine(fix, b);
    if (!best || dist < best.dist) best = { bus: b, dist };
  }
  return best;
};

/**
 * The student sent a position. `buses` are the current bus views.
 * Returns { state: 'waiting' | 'onboard', busId, busName }.
 */
export function update(user, fix, buses, now = Date.now()) {
  let r = riders.get(user.id);
  const wasState = r?.state, wasWants = r?.wants;
  if (!r) {
    r = { id: user.id, ...cleanProfile(user.profile, user.name), email: user.email ?? null, state: 'waiting', wants: user.wants !== false, busId: null, since: now, near: null, far: null };
    riders.set(user.id, r);
  } else {
    Object.assign(r, cleanProfile(user.profile, r.name));
    if (user.email) r.email = user.email;
    if (r.state === 'waiting') r.wants = user.wants !== false; // the phone says; once on a bus it is no longer waiting
  }
  r.lat = fix.lat; r.lng = fix.lng; r.at = now;

  const near = nearest(fix, buses);
  if (r.state === 'waiting') {
    const skipped = r.missed && now < r.missed.until && near?.bus.busId === r.missed.busId; // they said they are not on it
    if (near && near.dist <= BOARD_RADIUS_M && !skipped) {
      if (r.near?.busId !== near.bus.busId) r.near = { busId: near.bus.busId, since: now };
      if (now - r.near.since >= BOARD_AFTER_MS) { r.state = 'onboard'; r.busId = near.bus.busId; r.near = null; r.far = null; r.since = now; r.wants = false; setWaiting(user.id, null); } // served: not waiting at any stop any more
    } else r.near = null;
  } else {
    // On a bus: it follows the same bus, so being near it is normal. Far from it for a while means off.
    const mine = buses.find((b) => b.busId === r.busId);
    const away = !rideable(mine) || haversine(fix, mine) > LEAVE_RADIUS_M;
    if (away) {
      r.far ??= now;
      if (now - r.far >= LEAVE_AFTER_MS) { r.state = 'waiting'; r.busId = null; r.far = null; r.near = null; r.since = now; r.wants = false; } // got off: arrived, not waiting
    } else r.far = null;
  }
  if (r.state !== wasState || (r.state === 'waiting' && r.wants !== wasWants)) listener(summary());
  const bus = r.busId != null ? buses.find((b) => b.busId === r.busId) : null;
  return { state: r.state, busId: r.busId, busName: bus?.name ?? null };
}

/** "I missed this bus": counted on a bus they are not on. Take them off, and do not count them on that bus again for a while. */
export function missed(userId, now = Date.now()) {
  const r = riders.get(userId);
  if (!r || r.state !== 'onboard') return false;
  r.missed = { busId: r.busId, until: now + MISSED_MS };
  Object.assign(r, { state: 'waiting', busId: null, near: null, far: null, since: now, wants: false });
  listener(summary());
  return true;
}

export function remove(userId) {
  if (riders.delete(userId)) listener(summary());
}

export const mine = (userId) => riders.get(userId) ?? null;

/** Drop people who went quiet and people whose bus is no longer running. Returns whether anything changed. */
export function prune(buses, now = Date.now()) {
  let changed = false;
  for (const [id, r] of riders) {
    const busGone = r.state === 'onboard' && !rideable(buses.find((b) => b.busId === r.busId));
    if (now - r.at > QUIET_MS || busGone) { riders.delete(id); changed = true; }
  }
  return changed;
}

const byPriority = (a, b) => Number(b.faculty) - Number(a.faculty) || a.since - b.since; // faculty first, then who came first
const publicOf = (r) => ({ name: r.name, studentId: r.studentId, faculty: r.faculty });

/** Public: what every student and driver may see. Counts, plus the name and ID people chose to show. */
export function summary() {
  const waiting = [...riders.values()].filter((r) => r.state === 'waiting' && r.wants).sort(byPriority);
  const onboard = {};
  for (const r of [...riders.values()].filter((x) => x.state === 'onboard').sort(byPriority)) (onboard[r.busId] ??= []).push(publicOf(r));
  return {
    waiting: { count: waiting.length, faculty: waiting.filter((r) => r.faculty).length, people: waiting.map(publicOf) },
    onboard: Object.fromEntries(Object.entries(onboard).map(([busId, people]) => [busId, { count: people.length, faculty: people.filter((p) => p.faculty).length, people }])),
  };
}

/** For drivers and admins only: the same list with e-mail and where each person stands. */
export function detail() {
  const out = (r) => ({ ...publicOf(r), email: r.email, phone: r.phone ?? null, avatarUrl: r.avatarUrl ?? null, state: r.state, busId: r.busId, lat: r.lat, lng: r.lng, ageSec: Math.round((Date.now() - r.at) / 1000) });
  return [...riders.values()].filter((r) => r.state === 'onboard' || r.wants).sort(byPriority).map(out);
}

/** Test helper. */
export const _reset = () => riders.clear();
