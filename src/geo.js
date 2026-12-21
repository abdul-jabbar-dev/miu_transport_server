// Small geo helpers (no external deps). Distances in metres.

/** Manarat International University: one end of every route. */
export const CAMPUS = { name: 'Manarat International University', lat: 23.87788, lng: 90.31235 };

const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

export function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Project point p onto segment a-b using a local equirectangular approximation
// (accurate enough for segments of a few km). Returns {t, dist, point}.
export function projectOnSegment(p, a, b) {
  const kx = Math.cos(toRad(a.lat));
  const ax = a.lng * kx, ay = a.lat, bx = b.lng * kx, by = b.lat;
  const px = p.lng * kx, py = p.lat;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const point = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
  return { t, point, dist: haversine(p, point) };
}

// Snap p to a polyline. Returns { index, t, dist, alongMeters, cumulative }
// alongMeters = distance from polyline start to the snapped point.
export function snapToPolyline(p, pts) {
  const cumulative = [0];
  for (let i = 1; i < pts.length; i++) cumulative.push(cumulative[i - 1] + haversine(pts[i - 1], pts[i]));
  let best = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const r = projectOnSegment(p, pts[i], pts[i + 1]);
    if (!best || r.dist < best.dist) {
      const segLen = cumulative[i + 1] - cumulative[i];
      best = { index: i, t: r.t, dist: r.dist, alongMeters: cumulative[i] + segLen * r.t };
    }
  }
  return { ...best, cumulative };
}
