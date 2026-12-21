// "I am waiting at this stop": one per student, kept in memory only and never in the database.
// Drivers and the admin see how many are at each stop, not who.
const KEEP_MS = 30 * 60_000; // after this the student has surely gone
const waiting = new Map();   // user id -> { stopId, at }
let listener = () => {};

/** Called with the new counts whenever they change. */
export const onWaiting = (fn) => { listener = fn; };

function prune(now = Date.now()) {
  let changed = false;
  for (const [user, w] of waiting) if (now - w.at > KEEP_MS) { waiting.delete(user); changed = true; }
  return changed;
}

/** { stopId: how many } */
export function counts() {
  prune();
  const out = {};
  for (const { stopId } of waiting.values()) out[stopId] = (out[stopId] ?? 0) + 1;
  return out;
}

/** `stopId` null: not waiting any more. */
export function setWaiting(userId, stopId) {
  if (stopId == null) { if (!waiting.delete(userId)) return; } else waiting.set(userId, { stopId, at: Date.now() });
  listener(counts());
}

export const waitingAt = (userId) => (prune(), waiting.get(userId)?.stopId ?? null);

/** A bus has come to this stop: everyone who was waiting there is served. */
export function served(stopId) {
  let changed = false;
  for (const [user, w] of waiting) if (w.stopId === stopId) { waiting.delete(user); changed = true; }
  if (changed) listener(counts());
}

setInterval(() => { if (prune()) listener(counts()); }, 60_000).unref();
