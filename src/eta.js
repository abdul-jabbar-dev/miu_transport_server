import { snapToPolyline, projectOnSegment, haversine } from './geo.js';

const FALLBACK_SPEED = 6; // m/s (~22 km/h), typical campus/city bus average
const MAX_OFF_ROUTE_M = 150; // farther than this from the route => bus is off route

const MIN_SPEED = 2;   // m/s
const MAX_SPEED = 15;  // m/s
const RECENCY = 0.7;   // each older sample counts this much less

/**
 * Speed (m/s) used to turn "metres remaining" into "seconds remaining".
 * Stopped samples are ignored (red lights), newer samples weigh more (reacts to jams),
 * and the result is clamped so one odd reading cannot make the ETA absurd.
 *
 * @param {Array<{speed:number|null, ts:number}>} samples recent samples, NEWEST FIRST
 * @returns {number} speed in m/s, always > 0
 */
export function chooseSpeed(samples) {
  let sum = 0, weights = 0, weight = 1;
  for (const { speed } of samples) {
    if (typeof speed !== 'number' || speed <= 1) continue;
    sum += speed * weight;
    weights += weight;
    weight *= RECENCY;
  }
  return weights ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, sum / weights)) : FALLBACK_SPEED;
}

// Routes are straight lines between stops; real roads are longer, and buses wait at stops.
const ROAD_FACTOR = 1.3;
const STOP_WAIT_S = 30;
const travelSeconds = (meters, speed, stopsBetween, factor = ROAD_FACTOR) => (meters * factor) / speed + stopsBetween * STOP_WAIT_S;

/** Metres along the road to each stop, in order. A road can pass a place twice: the first pass counts. */
function alongRoad(line, stops) {
  const { cumulative } = snapToPolyline(stops[0], line);
  let from = 0;
  return stops.map((stop) => {
    let best = null, at = from;
    for (let i = from; i < line.length - 1; i++) {
      const r = projectOnSegment(stop, line[i], line[i + 1]);
      if (!best || r.dist < best.dist) { best = { dist: r.dist, along: cumulative[i] + (cumulative[i + 1] - cumulative[i]) * r.t }; at = i; }
      else if (best.dist < 60 && r.dist > best.dist + 200) break;
    }
    from = at;
    return best?.along ?? cumulative.at(-1);
  });
}

/**
 * Planned seconds from the first stop to each stop, plus the road distance.
 * Uses times learned from past trips when the whole route has them, otherwise distance and average speed.
 */
export function planRoute(stops, typical = new Map(), road = null) {
  const points = road?.map(([lat, lng]) => ({ lat, lng }));
  const along = points?.length > 1 && stops.length ? alongRoad(points, stops) : null;
  const learned = stops.length > 1 && stops.slice(1).every((s) => typical.has(s.id));
  const offsets = new Map();
  let meters = 0;
  stops.forEach((stop, i) => {
    if (along) meters = along[i] - along[0];
    else if (i) meters += haversine(stops[i - 1], stop);
    offsets.set(stop.id, i === 0 ? 0 : learned ? typical.get(stop.id) : travelSeconds(meters, FALLBACK_SPEED, i - 1, along ? 1 : ROAD_FACTOR));
  });
  return { offsets, meters: Math.round(meters * (along ? 1 : ROAD_FACTOR)), seconds: Math.round(offsets.get(stops.at(-1)?.id) ?? 0) };
}

/**
 * Compute per-stop ETAs for one bus.
 * @param {{lat:number,lng:number}} pos current bus position
 * @param {Array<{id:number,name:string,lat:number,lng:number,seq:number}>} stops ordered by seq
 * @param {Array<{speed:number|null, ts:number}>} samples recent samples, newest first
 * @param {Map<number,number>} [typical] usual seconds from the first stop to each stop
 * @param {Array<[number,number]>} [road] the path along real roads; without it "off route" assumes straight lines
 */
export function computeEtas(pos, stops, samples = [], typical = new Map(), road = null) {
  if (stops.length < 2) return { offRoute: false, etas: [] };
  const points = road?.map(([lat, lng]) => ({ lat, lng }));
  const snap = snapToPolyline(pos, points ?? stops);
  // With the road, distances follow its bends; without it they are straight lines, stretched a little.
  const stopsAlong = points ? alongRoad(points, stops) : snap.cumulative;
  const factor = points ? 1 : ROAD_FACTOR;
  const offRoute = snap.dist > MAX_OFF_ROUTE_M;
  const speed = chooseSpeed(samples);
  const etas = [];
  let next = null; // the first stop still ahead
  stops.forEach((stop, i) => {
    const stopAlong = stopsAlong[i];
    const remaining = stopAlong - snap.alongMeters;
    if (remaining < -30) return; // already passed
    const meters = Math.max(0, remaining);
    let seconds = travelSeconds(meters, speed, etas.length, factor);
    // Beyond the next stop, how long this road usually takes beats today's momentary speed.
    if (next && typical.has(stop.id) && typical.has(next.id)) seconds = next.seconds + typical.get(stop.id) - typical.get(next.id);
    else if (!next) next = { id: stop.id, seconds };
    etas.push({
      stopId: stop.id,
      name: stop.name,
      meters: Math.round(meters),
      seconds: offRoute ? null : Math.round(seconds),
    });
  });
  return { offRoute, speed, etas };
}
