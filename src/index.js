import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { api } from './api.js';
import { requireAuth, authenticate } from './auth.js';
import { ingest, closeTrip, activeTrip, snapshot, busForDriver, busFor, validFix } from './tracking.js';
import { ensureDebugDriver } from './debug-driver.js';

import { onWaiting, counts } from './waiting.js';
import * as riders from './riders.js';
import { addLog, installConsoleCapture } from './logs.js';

installConsoleCapture();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
// Browsers may call the API only from these sites (native apps send no origin). CORS_ORIGIN (comma separated)
// adds to the list. With neither NODE_ENV=production nor CORS_ORIGIN, that is in development, any origin may.
const PRODUCTION_ORIGINS = ['https://miu-transport.netlify.app', 'https://miu-transport-server.onrender.com', 'https://localhost', 'capacitor://localhost'];
const extraOrigins = (process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
const origins = extraOrigins.length || process.env.NODE_ENV === 'production' ? [...new Set([...PRODUCTION_ORIGINS, ...extraOrigins])] : true;

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: origins }));
app.use(express.json({ limit: '50kb' }));
// Slow or costly mobile data: answers bigger than 1 KB (routes with their roads, the day's trips) go zipped, about 5x smaller.
// Phones and browsers unzip by themselves. Every answer has an ETag; a phone that already has it gets a tiny 304.
// The 304 is decided here: Express skips it when a request also says "no-cache", which some fetch versions add by themselves.
app.use('/api', (req, res, next) => {
  const zip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body !== 'string' || res.getHeader('Content-Encoding')) return send(body);
    const big = zip && body.length > 1024;
    const tag = `W/"${createHash('sha1').update(body).digest('base64url').slice(0, 27)}${big ? '-z' : ''}"`;
    res.setHeader('ETag', tag);
    res.append('Vary', 'Accept-Encoding');
    if (req.method === 'GET' && res.statusCode === 200 && req.headers['if-none-match'] === tag) return res.status(304).end();
    if (!big) return send(body);
    res.setHeader('Content-Encoding', 'gzip');
    return send(gzipSync(body, { level: 6 }));
  };
  next();
});

// Brute-force protection on login/register
app.use('/api/auth', rateLimit({ windowMs: 15 * 60_000, limit: 50, standardHeaders: true, legacyHeaders: false }));

const server = http.createServer(app);
// A phone that lost its signal is noticed in ~15 s (default 45 s), so the app reconnects and shows "Offline" sooner.
// perMessageDeflate: live bus messages are zipped when both sides can, so they cost less data on a weak connection.
const io = new Server(server, { cors: { origin: origins }, pingInterval: 8000, pingTimeout: 7000, perMessageDeflate: { threshold: 512, zlibDeflateOptions: { level: 1 }, concurrencyLimit: 4 } });
app.set('io', io);

// ---- REST fallback for GPS fixes (used by the Android background-location plugin) ----
app.post('/api/driver/location', requireAuth(['driver']), rateLimit({ windowMs: 1000, limit: 2, keyGenerator: (r) => String(r.user?.id ?? r.ip) }), (req, res) => {
  const bus = busFor(req.user, req.headers['x-bus-id']);
  if (!bus) return res.status(409).json({ error: 'No bus assigned to this driver' });
  if (!validFix(req.body)) return res.status(400).json({ error: 'Invalid location' });
  const v = ingest(bus.id, req.body);
  io.emit('bus:update', v);
  res.json({ ok: true, trip: v.trip?.id ?? null }); // null after arrival: the app then stops sharing
});

app.post('/api/driver/stop', requireAuth(['driver']), (req, res) => {
  const bus = busFor(req.user, req.headers['x-bus-id']);
  // A phone that was offline may tell us late. It names its trip, so that a newer one is left alone.
  const stale = req.body?.trip != null && Number(req.body.trip) !== activeTrip(bus?.id)?.id;
  if (bus && !stale) io.emit('bus:update', closeTrip(bus.id, 'driver'));
  res.json({ ok: true });
});

app.use('/api', api);
app.use('/api', (err, req, res, _next) => {
  addLog({ source: 'api', level: 'error', message: err.message, detail: err.stack ?? '', route: `${req.method} ${req.originalUrl}` });
  console.error('[api]', err.message);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error' });
});
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// ---- Realtime ----
io.use(async (socket, next) => {
  try {
    socket.data.user = await authenticate(socket.handshake.auth?.token);
    next();
  } catch (e) {
    // 'unauthorized' logs the person out, so it is only for a login that really is bad.
    next(new Error(e.badLogin || e.expose ? 'unauthorized' : 'unavailable'));
  }
});

onWaiting((c) => io.emit('waiting', c));
riders.onRiders((s) => io.emit('riders', s));
setInterval(() => { if (riders.prune(snapshot())) io.emit('riders', riders.summary()); }, 10_000).unref();
io.on('connection', (socket) => {
  socket.emit('buses:snapshot', snapshot());
  socket.emit('waiting', counts());
  socket.emit('riders', riders.summary());
  let last = 0;
  socket.on('driver:location', (fix, ack) => {
    if (socket.data.user.role !== 'driver') return ack?.({ error: 'forbidden' });
    const now = Date.now();
    if (now - last < 900) return ack?.({ error: 'too fast' }); // ~1 fix/sec max
    last = now;
    if (!validFix(fix)) return ack?.({ error: 'invalid' });
    const bus = busForDriver(socket.data.user.id);
    if (!bus) return ack?.({ error: 'no bus assigned' });
    io.emit('bus:update', ingest(bus.id, fix));
    ack?.({ ok: true });
  });
});

// ---- Serve the built web app (production) ----
const dist = path.join(__dirname, '..', '..', 'web', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api|socket\.io).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

await ensureDebugDriver();
server.listen(PORT, () => console.log(`Bus tracker server on http://localhost:${PORT}`));

export { app, server };
