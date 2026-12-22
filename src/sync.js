// What a driver's phone saved and sends here: positions (with time and speed) and things that happened.
// Online that is one position at a time; after a time without internet it is the whole backlog, oldest first.
import { all, run } from './db.js';
import { haversine } from './geo.js';
import { activeTrip, ingest, setPaused, setStatus, closeTrip, lastSeen, statusTime, tripOfDriver, validFix } from './tracking.js';

export const MAX_ITEMS = 200;
const EVENTS = new Set(['pause', 'status', 'end', 'net_lost', 'net_back', 'gps_lost', 'gps_back', 'restarted']);
const STATUSES = new Set(['empty', 'seats', 'full', 'broken']);
const num = (x) => (Number.isFinite(x) ? x : null);

// Every position is used (stops, arrival, live map) but few are stored: enough to draw where the bus went.
const EVERY_M = 150;           // one point per this much road
const PARKED_MS = 5 * 60_000;  // and one now and then while standing
const FASTER = 1;              // m/s: a new top speed is always kept
const KEEP_DAYS = 30;
const trips = new Map();       // trip id -> { seen: newest phone time handled, kept: last stored point, top }
let cleaned = 0;

/** Has this position been handled before? A phone repeats a batch when the answer got lost. */
function isNew(x) {
  if (trips.size > 500) trips.clear();
  const t = trips.get(x.trip) ?? trips.set(x.trip, { seen: 0, kept: null, top: 0 }).get(x.trip);
  if (x.ts <= t.seen) return false;
  t.seen = x.ts;
  return true;
}

/** Is this position worth a database row? */
function worthKeeping(x) {
  const t = trips.get(x.trip), speed = num(x.speed) ?? 0;
  if (t.kept && x.at - t.kept.at < PARKED_MS && haversine(t.kept, x) < EVERY_M && speed < t.top + FASTER) return false;
  t.kept = x;
  t.top = Math.max(t.top, speed);
  return true;
}

/** Insert in one statement; rows already there (sent twice) are skipped. Returns the new ones. */
async function insertNew(table, columns, rows) {
  if (!rows.length) return [];
  const marks = `(${columns.map(() => '?').join(',')})`;
  return all(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${rows.map(() => marks).join(',')} ON CONFLICT DO NOTHING RETURNING phone_ts, trip_id${table === 'trip_events' ? ', type' : ''}`,
    ...rows.flatMap((r) => columns.map((c) => r[c])));
}

/**
 * Live first: the newest position alone, while older ones still wait on the phone (weak internet, or a long backlog).
 * It moves the bus on the map at once and stores nothing: the same position comes again later with the backlog,
 * which is then stored as usual. Returns the view to broadcast (or null) and the driver's trip now.
 */
export async function live(driverId, fix, sentAt) {
  const now = Date.now();
  const trip = tripOfDriver(driverId);
  if (!trip || Number(trip.id) !== fix.trip || !validFix(fix) || !Number.isSafeInteger(fix.ts)) return { view: null, trip: trip?.id ?? null };
  const busId = Number(trip.bus_id);
  const at = Math.min(fix.ts + (Number.isFinite(sentAt) ? now - sentAt : 0), now);
  const view = activeTrip(busId)?.id === fix.trip && at > lastSeen(busId) ? ingest(busId, fix, at) : null;
  return { view, trip: trip.id };
}

/** Returns the views to broadcast and the driver's trip now (null: nothing to share any more). */
export async function sync(driverId, items, sentAt) {
  const now = Date.now();
  const offset = Number.isFinite(sentAt) ? now - sentAt : 0; // the phone's clock may be wrong
  const good = items.filter((x) => x && Number.isSafeInteger(x.trip) && x.trip > 0 && Number.isSafeInteger(x.ts) &&
    (x.k === 'fix' ? validFix(x) : EVENTS.has(x.k)));
  const ids = [...new Set(good.map((x) => x.trip))];
  const own = ids.length ? await all(`SELECT id, bus_id FROM dispatches WHERE driver_id = ? AND id IN (${ids.map(() => '?').join(',')})`, driverId, ...ids) : [];
  const busOf = new Map(own.map((d) => [Number(d.id), Number(d.bus_id)]));
  const list = good.filter((x) => busOf.has(x.trip)).sort((a, b) => a.ts - b.ts)
    .map((x) => ({ ...x, busId: busOf.get(x.trip), at: Math.min(x.ts + offset, now) }));

  const base = (x) => ({ trip_id: x.trip, bus_id: x.busId, phone_ts: x.ts, ts: x.at });
  const fixes = list.filter((x) => x.k === 'fix' && isNew(x));
  await insertNew('trip_path', ['trip_id', 'bus_id', 'phone_ts', 'ts', 'lat', 'lng', 'speed'],
    fixes.filter(worthKeeping).map((x) => ({ ...base(x), lat: x.lat, lng: x.lng, speed: num(x.speed) })));
  const events = await insertNew('trip_events', ['trip_id', 'bus_id', 'driver_id', 'phone_ts', 'ts', 'type', 'value'],
    list.filter((x) => x.k !== 'fix').map((x) => ({ ...base(x), driver_id: driverId, type: x.k, value: typeof x.value === 'string' ? x.value.slice(0, 20) : null })));
  if (now - cleaned > 86_400_000) { cleaned = now; await run('DELETE FROM trip_path WHERE ts < ?', now - KEEP_DAYS * 86_400_000); }
  const fresh = new Set([...fixes, ...events.map((r) => ({ k: r.type, ts: Number(r.phone_ts) }))].map((x) => `${x.k}:${x.ts}`));

  // Replay in the order it happened, so stops, pauses and the arrival come out as if it had been live.
  const views = new Map();
  for (const x of list) {
    if (!fresh.delete(`${x.k}:${x.ts}`)) continue;
    const running = activeTrip(x.busId)?.id === x.trip;
    let view = null;
    if (x.k === 'fix') { if (running && x.at > lastSeen(x.busId)) view = ingest(x.busId, x, x.at); }
    else if (x.k === 'pause') { if (running) view = await setPaused(x.busId, true, x.at); }
    else if (x.k === 'end') { if (running) view = closeTrip(x.busId, 'driver', x.at); }
    else if (x.k === 'status') {
      const status = STATUSES.has(x.value) ? x.value : null;
      // A broken bus stays broken even if the word arrives after the trip.
      if ((running || status === 'broken') && x.at > statusTime(x.busId)) view = await setStatus(x.busId, status, x.at);
    }
    if (view) views.set(x.busId, view);
  }
  return { views: [...views.values()], trip: tripOfDriver(driverId)?.id ?? null };
}
