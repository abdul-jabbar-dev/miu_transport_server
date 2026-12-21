// Pure trip logic: which stops a bus has passed, and whether it is running late.
import { projectOnSegment, haversine } from './geo.js';

export const STOP_RADIUS_M = 60;
export const ARRIVE_M = 100; // this close to the end of the route, the trip is over
const AWAY_M = 300;          // ... but only for a bus that has been at least this far from it
const SCHEDULE_WINDOW_MS = 45 * 60_000; // a departure further off than this belongs to no timetable slot
const MIN_TRIPS = 3;                    // travel times are trusted only after this many trips

export const newTrip = (now) => ({ start: now, passed: new Map(), lastSeq: 0, atStart: null, prev: null, sched: null, delay: null, away: false });

/**
 * Feed one position into a trip. Returns the stops newly passed as [{stop, ts}].
 * The first stop counts when the bus LEAVES it (departure), the others when it reaches them.
 */
export function advanceTrip(trip, stops, fix) {
  if (!stops.length) return [];
  const out = [];
  // Check the whole stretch since the last position, so a fast bus cannot jump over a stop.
  const prev = trip.prev && fix.ts - trip.prev.ts < 30_000 && haversine(trip.prev, fix) < 500 ? trip.prev : fix;
  trip.prev = fix;
  const end = stops.at(-1);
  const near = (stop) => projectOnSegment(stop, prev, fix).dist <= (stop === end ? ARRIVE_M : STOP_RADIUS_M);
  if (haversine(end, fix) > Math.min(AWAY_M, haversine(stops[0], end) / 2)) trip.away = true;
  const record = (stop, ts) => {
    trip.passed.set(stop.id, ts);
    trip.lastSeq = stop.seq;
    out.push({ stop, ts });
  };

  const [first, ...rest] = stops;
  if (trip.lastSeq < first.seq) {
    if (haversine(first, fix) <= STOP_RADIUS_M) { trip.atStart = fix.ts; return out; } // still waiting there
    if (trip.atStart != null) record(first, trip.atStart);
    else if (near(first)) record(first, fix.ts);
  }
  for (const stop of rest) {
    if (stop.seq > trip.lastSeq && (stop !== end || trip.away) && near(stop)) record(stop, fix.ts);
  }
  return out;
}

/** Epoch ms of the timetable departure ('HH:MM', server local time) closest to `ts`, or null. */
export function matchSchedule(departures, ts) {
  let best = null;
  for (const hhmm of departures) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(ts);
    d.setHours(h, m, 0, 0);
    const t = d.getTime();
    if (Math.abs(ts - t) <= SCHEDULE_WINDOW_MS && (best == null || Math.abs(ts - t) < Math.abs(ts - best))) best = t;
  }
  return best;
}

/**
 * Delay (seconds, + is late) when the bus passes a stop that is usually `usual` seconds after departure.
 * A trip started mid-route has no departure yet, so work back to it: ts - usual.
 * Returns {sched, delay}; both null when no timetable slot fits.
 */
export function timetable(sched, departures, ts, usual) {
  const slot = sched ?? matchSchedule(departures, ts - usual * 1000);
  return { sched: slot, delay: slot == null ? null : Math.round((ts - slot) / 1000 - usual) };
}

/** Typical seconds from the first stop to each stop: median over past trips. */
export function typicalTimes(rows, firstStopId) {
  const trips = new Map();
  for (const r of rows) {
    const key = `${r.bus_id}:${r.trip}`;
    if (!trips.has(key)) trips.set(key, new Map());
    trips.get(key).set(r.stop_id, r.ts);
  }
  const samples = new Map();
  for (const passes of trips.values()) {
    const start = passes.get(firstStopId);
    if (start == null) continue;
    for (const [stopId, ts] of passes) {
      if (ts < start) continue; // passed before this stop: the trip ran the other way
      if (!samples.has(stopId)) samples.set(stopId, []);
      samples.get(stopId).push((ts - start) / 1000);
    }
  }
  const out = new Map();
  for (const [stopId, list] of samples) {
    if (list.length < MIN_TRIPS) continue;
    list.sort((a, b) => a - b);
    const mid = list.length >> 1;
    out.set(stopId, list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2);
  }
  return out;
}
