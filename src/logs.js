// In-memory ring buffer for server, API, web, and mobile app errors.
const MAX_LOGS = 500;
const entries = [];
let nextId = 1;

const text = (v, max = 2000) => (v == null ? '' : String(v)).slice(0, max);

export function addLog({ source = 'server', level = 'error', message = '', detail = '', route = '', user = '' }) {
  const entry = {
    id: nextId++,
    ts: Date.now(),
    source: text(source, 40) || 'server',
    level: level === 'warn' ? 'warn' : 'error',
    message: text(message, 500) || '(no message)',
    detail: text(detail, 2000),
    route: text(route, 200),
    user: text(user, 120),
  };
  entries.unshift(entry);
  if (entries.length > MAX_LOGS) entries.length = MAX_LOGS;
  return entry;
}

export function getLogs({ source } = {}) {
  if (!source || source === 'all') return entries;
  return entries.filter((e) => e.source === source);
}

export function clearLogs() {
  entries.length = 0;
}

// Capture console.error / console.warn from any server module without recursion.
let installed = false;
export function installConsoleCapture() {
  if (installed) return;
  installed = true;
  for (const [fn, level] of [['error', 'error'], ['warn', 'warn']]) {
    const orig = console[fn].bind(console);
    let active = false;
    console[fn] = (...args) => {
      orig(...args);
      if (active) return;
      active = true;
      try {
        const msg = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        const err = args.find((a) => a instanceof Error);
        addLog({ source: 'server', level, message: msg, detail: err?.stack ?? '' });
      } catch { /* ignore */ } finally {
        active = false;
      }
    };
  }

  process.on('uncaughtException', (err) => {
    addLog({ source: 'server', level: 'error', message: err?.message || String(err), detail: err?.stack ?? '' });
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : null;
    addLog({ source: 'server', level: 'error', message: err?.message || String(reason), detail: err?.stack ?? '' });
  });
}
