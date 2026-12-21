import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { haversine, CAMPUS } from './geo.js';

// Turns a route's stops into the path along real roads, using the free Valhalla routing server run
// by FOSSGIS, in its "bus" mode: it keeps to main roads where a car router would cut through lanes.
// It only draws better lines: whenever it is unavailable the app falls back to straight lines.
// Fair use only, so results are cached and requests are queued. Set ROAD_URL to your own Valhalla
// server's /route address, or to '' to switch this off.
const BASE = process.env.ROAD_URL ?? 'https://valhalla1.openstreetmap.de/route';
const BUS = { use_living_streets: 0, use_tracks: 0, service_penalty: 300 }; // stay out of lanes and alleys
const RETRY_MS = 60_000;
const MAX_CACHED = 200;

// key -> [[lat, lng], ...]. Kept on disk too, so a saved route keeps the same curve after a restart,
// even when the routing server cannot be reached.
const FILE = fileURLToPath(new URL('../road-cache.json', import.meta.url));
const stored = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
const cache = new Map(BASE ? stored() : []);
const persist = () => {
  try {
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify([...cache]));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (e) { console.error('[roads]', e.message); }
};
const pending = new Map(); // key -> promise
const failed = new Map();  // key -> time of the failure
let queue = Promise.resolve();

const plainKey = (stops) => stops.map((s) => `${s.lng.toFixed(6)},${s.lat.toFixed(6)}${s.through ? '*' : ''}`).join(';');
// The number goes up when the way of routing changes, so that saved routes are worked out again.
const keyOf = (stops) => `3|${plainKey(stops)}`;
/** A path saved the old way: better than straight lines while the new one is not there yet. */
const older = (stops) => cache.get(`2|${plainKey(stops)}`) ?? cache.get(plainKey(stops)) ?? null;

// A dragged point is only there to choose a road: any street, but not a service lane or alley, and the
// bus does not stop or turn round at it. Within `radius` metres the router takes the better road, so a
// point beside a main road stays on it, and either side of a divided road will do. At a stop on the way the bus drives on: no U-turn there.
const location = (p, i, all, uturn) => (p.through
  ? { lat: p.lat, lon: p.lng, type: 'through', radius: 30, search_filter: { min_road_class: 'residential' } }
  : { lat: p.lat, lon: p.lng, type: uturn || i === 0 || i === all.length - 1 ? 'break' : 'break_through' });

async function ask(stops, uturn) {
  const res = await fetch(BASE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'uni-bus-tracker' },
    body: JSON.stringify({ locations: stops.map((p, i) => location(p, i, stops, uturn)), costing: 'bus', costing_options: { bus: BUS } }),
    signal: AbortSignal.timeout(5000),
  });
  return (await res.json()).trip.legs.flatMap((leg) => decodePolyline(leg.shape));
}

// Valhalla sends each leg as an encoded polyline with 6 decimals.
export function decodePolyline(text) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  const next = () => {
    let shift = 0, value = 0, byte;
    do {
      byte = text.charCodeAt(i++) - 63;
      value |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return value & 1 ? ~(value >> 1) : value >> 1;
  };
  while (i < text.length) {
    lat += next();
    lng += next();
    out.push([lat / 1e6, lng / 1e6]);
  }
  return out;
}

/** A stop row as stored (via is JSON text) -> with via as a list of [lat, lng]. */
export const withVia = (s) => ({ ...s, via: s.via ? JSON.parse(s.via) : [] });

/** Everything the road must pass through: each stop, then the dragged points on the way to the next one. */
export const waypoints = (stops) => stops.flatMap((s, i) => [
  s, ...(i < stops.length - 1 ? (s.via ?? []).map(([lat, lng]) => ({ lat, lng, through: true })) : []),
]);

// The admin sets one path, and everyone sees that one. A trip from the university is the same path driven
// backwards, so it is always worked out in the direction that ends at the university.
const homeward = (stops) => stops.length > 1 && haversine(stops[0], CAMPUS) < 200 && haversine(stops.at(-1), CAMPUS) >= 200;
const turned = (path) => path?.toReversed() ?? null;

/** Is the path for these stops the one worked out by today's rules, not an older one standing in? */
export const isCurrent = (stops) => (homeward(stops) ? isCurrent(stops.toReversed()) : cache.has(keyOf(stops)));

/** The road path if we already have it, else null. Never waits. */
export const cachedRoad = (stops) => (homeward(stops) ? turned(cachedRoad(stops.toReversed())) : cache.get(keyOf(stops)) ?? older(stops));

/** The road path if it is ready soon, else null: a page must not wait for a slow routing server. */
export const roadSoon = (stops, ms = 2500) => {
  if (homeward(stops)) return Promise.resolve(roadSoon(stops.toReversed(), ms)).then(turned);
  return cache.get(keyOf(stops)) ?? Promise.race([roadPath(stops), new Promise((r) => setTimeout(r, ms, older(stops)))]);
};

/** The road path through the stops in order, or null if it cannot be found. */
export function roadPath(stops) {
  if (!BASE || stops.length < 2) return Promise.resolve(null);
  if (homeward(stops)) return roadPath(stops.toReversed()).then(turned);
  const key = keyOf(stops);
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  if (pending.has(key)) return pending.get(key);
  if (Date.now() - (failed.get(key) ?? 0) < RETRY_MS) return Promise.resolve(older(stops));

  const request = queue.then(async () => {
    try {
      // Where driving on is impossible (a dead end), allow turning round after all.
      const path = await ask(stops, false).catch(() => ask(stops, true));
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
      cache.set(key, path);
      persist();
      return path;
    } catch {
      failed.set(key, Date.now());
      return older(stops);
    } finally {
      pending.delete(key);
    }
  });
  pending.set(key, request);
  queue = request.then(() => new Promise((r) => setTimeout(r, 1000).unref()));
  return request;
}
